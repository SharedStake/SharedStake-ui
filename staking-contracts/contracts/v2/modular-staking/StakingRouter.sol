// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.20;

import {AccessControlUpgradeable} from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import {ContextUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ContextUpgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/security/ReentrancyGuardUpgradeable.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {StToken} from "./StToken.sol";
import {FeeController} from "./FeeController.sol";
import {ShareMath} from "./ShareMath.sol";
import {IStakingModule} from "./interfaces/IStakingModule.sol";
import {IStakingRouter} from "./interfaces/IStakingRouter.sol";
import {IInstitutionalPolicyRegistry} from "./interfaces/IInstitutionalPolicyRegistry.sol";
import {IReferralRegistry} from "./interfaces/IReferralRegistry.sol";
import {IReferralCodeRegistry} from "./interfaces/IReferralCodeRegistry.sol";
import {GranularPauseUpgradeable} from "../lib/GranularPauseUpgradeable.sol";
import {Errors} from "../lib/Errors.sol";

/// @title IDebtPool - Interface for DebtPool contract
interface IDebtPool {
    function receiveStETHAndUnwrap(uint256 _amount) external;
}

/// @title StakingRouter - modular front-door for ETH staking
/// @notice The Router is the single MINTER on StToken for deposits and rebases.
///         It maintains a registry of modules, each with its own ETH custody and
///         (optionally) validator orchestration. Deposits are routed to a default
///         module or to a caller-specified module. Per-module mint caps prevent
///         any single module from breaching its risk budget.
///
/// Accounting invariant (exact up to rounding, after every call):
///         totalPooledEther == sum_validatorModules( bufferedEther_i + moduleBeaconBalance_i )
///                           + sum_lstModules( moduleAccountedEth_i )
///                           + withdrawalQueue.fundedEther
///         `moduleBeaconBalance[moduleId]` is the last reported CL balance plus in-flight
///         (deposited, not yet appeared) deposits; `notifyBeaconDeposit` adds 32 ETH to it until
///         the next report replaces it with an absolute target. ETH that reaches a validator
///         module from outside (exits, skims, donations) is absorbed by the module but only enters
///         pooled accounting when a report credits it (see `reportModuleBeaconBalance`).
///
/// Role model:
///   GOV       — register/configure modules, set fee controller, unpause.
///   GUARDIAN  — emergency pause (no timelock).
/// @custom:oz-upgrades-unsafe-allow constructor
contract StakingRouter is Initializable, UUPSUpgradeable, AccessControlUpgradeable, ReentrancyGuardUpgradeable, GranularPauseUpgradeable, IStakingRouter {
    using ShareMath for *;

    bytes32 private constant MODULE_TYPE_SOLO_VALIDATOR = keccak256("SOLO_VALIDATOR");
    bytes32 private constant MODULE_TYPE_DVT_VALIDATOR = keccak256("DVT_VALIDATOR");
    bytes32 private constant MODULE_TYPE_LST_WRAP = keccak256("LST_WRAP");

    struct InflowLimitConfig {
        uint256 windowSeconds;
        uint256 maxInflowEthPerWindow;
    }

    struct InflowWindowState {
        uint256 windowStart;
        uint256 inflowEth;
    }

    // ── Roles ─────────────────────────────────────────────────────────────────
    bytes32 public constant GOV = keccak256("GOV");
    bytes32 public constant GUARDIAN = keccak256("GUARDIAN");

    // ── Pause IDs ─────────────────────────────────────────────────────────────
    uint16 public constant PAUSE_SUBMIT = 0;

    /// @notice Minimum size of the very first mint into an empty share supply.
    uint256 public constant MIN_BOOTSTRAP = 1e15;
    /// @notice Shares carved out of the first mint and parked at the dead address.
    uint256 public constant DEAD_SHARES = 1e9;
    address public constant DEAD_ADDRESS = 0x000000000000000000000000000000000000dEaD;

    // ── State (was immutables) ────────────────────────────────────────────────
    StToken public ST_TOKEN;

    // ── State ─────────────────────────────────────────────────────────────────
    FeeController public feeController;

    /// @notice Module registry. moduleId => info.
    mapping(bytes32 => ModuleInfo) private _modules;
    mapping(address => bytes32) private _moduleIdByAddress;

    /// @notice Last reported beacon balance per module — used for delta-only oracle reports.
    mapping(bytes32 => uint256) public moduleBeaconBalance;

    /// @dev Storage placeholders for the removed exit-credit / restore bookkeeping.
    mapping(bytes32 => uint256) private __deprecated_moduleExitedEtherCredit;
    mapping(bytes32 => uint256) private __deprecated_moduleAppliedBeaconLosses;

    /// @notice Optional per-module limiter config. Disabled if either field is zero.
    mapping(bytes32 => InflowLimitConfig) public moduleInflowLimitConfig;

    /// @notice Current inflow window state per module.
    mapping(bytes32 => InflowWindowState) public moduleInflowWindowState;

    /// @notice Optional global limiter config across all module inflows.
    ///         Disabled if either field is zero.
    InflowLimitConfig public globalInflowLimitConfig;

    /// @notice Current global inflow window state.
    InflowWindowState public globalInflowWindowState;

    /// @notice The module that `submit()` (no moduleId) routes to.
    bytes32 public defaultModuleId;

    /// @notice Optional registry for institutional policy checks. Zero address disables checks.
    IInstitutionalPolicyRegistry public policyRegistry;

    /// @notice Optional resolver for referral code hashes. Zero address disables
    ///         code resolution and preserves legacy address-only referral flow.
    IReferralCodeRegistry public referralCodeRegistry;

    /// @notice Last ETH value accounted into StToken for modules whose backing can
    ///         change outside router callbacks, keyed by module id.
    mapping(bytes32 => uint256) public moduleAccountedEth;

    /// @dev Registered LST modules that need oracle-backed accounting sync.
    bytes32[] private _lstModuleIds;

    /// @notice Optional per-module policy id. Zero value disables policy checks for that module.
    mapping(bytes32 => bytes32) public modulePolicyId;

    /// @notice Optional allowlist for module runtime code hashes keyed by module type.
    ///         When enforcement is enabled, registration only succeeds for allowlisted hashes.
    mapping(bytes32 => mapping(bytes32 => bool)) public moduleCodeHashAllowed;

    /// @notice Enable strict code-hash allowlist checks in registerModule().
    bool public enforceModuleCodeHashAllowlist;

    /// @notice Sanity bound (basis points) on per-report beacon balance gains.
    ///         A module reporting `newBeaconBalance > prior * (1 + maxDeltaBps/10000)`
    ///         defers surplus creditable EL receipts at the module, or reverts if the
    ///         excess is CL-only without a live GOV gain override (`setGainOverride`)
    ///         covering the gain. Prevents a compromised/buggy module from inflating
    ///         `totalPooledEther` and diluting all stakers' shares.
    ///         Default 100 = 1% (safe for mainnet). Can be raised temporarily
    ///         via governance during high-reward periods (e.g. post-Merge).
    ///         Max absolute ceiling enforced at 1000 (10%) by setter.
    uint256 public maxDeltaBps;

    /// @notice Global circuit breaker on total pooled ETH. Default 0 = unlimited.
    ///         When set to a non-zero value, any deposit or wrap that would push
    ///         totalPooledEther beyond this cap reverts. GOV can raise the cap
    ///         gradually as the protocol scales.
    uint256 public maxTotalPooledEther;

    /// @notice Largest net loss one report may book, in bps of the module baseline. Larger
    ///         losses need a live GUARDIAN loss override (`setLossOverride`), bounded by its
    ///         amount. Default 1000 = 10%.
    uint256 public maxLossBps;

    /// @notice Reference timestamp of the latest accepted report per validator module.
    mapping(bytes32 => uint256) public moduleReportRefTime;

    /// @dev `maxAmount` caps the net loss (in `lossOverride`) or the full gain (in `gainOverride`).
    struct DeltaOverride {
        uint256 maxAmount;
        uint256 expiry;
    }

    /// @notice Single-use per-module GUARDIAN override (`setLossOverride`): allows one over-cap net loss.
    mapping(bytes32 => DeltaOverride) public lossOverride;

    /// @notice Single-use per-module GOV gain override (`setGainOverride`); kept apart from `lossOverride`
    ///         so GUARDIAN and GOV overrides cannot overwrite or clear each other.
    mapping(bytes32 => DeltaOverride) public gainOverride;

    /// @dev Registered validator-type module ids (for `minValidatorReportRefTime`).
    bytes32[] private _validatorModuleIds;

    // ── Events ────────────────────────────────────────────────────────────────
    event Deposited(
        bytes32 indexed moduleId,
        address indexed user,
        uint256 ethAmount,
        uint256 sharesAmount,
        address referral
    );
    event DepositAttributed(
        bytes32 indexed moduleId,
        address indexed user,
        bytes32 indexed sourceId,
        uint256 ethAmount,
        uint256 sharesAmount,
        address referral
    );
    event ModuleRegistered(bytes32 indexed moduleId, address indexed addr, bytes32 moduleType, uint256 mintCapEth);
    event ModuleMintCapSet(bytes32 indexed moduleId, uint256 mintCapEth);
    event ModulePausedSet(bytes32 indexed moduleId, bool paused);
    event DefaultModuleSet(bytes32 indexed moduleId);
    event ModuleBeaconReported(bytes32 indexed moduleId, uint256 newBeaconBalance, int256 delta);
    event BeaconDepositNotified(bytes32 indexed moduleId, uint256 amount);
    event ModuleCreditBooked(bytes32 indexed moduleId, uint256 credited, uint256 uncreditedCarry);
    event LossOverrideSet(bytes32 indexed moduleId, uint256 maxLoss, uint256 expiry);
    event GainOverrideSet(bytes32 indexed moduleId, uint256 maxGain, uint256 expiry);
    event LossOverrideConsumed(bytes32 indexed moduleId, uint256 loss);
    event GainOverrideConsumed(bytes32 indexed moduleId, uint256 gain);
    event MaxLossBpsSet(uint256 newValue);
    event FeeControllerSet(address indexed feeController);
    event FeeSharesMinted(
        address indexed treasury,
        uint256 treasuryShares,
        address indexed operator,
        uint256 operatorShares
    );
    event FeeRoutingTelemetry(
        bytes32 indexed moduleId,
        uint256 rewards,
        uint256 treasuryAmount,
        uint256 operatorAmount,
        uint256 treasuryShares,
        uint256 operatorShares,
        uint256 totalFeeAmount,
        uint256 totalPooledBeforeFees,
        uint256 totalPooledAfterFees
    );
    event LSTWrapped(bytes32 indexed moduleId, address indexed recipient, uint256 ethEquiv, uint256 sharesAmount);
    event LSTUnwrapped(bytes32 indexed moduleId, address indexed account, uint256 stTokenAmount, uint256 ethValue);
    event MaxDeltaBpsSet(uint256 newValue);
    event MaxTotalPooledEtherSet(uint256 newValue);
    event PoolInsolvent(bytes32 indexed moduleId, uint256 loss, uint256 pooledAtTime);
    event ModuleInflowLimitSet(bytes32 indexed moduleId, uint256 windowSeconds, uint256 maxInflowEthPerWindow);
    event GlobalInflowLimitSet(uint256 windowSeconds, uint256 maxInflowEthPerWindow);
    event PolicyRegistrySet(address indexed registry);
    event ModulePolicySet(bytes32 indexed moduleId, bytes32 indexed policyId);
    event ModuleCodeHashAllowedSet(bytes32 indexed moduleType, bytes32 indexed codeHash, bool allowed);
    event ModuleCodeHashAllowlistEnforcementSet(bool enabled);
    event ReferralCodeRegistrySet(address indexed registry);
    event ModuleAccountingSynced(bytes32 indexed moduleId, uint256 previousEth, uint256 currentEth, int256 delta);

    // ── Errors ────────────────────────────────────────────────────────────────
    error ModuleNotRegistered(bytes32 moduleId);
    error ModuleAlreadyRegistered(bytes32 moduleId);
    error ModuleAddressAlreadyRegistered(address moduleAddr, bytes32 existingModuleId);
    error ModuleAddressNotContract(address moduleAddr);
    error ModuleIdMismatch(bytes32 expectedModuleId, bytes32 moduleReportedId);
    error ModuleRouterMismatch(bytes32 moduleId, address moduleAddr, address expectedRouter, address actualRouter);
    error ModuleInactive(bytes32 moduleId);
    error ModulePaused(bytes32 moduleId);
    error MintCapExceeded(bytes32 moduleId, uint256 attempted, uint256 cap);
    error NotModule(bytes32 moduleId, address caller);
    error DefaultModuleNotSet();
    error BeaconReportSanityFailed(bytes32 moduleId, uint256 gainBps, uint256 maxDeltaBps);
    error MaxTotalPooledExceeded(uint256 attempted, uint256 cap);
    error BeaconBaselineNotInitialized(bytes32 moduleId, uint256 reportedBalance);
    error InflowLimitExceeded(bytes32 moduleId, uint256 attemptedWindowInflow, uint256 maxInflowEthPerWindow);
    error GlobalInflowLimitExceeded(uint256 attemptedWindowInflow, uint256 maxInflowEthPerWindow);
    error PolicyDenied(bytes32 moduleId, bytes32 policyId, address account);
    error ModuleTypeActionMismatch(bytes32 moduleId, bytes32 moduleType, bytes4 action);
    error ModuleCodeHashNotAllowed(bytes32 moduleId, address moduleAddr, bytes32 moduleType, bytes32 codeHash);
    error CodeHashEnforcementAlreadyEnabled();
    error InvalidModuleCodeHashInput(bytes32 moduleType, bytes32 codeHash);
    error ReferralCodeRegistryNotContract(address registry);
    error ReferralCodeRegistryInvalid(address registry);
    error InvalidReportRefTimestamp(bytes32 moduleId, uint256 refTimestamp, uint256 previous);
    error NetLossExceedsCap(bytes32 moduleId, uint256 netLoss, uint256 cap);
    error ModuleBurnCallerMismatch(bytes32 moduleId, address expectedCaller, address actualCaller);

    constructor() {
        _disableInitializers();
    }

    function initialize(address stToken, address gov) public initializer {
        __AccessControl_init();
        __ReentrancyGuard_init();
        __UUPSUpgradeable_init();

        if (stToken == address(0) || gov == address(0)) revert Errors.ZeroAddress();
        ST_TOKEN = StToken(stToken);
        maxDeltaBps = 100;
        maxLossBps = 1000;
        enforceModuleCodeHashAllowlist = false; // Start disabled for backward compatibility
        _grantRole(DEFAULT_ADMIN_ROLE, gov);
        _grantRole(GOV, gov);
        _grantRole(GUARDIAN, gov);
    }

    function _authorizeUpgrade(address) internal override onlyRole(GOV) {}

    /// @dev Disambiguate _msgSender across ContextUpgradeable and GranularPauseUpgradeable.
    function _msgSender() internal view override(ContextUpgradeable, GranularPauseUpgradeable) returns (address) {
        return ContextUpgradeable._msgSender();
    }

    // ── External: deposit entry points ────────────────────────────────────────

    /// @notice Deposit ETH and receive stToken shares from the default module.
    function submit(
        address referral
    ) external payable nonReentrant whenNotPaused(PAUSE_SUBMIT) returns (uint256 sharesAmount) {
        if (msg.value == 0) revert Errors.InvalidAmount();
        if (defaultModuleId == bytes32(0)) revert DefaultModuleNotSet();
        sharesAmount = _deposit(defaultModuleId, msg.sender, msg.value, referral, false, bytes32(0));
    }

    /// @notice Deposit ETH into a specific module by id.
    function submitToModule(
        bytes32 moduleId,
        address referral
    ) external payable nonReentrant whenNotPaused(PAUSE_SUBMIT) returns (uint256 sharesAmount) {
        if (msg.value == 0) revert Errors.InvalidAmount();
        sharesAmount = _deposit(moduleId, msg.sender, msg.value, referral, false, bytes32(0));
    }

    /// @notice Deposit ETH and include source attribution metadata for indexers.
    function submitWithSource(
        address referral,
        bytes32 sourceId
    ) external payable nonReentrant whenNotPaused(PAUSE_SUBMIT) returns (uint256 sharesAmount) {
        if (msg.value == 0) revert Errors.InvalidAmount();
        if (defaultModuleId == bytes32(0)) revert DefaultModuleNotSet();
        sharesAmount = _deposit(defaultModuleId, msg.sender, msg.value, referral, true, sourceId);
    }

    /// @notice Deposit ETH and resolve referral from a short-code hash.
    /// @dev Falls back to no referral when the resolver is unset or code is missing.
    function submitWithReferralCode(
        bytes32 referralCode
    ) external payable nonReentrant whenNotPaused(PAUSE_SUBMIT) returns (uint256 sharesAmount) {
        if (msg.value == 0) revert Errors.InvalidAmount();
        if (defaultModuleId == bytes32(0)) revert DefaultModuleNotSet();
        address referral = _resolveReferralCode(referralCode);
        sharesAmount = _deposit(defaultModuleId, msg.sender, msg.value, referral, false, bytes32(0));
    }

    /// @notice Deposit ETH into a specific module and resolve referral from a short-code hash.
    /// @dev Falls back to no referral when the resolver is unset or code is missing.
    function submitToModuleWithReferralCode(
        bytes32 moduleId,
        bytes32 referralCode
    ) external payable nonReentrant whenNotPaused(PAUSE_SUBMIT) returns (uint256 sharesAmount) {
        if (msg.value == 0) revert Errors.InvalidAmount();
        address referral = _resolveReferralCode(referralCode);
        sharesAmount = _deposit(moduleId, msg.sender, msg.value, referral, false, bytes32(0));
    }

    /// @notice Deposit ETH with source attribution and referral short-code hash.
    /// @dev Falls back to no referral when the resolver is unset or code is missing.
    function submitWithSourceAndReferralCode(
        bytes32 referralCode,
        bytes32 sourceId
    ) external payable nonReentrant whenNotPaused(PAUSE_SUBMIT) returns (uint256 sharesAmount) {
        if (msg.value == 0) revert Errors.InvalidAmount();
        if (defaultModuleId == bytes32(0)) revert DefaultModuleNotSet();
        address referral = _resolveReferralCode(referralCode);
        sharesAmount = _deposit(defaultModuleId, msg.sender, msg.value, referral, true, sourceId);
    }

    /// @notice Deposit ETH into a specific module with source attribution and a referral short-code hash.
    /// @dev Falls back to no referral when the resolver is unset or code is missing.
    function submitToModuleWithSourceAndReferralCode(
        bytes32 moduleId,
        bytes32 referralCode,
        bytes32 sourceId
    ) external payable nonReentrant whenNotPaused(PAUSE_SUBMIT) returns (uint256 sharesAmount) {
        if (msg.value == 0) revert Errors.InvalidAmount();
        address referral = _resolveReferralCode(referralCode);
        sharesAmount = _deposit(moduleId, msg.sender, msg.value, referral, true, sourceId);
    }

    /// @notice Deposit ETH into a specific module and include source attribution metadata for indexers.
    function submitToModuleWithSource(
        bytes32 moduleId,
        address referral,
        bytes32 sourceId
    ) external payable nonReentrant whenNotPaused(PAUSE_SUBMIT) returns (uint256 sharesAmount) {
        if (msg.value == 0) revert Errors.InvalidAmount();
        sharesAmount = _deposit(moduleId, msg.sender, msg.value, referral, true, sourceId);
    }

    /// @dev Plain ETH transfer: route to default module (no referral).
    receive() external payable nonReentrant whenNotPaused(PAUSE_SUBMIT) {
        if (msg.value == 0) revert Errors.InvalidAmount();
        if (defaultModuleId == bytes32(0)) revert DefaultModuleNotSet();
        _deposit(defaultModuleId, msg.sender, msg.value, address(0), false, bytes32(0));
    }

    // ── Internal: deposit pipeline ────────────────────────────────────────────

    function _deposit(
        bytes32 moduleId,
        address user,
        uint256 amount,
        address referral,
        bool emitAttribution,
        bytes32 sourceId
    ) internal returns (uint256 sharesAmount) {
        ModuleInfo storage m = _modules[moduleId];
        if (m.addr == address(0)) revert ModuleNotRegistered(moduleId);
        if (!m.active) revert ModuleInactive(moduleId);
        if (m.paused) revert ModulePaused(moduleId);
        _enforceModuleCodeHash(moduleId, m.addr, m.moduleType);
        _enforcePolicy(moduleId, user);

        uint256 currentPooled = _syncAllLSTModules(ST_TOKEN.totalPooledEther());

        // Mint cap: 0 == unlimited; otherwise post-deposit total must not exceed cap.
        if (m.mintCapEth != 0) {
            uint256 newTotal = _effectiveModuleTotalForCap(moduleId, m.addr) + amount;
            if (newTotal > m.mintCapEth) revert MintCapExceeded(moduleId, newTotal, m.mintCapEth);
        }

        _consumeInflow(moduleId, amount);
        _consumeGlobalInflow(amount);

        // Compute shares BEFORE updating pool — pre-deposit exchange rate (no inflation).
        uint256 currentShares = ST_TOKEN.getTotalShares();
        sharesAmount = ShareMath.getSharesByPooledEth(amount, currentShares, currentPooled);
        if (sharesAmount == 0) revert Errors.InvalidAmount();

        // Effects before external call (CEI): cap enforcement and share minting happen
        // before ETH is forwarded to the module. Combined with nonReentrant this ensures
        // state is consistent even if the module's receiveDeposit makes a re-entrant call.
        _enforceGlobalCap(currentPooled + amount);
        _mintWithBootstrap(user, sharesAmount, currentShares);
        _recordReferral(user, referral, amount, sharesAmount);

        // Interaction last: forward ETH to the module after all state changes are committed.
        IStakingModule(m.addr).receiveDeposit{value: amount}();

        emit Deposited(moduleId, user, amount, sharesAmount, referral);
        if (emitAttribution) {
            emit DepositAttributed(moduleId, user, sourceId, amount, sharesAmount, referral);
        }
    }

    // ── Module-callback path: beacon-balance reports ─────────────────────────

    /// @inheritdoc IStakingRouter
    /// @dev Pooled ETH moves only here. `newTarget` is absolute (CL + in-flight deposits);
    ///      `creditable` is absorbed module ETH the oracle's cumulative figure lets us credit.
    ///      When `ST_TOKEN.getTotalShares() == 0`, nothing is credited (carry stays uncredited at
    ///      the module). Gains (CL + credited) above `maxDeltaBps` of the baseline defer the surplus
    ///      credit (carry stays uncredited at the module); a CL-only excess needs a live GOV gain
    ///      override (`gainOverride`) covering the gain (bounded by its amount) or reverts. Net
    ///      losses above `maxLossBps` need a live GUARDIAN loss override (`lossOverride`) covering
    ///      `netLoss`. A loss override never authorises a gain and a gain override never authorises
    ///      a loss. Any accepted loss report clears the loss override; a gain report that uses the
    ///      gain override clears it (`GainOverrideConsumed`).
    ///      The loss cap is per report (adapters enforce the minimum report interval); the adapters'
    ///      `maxSlashBps` is no longer used. A zero baseline requires a live GOV gain override for
    ///      CL recovery when shares exist.
    function reportModuleBeaconBalance(
        bytes32 moduleId,
        uint256 newTarget,
        uint256 creditable,
        uint256 refTimestamp
    ) external override nonReentrant returns (uint256 credited) {
        ModuleInfo storage m = _requireModuleCaller(moduleId);
        _requireValidatorModuleType(moduleId, m.moduleType, this.reportModuleBeaconBalance.selector);
        if (m.paused) revert ModulePaused(moduleId);

        uint256 previousRef = moduleReportRefTime[moduleId];
        if (refTimestamp > block.timestamp || refTimestamp <= previousRef) {
            revert InvalidReportRefTimestamp(moduleId, refTimestamp, previousRef);
        }
        moduleReportRefTime[moduleId] = refTimestamp;

        uint256 prior = moduleBeaconBalance[moduleId];
        uint256 currentPooled = _syncAllLSTModules(ST_TOKEN.totalPooledEther());
        moduleBeaconBalance[moduleId] = newTarget;

        int256 delta;
        uint256 total = newTarget + creditable;
        if (total >= prior) {
            credited = creditable;
            if (prior == 0 && ST_TOKEN.getTotalShares() == 0) {
                if (newTarget != 0) revert BeaconBaselineNotInitialized(moduleId, newTarget);
                credited = 0;
            } else {
                uint256 gain = total - prior;
                uint256 cap = (prior * maxDeltaBps) / 10000;
                if (gain > cap) {
                    uint256 excess = gain - cap;
                    if (excess > creditable) {
                        DeltaOverride storage o = gainOverride[moduleId];
                        if (o.expiry < block.timestamp || o.maxAmount < gain) {
                            if (prior == 0) revert BeaconBaselineNotInitialized(moduleId, newTarget);
                            revert BeaconReportSanityFailed(moduleId, (gain * 10000) / prior, maxDeltaBps);
                        }
                        delete gainOverride[moduleId];
                        emit GainOverrideConsumed(moduleId, gain);
                    } else if (prior != 0) {
                        credited = creditable - excess;
                    }
                }
            }
            uint256 booked = newTarget + credited - prior;
            if (booked != 0) {
                uint256 postPool = currentPooled + booked;
                ST_TOKEN.setTotalPooledEther(postPool);
                if (address(feeController) != address(0)) {
                    _distributeFees(moduleId, booked, postPool);
                }
            }
            delta = _signedDelta(booked, false);
        } else {
            credited = creditable;
            uint256 netLoss = prior - total;
            uint256 lossCap = (prior * maxLossBps) / 10000;
            if (netLoss > lossCap) {
                DeltaOverride storage o = lossOverride[moduleId];
                if (o.expiry < block.timestamp || o.maxAmount < netLoss) {
                    revert NetLossExceedsCap(moduleId, netLoss, lossCap);
                }
                emit LossOverrideConsumed(moduleId, netLoss);
            }
            delete lossOverride[moduleId];
            _applyPoolLoss(moduleId, currentPooled, netLoss);
            delta = _signedDelta(netLoss, true);
        }

        emit ModuleCreditBooked(moduleId, credited, creditable - credited);
        emit ModuleBeaconReported(moduleId, newTarget, delta);
    }

    /// @inheritdoc IStakingRouter
    function notifyBeaconDeposit(bytes32 moduleId, uint256 amount) external override nonReentrant {
        ModuleInfo storage m = _requireModuleCaller(moduleId);
        _requireValidatorModuleType(moduleId, m.moduleType, this.notifyBeaconDeposit.selector);
        moduleBeaconBalance[moduleId] += amount;
        emit BeaconDepositNotified(moduleId, amount);
    }

    /// @inheritdoc IStakingRouter
    function wrapFromModule(
        bytes32 moduleId,
        address recipient,
        uint256 ethEquiv
    ) external override nonReentrant whenNotPaused(PAUSE_SUBMIT) {
        ModuleInfo storage m = _requireModuleCaller(moduleId);
        _requireLSTWrapModuleType(moduleId, m.moduleType, this.wrapFromModule.selector);
        if (!m.active) revert ModuleInactive(moduleId);
        if (m.paused) revert ModulePaused(moduleId);
        if (recipient == address(0)) revert Errors.ZeroAddress();
        if (ethEquiv == 0) revert Errors.InvalidAmount();
        _enforcePolicy(moduleId, recipient);

        uint256 currentPooled = _syncAllLSTModulesExcept(moduleId, ST_TOKEN.totalPooledEther());
        uint256 currentModuleEth = IStakingModule(m.addr).totalEth();
        uint256 priorModuleEth = currentModuleEth > ethEquiv ? currentModuleEth - ethEquiv : 0;
        currentPooled = _syncLSTModuleTo(moduleId, currentPooled, priorModuleEth);

        if (m.mintCapEth != 0) {
            if (currentModuleEth > m.mintCapEth) revert MintCapExceeded(moduleId, currentModuleEth, m.mintCapEth);
        }

        _consumeInflow(moduleId, ethEquiv);
        _consumeGlobalInflow(ethEquiv);

        uint256 currentShares = ST_TOKEN.getTotalShares();
        uint256 shares = ShareMath.getSharesByPooledEth(ethEquiv, currentShares, currentPooled);
        if (shares == 0) revert Errors.InvalidAmount();

        _enforceGlobalCap(currentPooled + ethEquiv);
        _mintWithBootstrap(recipient, shares, currentShares);
        moduleAccountedEth[moduleId] = currentModuleEth;

        emit LSTWrapped(moduleId, recipient, ethEquiv, shares);
    }

    /// @inheritdoc IStakingRouter
    function unwrapToModule(
        bytes32 moduleId,
        address caller,
        uint256 stTokenAmount
    ) external override nonReentrant returns (uint256 ethValue) {
        ModuleInfo storage m = _requireModuleCaller(moduleId);
        _requireLSTWrapModuleType(moduleId, m.moduleType, this.unwrapToModule.selector);
        if (caller == address(0)) revert Errors.ZeroAddress();
        if (stTokenAmount == 0) revert Errors.InvalidAmount();

        // Trust boundary: a module may only burn stToken it already pulled into
        // its own custody. This prevents a compromised module from naming an
        // arbitrary holder and burning third-party shares without approval.
        if (caller != msg.sender) revert ModuleBurnCallerMismatch(moduleId, msg.sender, caller);

        uint256 currentPooled = _syncAllLSTModulesExcept(moduleId, ST_TOKEN.totalPooledEther());
        uint256 currentModuleEth = IStakingModule(m.addr).totalEth();
        currentPooled = _syncLSTModuleTo(moduleId, currentPooled, currentModuleEth);

        // Compute shares from token amount at current exchange rate.
        uint256 shares = ST_TOKEN.getSharesByPooledEth(stTokenAmount);
        if (shares == 0) revert Errors.InvalidAmount();
        ethValue = ST_TOKEN.getPooledEthByShares(shares);

        // Burn the module-custodied shares and reduce pooled ETH at the synced rate.
        ST_TOKEN.burnShares(caller, shares);
        if (currentPooled >= ethValue) {
            ST_TOKEN.setTotalPooledEther(currentPooled - ethValue);
        } else {
            ST_TOKEN.setTotalPooledEther(0);
        }
        moduleAccountedEth[moduleId] = currentModuleEth > ethValue ? currentModuleEth - ethValue : 0;

        emit LSTUnwrapped(moduleId, caller, stTokenAmount, ethValue);
    }

    /// @inheritdoc IStakingRouter
    function syncAccounting() external override nonReentrant returns (uint256 syncedPooledEther) {
        return _syncAllLSTModules(ST_TOKEN.totalPooledEther());
    }

    // ── Fee distribution (mirrors StakingCore behaviour for parity) ──────────

    function _computeFeeShares(
        uint256 treasuryAmount,
        uint256 operatorAmount,
        uint256 referralAmount,
        uint256 debtPoolAmount,
        uint256 newTotalShares,
        uint256 newTotalPooled
    ) private pure returns (uint256, uint256, uint256, uint256) {
        uint256 totalFeeAmount = treasuryAmount + operatorAmount + referralAmount + debtPoolAmount;
        if (totalFeeAmount == 0 || newTotalShares == 0 || totalFeeAmount >= newTotalPooled) {
            return (0, 0, 0, 0);
        }

        uint256 totalFeeShares = (totalFeeAmount * newTotalShares) / (newTotalPooled - totalFeeAmount);
        uint256 treasuryShares = (totalFeeShares * treasuryAmount) / totalFeeAmount;
        uint256 operatorShares = (totalFeeShares * operatorAmount) / totalFeeAmount;
        uint256 referralShares = (totalFeeShares * referralAmount) / totalFeeAmount;
        uint256 debtPoolShares = (totalFeeShares * debtPoolAmount) / totalFeeAmount;

        uint256 allocated = treasuryShares + operatorShares + referralShares + debtPoolShares;
        uint256 remainder = totalFeeShares - allocated;
        if (remainder != 0) {
            if (treasuryAmount != 0) {
                treasuryShares += remainder;
            } else if (operatorAmount != 0) {
                operatorShares += remainder;
            } else if (referralAmount != 0) {
                referralShares += remainder;
            } else {
                debtPoolShares += remainder;
            }
        }
        return (treasuryShares, operatorShares, referralShares, debtPoolShares);
    }

    function _adjustReferralForZeroReferredEth(
        address referralRegistry,
        uint256 referralShares
    ) private view returns (uint256 adjustedTreasuryShares, uint256 adjustedReferralShares) {
        if (referralRegistry == address(0) || referralShares == 0) {
            return (0, 0);
        }

        try IReferralRegistry(referralRegistry).totalReferredEth() returns (uint256 referredEth) {
            if (referredEth == 0) return (referralShares, 0);
            return (0, referralShares);
        } catch {
            // Broken registry: the referral portion goes to treasury.
            return (referralShares, 0);
        }
    }

    function _mintFeeShares(
        address treasury,
        uint256 treasuryShares,
        address operator,
        uint256 operatorShares,
        address referralRegistry,
        uint256 referralShares
    ) private {
        if (treasuryShares > 0) ST_TOKEN.mintShares(treasury, treasuryShares);
        if (operatorShares > 0) ST_TOKEN.mintShares(operator, operatorShares);
        if (referralRegistry != address(0) && referralShares > 0) {
            ST_TOKEN.mintShares(referralRegistry, referralShares);
            try IReferralRegistry(referralRegistry).depositReferralFeeShares(referralShares) {
                // delivered
            } catch {
                // Undo the mint to the registry and give the same shares to treasury (conserved, not doubled).
                ST_TOKEN.burnShares(referralRegistry, referralShares);
                ST_TOKEN.mintShares(treasury, referralShares);
            }
        }
    }

    /// @dev Mints `shares` to `to`. On the first mint into an empty supply, requires a minimum
    ///      amount and carves DEAD_SHARES out of it (rate stays 1.0, totalShares == amount).
    function _mintWithBootstrap(address to, uint256 shares, uint256 supplyBefore) private {
        if (supplyBefore == 0) {
            if (shares < MIN_BOOTSTRAP) revert Errors.InvalidAmount();
            ST_TOKEN.mintShares(DEAD_ADDRESS, DEAD_SHARES);
            ST_TOKEN.mintShares(to, shares - DEAD_SHARES);
        } else {
            ST_TOKEN.mintShares(to, shares);
        }
    }

    function _distributeToDebtPool(address debtPool, uint256 debtPoolShares) private {
        if (debtPool != address(0) && debtPoolShares > 0) {
            ST_TOKEN.mintShares(debtPool, debtPoolShares);

            // Trigger unwrapping to wstETH by calling debt pool
            // DebtPool.receiveStETHAndUnwrap(debtPoolShares)
            // Note: This requires DebtPool to have FEE_CONTROLLER role
            try IDebtPool(debtPool).receiveStETHAndUnwrap(debtPoolShares) {
                // Success: stETH unwrapped to wstETH, no action needed
            } catch {
                // Failure: stETH remains in debt pool, can be unwrapped later
            }
        }
    }

    function _distributeFees(bytes32 moduleId, uint256 rewards, uint256 newTotalPooled) internal {
        // getFeeConfig / computeFees are external calls. If FeeController is misconfigured
        // or reverted, we must NOT propagate the revert — the pool update already landed and
        // oracle liveness is more critical than fee distribution. Fees are skipped for this
        // report cycle; they resume automatically on the next successful report.
        uint256 treasuryAmount;
        uint256 operatorAmount;
        uint256 debtPoolAmount;
        uint256 referralAmount;
        address treasury;
        address operator;
        address referralRegistry;
        address debtPool;
        try feeController.getFeeConfig() returns (
            uint16,
            uint16,
            uint16,
            uint16,
            address t,
            address o,
            address rr,
            address dp
        ) {
            treasury = t;
            operator = o;
            referralRegistry = rr;
            debtPool = dp;
        } catch {
            return;
        }
        try feeController.computeFees(rewards) returns (uint256 ta, uint256 oa, uint256 dpa, uint256 ra) {
            treasuryAmount = ta;
            operatorAmount = oa;
            debtPoolAmount = dpa;
            referralAmount = ra;
        } catch {
            return;
        }
        if (referralRegistry == address(0)) {
            referralAmount = 0;
        }
        if (debtPool == address(0)) {
            debtPoolAmount = 0;
        }
        if (treasuryAmount == 0 && operatorAmount == 0 && referralAmount == 0 && debtPoolAmount == 0) return;

        uint256 totalFee = treasuryAmount + operatorAmount + referralAmount + debtPoolAmount;
        uint256 newTotalShares = ST_TOKEN.getTotalShares();

        // Keep pool accounting strictly tied to real backing (buffer + beacon).
        // Fee recipients are paid via share dilution from existing rewards.

        // Mint fee shares at post-rebase rate so recipients capture exactly their cut.
        (
            uint256 treasuryShares,
            uint256 operatorShares,
            uint256 referralShares,
            uint256 debtPoolShares
        ) = _computeFeeShares(
                treasuryAmount,
                operatorAmount,
                referralAmount,
                debtPoolAmount,
                newTotalShares,
                newTotalPooled
            );

        // If no referred volume exists yet, route referral-share allocation to treasury
        // instead of reverting the whole beacon report path.
        (uint256 adjustedTreasuryShares, uint256 adjustedReferralShares) = _adjustReferralForZeroReferredEth(
            referralRegistry,
            referralShares
        );
        treasuryShares += adjustedTreasuryShares;
        referralShares = adjustedReferralShares;

        // Keep pool accounting strictly tied to real backing (buffer + beacon).
        // Fee recipients are paid via share dilution from existing rewards.
        _mintFeeShares(treasury, treasuryShares, operator, operatorShares, referralRegistry, referralShares);
        _distributeToDebtPool(debtPool, debtPoolShares);

        emit FeeSharesMinted(treasury, treasuryShares, operator, operatorShares);
        emit FeeRoutingTelemetry(
            moduleId,
            rewards,
            treasuryAmount,
            operatorAmount,
            treasuryShares,
            operatorShares,
            totalFee,
            newTotalPooled,
            newTotalPooled
        );
    }

    function _recordReferral(address user, address referral, uint256 amount, uint256 sharesAmount) internal {
        if (referral == address(0) || address(feeController) == address(0)) return;
        (, , , , , , address referralRegistry, ) = feeController.getFeeConfig();
        if (referralRegistry == address(0)) return;
        IReferralRegistry(referralRegistry).recordDeposit(referral, user, amount, sharesAmount);
    }

    function _resolveReferralCode(bytes32 referralCode) internal view returns (address referral) {
        IReferralCodeRegistry registry = referralCodeRegistry;
        if (referralCode == bytes32(0) || address(registry) == address(0)) {
            return address(0);
        }
        try registry.resolveReferralCode(referralCode) returns (address resolved) {
            return resolved;
        } catch {
            return address(0);
        }
    }

    function _consumeInflow(bytes32 moduleId, uint256 amount) internal {
        _consumeWindow(moduleInflowLimitConfig[moduleId], moduleInflowWindowState[moduleId], amount, moduleId, false);
    }

    function _consumeGlobalInflow(uint256 amount) internal {
        _consumeWindow(globalInflowLimitConfig, globalInflowWindowState, amount, bytes32(0), true);
    }

    function _consumeWindow(
        InflowLimitConfig storage cfg,
        InflowWindowState storage windowState,
        uint256 amount,
        bytes32 moduleId,
        bool isGlobal
    ) private {
        if (cfg.windowSeconds == 0 || cfg.maxInflowEthPerWindow == 0) {
            return;
        }

        if (windowState.windowStart == 0 || block.timestamp - windowState.windowStart >= cfg.windowSeconds) {
            windowState.windowStart = block.timestamp;
            windowState.inflowEth = 0;
        }

        uint256 newInflow = windowState.inflowEth + amount;
        if (newInflow > cfg.maxInflowEthPerWindow) {
            if (isGlobal) revert GlobalInflowLimitExceeded(newInflow, cfg.maxInflowEthPerWindow);
            revert InflowLimitExceeded(moduleId, newInflow, cfg.maxInflowEthPerWindow);
        }

        windowState.inflowEth = newInflow;
    }

    function _requireModuleCaller(bytes32 moduleId) internal view returns (ModuleInfo storage m) {
        m = _modules[moduleId];
        if (m.addr == address(0)) revert ModuleNotRegistered(moduleId);
        if (msg.sender != m.addr) revert NotModule(moduleId, msg.sender);
        _enforceModuleCodeHash(moduleId, m.addr, m.moduleType);
    }

    function _requireModuleRegistered(bytes32 moduleId) internal view returns (ModuleInfo storage m) {
        m = _modules[moduleId];
        if (m.addr == address(0)) revert ModuleNotRegistered(moduleId);
    }

    /// @dev Effective module TVL used by mint-cap checks. A validator module's `totalEth()`
    ///      already includes its in-flight (transient) deposits, so no baseline add-back is needed.
    function _effectiveModuleTotalForCap(bytes32, address moduleAddr) internal view returns (uint256) {
        return IStakingModule(moduleAddr).totalEth();
    }

    /// @dev Checks the global pooled-ether cap, updates StToken, and returns `newPooled`.
    ///      Reverts if the cap is set and would be exceeded.
    function _enforceGlobalCap(uint256 newPooled) internal returns (uint256) {
        uint256 cap = maxTotalPooledEther;
        if (cap != 0 && newPooled > cap) revert MaxTotalPooledExceeded(newPooled, cap);
        ST_TOKEN.setTotalPooledEther(newPooled);
        return newPooled;
    }

    function _syncAllLSTModules(uint256 currentPooled) internal returns (uint256) {
        return _syncAllLSTModulesExcept(bytes32(0), currentPooled);
    }

    function _syncAllLSTModulesExcept(
        bytes32 excludedModuleId,
        uint256 currentPooled
    ) internal returns (uint256 syncedPooled) {
        syncedPooled = currentPooled;
        for (uint256 i; i < _lstModuleIds.length; ++i) {
            bytes32 moduleId = _lstModuleIds[i];
            if (moduleId != excludedModuleId) {
                syncedPooled = _syncLSTModuleToCurrent(moduleId, syncedPooled);
            }
        }
    }

    function _syncLSTModuleToCurrent(bytes32 moduleId, uint256 currentPooled) internal returns (uint256) {
        ModuleInfo storage m = _modules[moduleId];
        if (m.addr == address(0) || m.moduleType != MODULE_TYPE_LST_WRAP) return currentPooled;
        return _syncLSTModuleTo(moduleId, currentPooled, IStakingModule(m.addr).totalEth());
    }

    function _applyPoolLoss(bytes32 moduleId, uint256 currentPooled, uint256 loss) private returns (uint256 postPool) {
        if (currentPooled <= loss) {
            emit PoolInsolvent(moduleId, loss, currentPooled);
        } else {
            postPool = currentPooled - loss;
        }
        ST_TOKEN.setTotalPooledEther(postPool);
    }

    function _syncLSTModuleTo(
        bytes32 moduleId,
        uint256 currentPooled,
        uint256 currentEth
    ) internal returns (uint256 syncedPooled) {
        uint256 previousEth = moduleAccountedEth[moduleId];
        if (currentEth == previousEth) return currentPooled;

        moduleAccountedEth[moduleId] = currentEth;
        if (currentEth > previousEth) {
            uint256 gain = currentEth - previousEth;
            syncedPooled = currentPooled + gain;
            ST_TOKEN.setTotalPooledEther(syncedPooled);
            emit ModuleAccountingSynced(moduleId, previousEth, currentEth, _signedDelta(gain, false));
            return syncedPooled;
        }

        uint256 loss = previousEth - currentEth;
        syncedPooled = _applyPoolLoss(moduleId, currentPooled, loss);
        emit ModuleAccountingSynced(moduleId, previousEth, currentEth, _signedDelta(loss, true));
    }

    function _signedDelta(uint256 amount, bool negative) private pure returns (int256) {
        if (amount > uint256(type(int256).max)) revert Errors.InvalidAmount();
        // forge-lint: disable-next-line(unsafe-typecast)
        int256 signedAmount = int256(amount);
        return negative ? -signedAmount : signedAmount;
    }

    function _enforcePolicy(bytes32 moduleId, address account) internal view {
        IInstitutionalPolicyRegistry registry = policyRegistry;
        bytes32 policyId = modulePolicyId[moduleId];
        if (address(registry) == address(0) || policyId == bytes32(0)) {
            return;
        }
        if (!registry.isAllowed(policyId, account)) {
            revert PolicyDenied(moduleId, policyId, account);
        }
    }

    function _isValidatorModuleType(bytes32 moduleType) internal pure returns (bool) {
        return moduleType == MODULE_TYPE_SOLO_VALIDATOR || moduleType == MODULE_TYPE_DVT_VALIDATOR;
    }

    function _requireValidatorModuleType(bytes32 moduleId, bytes32 moduleType, bytes4 action) internal pure {
        if (!_isValidatorModuleType(moduleType)) {
            revert ModuleTypeActionMismatch(moduleId, moduleType, action);
        }
    }

    function _requireLSTWrapModuleType(bytes32 moduleId, bytes32 moduleType, bytes4 action) internal pure {
        if (moduleType != MODULE_TYPE_LST_WRAP) {
            revert ModuleTypeActionMismatch(moduleId, moduleType, action);
        }
    }

    // ── GOV: module registry ──────────────────────────────────────────────────

    function _validateModuleId(bytes32 moduleId) private pure {
        if (moduleId == bytes32(0)) revert Errors.InvalidAmount();
    }

    function _validateModuleAddress(address moduleAddr) private view {
        if (moduleAddr == address(0)) revert Errors.ZeroAddress();
        if (moduleAddr.code.length == 0) revert ModuleAddressNotContract(moduleAddr);
    }

    function _validateModuleNotRegistered(bytes32 moduleId, address moduleAddr) private view {
        if (_modules[moduleId].addr != address(0)) revert ModuleAlreadyRegistered(moduleId);
        bytes32 existingModuleId = _moduleIdByAddress[moduleAddr];
        if (existingModuleId != bytes32(0)) {
            revert ModuleAddressAlreadyRegistered(moduleAddr, existingModuleId);
        }
    }

    function _validateModuleWiring(bytes32 moduleId, address moduleAddr) private view {
        address wiredRouter = address(IStakingModule(moduleAddr).ROUTER());
        if (wiredRouter != address(this)) {
            revert ModuleRouterMismatch(moduleId, moduleAddr, address(this), wiredRouter);
        }
        bytes32 moduleReportedId = IStakingModule(moduleAddr).MODULE_ID();
        if (moduleReportedId != moduleId) {
            revert ModuleIdMismatch(moduleId, moduleReportedId);
        }
    }

    function _moduleCodeHash(address moduleAddr) private view returns (bytes32) {
        try IStakingModule(moduleAddr).implementationCodeHash() returns (bytes32 codeHash) {
            if (codeHash != bytes32(0)) return codeHash;
        } catch {
            // Non-proxy or legacy modules can still be governed by runtime hash.
        }
        return moduleAddr.codehash;
    }

    function _enforceModuleCodeHash(bytes32 moduleId, address moduleAddr, bytes32 mType) private view {
        if (enforceModuleCodeHashAllowlist) {
            bytes32 codeHash = _moduleCodeHash(moduleAddr);
            if (!moduleCodeHashAllowed[mType][codeHash]) {
                revert ModuleCodeHashNotAllowed(moduleId, moduleAddr, mType, codeHash);
            }
        }
    }

    function registerModule(bytes32 moduleId, address moduleAddr, uint256 mintCapEth) external onlyRole(GOV) {
        _validateModuleId(moduleId);
        _validateModuleAddress(moduleAddr);
        _validateModuleNotRegistered(moduleId, moduleAddr);
        _validateModuleWiring(moduleId, moduleAddr);

        bytes32 mType = IStakingModule(moduleAddr).moduleType();
        _enforceModuleCodeHash(moduleId, moduleAddr, mType);

        _modules[moduleId] = ModuleInfo({
            addr: moduleAddr,
            moduleType: mType,
            mintCapEth: mintCapEth,
            active: true,
            paused: false
        });
        _moduleIdByAddress[moduleAddr] = moduleId;
        if (mType == MODULE_TYPE_LST_WRAP) {
            _lstModuleIds.push(moduleId);
            moduleAccountedEth[moduleId] = IStakingModule(moduleAddr).totalEth();
        } else if (_isValidatorModuleType(mType)) {
            _validatorModuleIds.push(moduleId);
        }
        emit ModuleRegistered(moduleId, moduleAddr, mType, mintCapEth);
    }

    function setMintCap(bytes32 moduleId, uint256 mintCapEth) external onlyRole(GOV) {
        ModuleInfo storage m = _requireModuleRegistered(moduleId);
        m.mintCapEth = mintCapEth;
        emit ModuleMintCapSet(moduleId, mintCapEth);
    }

    /// @notice Configure optional per-module inflow limiter.
    /// @dev Disabled whenever `windowSeconds == 0` or `maxInflowEthPerWindow == 0`.
    function setModuleInflowLimit(
        bytes32 moduleId,
        uint256 windowSeconds,
        uint256 maxInflowEthPerWindow
    ) external onlyRole(GOV) {
        _requireModuleRegistered(moduleId);
        moduleInflowLimitConfig[moduleId] = InflowLimitConfig({
            windowSeconds: windowSeconds,
            maxInflowEthPerWindow: maxInflowEthPerWindow
        });
        delete moduleInflowWindowState[moduleId];
        emit ModuleInflowLimitSet(moduleId, windowSeconds, maxInflowEthPerWindow);
    }

    /// @notice Configure optional global inflow limiter across all module routes.
    /// @dev Disabled whenever `windowSeconds == 0` or `maxInflowEthPerWindow == 0`.
    function setGlobalInflowLimit(uint256 windowSeconds, uint256 maxInflowEthPerWindow) external onlyRole(GOV) {
        globalInflowLimitConfig = InflowLimitConfig({
            windowSeconds: windowSeconds,
            maxInflowEthPerWindow: maxInflowEthPerWindow
        });
        delete globalInflowWindowState;
        emit GlobalInflowLimitSet(windowSeconds, maxInflowEthPerWindow);
    }

    /// @notice Set or clear institutional policy registry. Zero address disables policy checks.
    function setPolicyRegistry(address registry) external onlyRole(GOV) {
        policyRegistry = IInstitutionalPolicyRegistry(registry);
        emit PolicyRegistrySet(registry);
    }

    /// @notice Assign policy id for a module. Set to zero bytes32 to disable module-level policy checks.
    function setModulePolicy(bytes32 moduleId, bytes32 policyId) external onlyRole(GOV) {
        _requireModuleRegistered(moduleId);
        modulePolicyId[moduleId] = policyId;
        emit ModulePolicySet(moduleId, policyId);
    }

    /// @notice Allow or disallow a module runtime code hash for a module type.
    function setModuleCodeHashAllowed(bytes32 moduleType, bytes32 codeHash, bool allowed) external onlyRole(GOV) {
        if (moduleType == bytes32(0) || codeHash == bytes32(0)) {
            revert InvalidModuleCodeHashInput(moduleType, codeHash);
        }
        moduleCodeHashAllowed[moduleType][codeHash] = allowed;
        emit ModuleCodeHashAllowedSet(moduleType, codeHash, allowed);
    }

    /// @notice Enable code-hash allowlist enforcement (one-way latch).
    /// @dev Enforcement starts DISABLED at deployment. Once enabled via governance (GOV + timelock),
    ///      it cannot be disabled. Modules registered before enforcement is enabled
    ///      continue to work — the hash check runs at call-time, not at registration.
    function enableCodeHashEnforcement() external onlyRole(GOV) {
        if (enforceModuleCodeHashAllowlist) revert CodeHashEnforcementAlreadyEnabled();
        enforceModuleCodeHashAllowlist = true;
        emit ModuleCodeHashAllowlistEnforcementSet(true);
    }

    function setDefaultModule(bytes32 moduleId) external onlyRole(GOV) {
        _requireModuleRegistered(moduleId);
        defaultModuleId = moduleId;
        emit DefaultModuleSet(moduleId);
    }

    function pauseModule(bytes32 moduleId) external onlyRole(GUARDIAN) {
        ModuleInfo storage m = _requireModuleRegistered(moduleId);
        m.paused = true;
        emit ModulePausedSet(moduleId, true);
    }

    function unpauseModule(bytes32 moduleId) external onlyRole(GOV) {
        ModuleInfo storage m = _requireModuleRegistered(moduleId);
        m.paused = false;
        emit ModulePausedSet(moduleId, false);
    }

    function setFeeController(address fc) external onlyRole(GOV) {
        if (fc == address(0)) revert Errors.ZeroAddress();
        feeController = FeeController(fc);
        emit FeeControllerSet(fc);
    }

    /// @notice Set or clear the referral short-code resolver.
    /// @dev Zero address disables code resolution. Non-zero must implement
    ///      `resolveReferralCode(bytes32)`. Interface validation is performed
    ///      via a try-catch call to ensure the contract implements the required
    ///      function, rather than checking against a specific interface ID.
    function setReferralCodeRegistry(address registry) external onlyRole(GOV) {
        if (registry != address(0)) {
            if (registry.code.length == 0) revert ReferralCodeRegistryNotContract(registry);
            try IReferralCodeRegistry(registry).resolveReferralCode(bytes32(0)) returns (address) {} catch {
                revert ReferralCodeRegistryInvalid(registry);
            }
        }
        referralCodeRegistry = IReferralCodeRegistry(registry);
        emit ReferralCodeRegistrySet(registry);
    }

    /// @notice Update the per-report sanity bound on beacon-balance gains.
    /// @param bps New maximum gain in basis points (10000 = 100%).
    ///         Hard ceiling at 1000 (10%) on this setting; values above 1000 revert regardless of GOV.
    ///         A live GOV gain override (`setGainOverride`) lets one gain through whose excess over
    ///         this cap is not covered by creditable EL receipts; its `maxGain` bounds the full gain
    ///         (CL + credited).
    function setMaxDeltaBps(uint256 bps) external onlyRole(GOV) {
        if (bps > 1000) revert Errors.InvalidAmount();
        maxDeltaBps = bps;
        emit MaxDeltaBpsSet(bps);
    }

    /// @notice Set the per-report net-loss cap (bps of the module baseline).
    ///         Losses above this cap need a live GUARDIAN loss override (`setLossOverride`).
    function setMaxLossBps(uint256 bps) external onlyRole(GOV) {
        if (bps > 10000) revert Errors.InvalidAmount();
        maxLossBps = bps;
        emit MaxLossBpsSet(bps);
    }

    /// @notice Allow one net loss above `maxLossBps` of at most `maxLoss` on `moduleId` until `expiry`.
    /// @dev GUARDIAN (fast path, not the timelock). Expiry is at most 3 days ahead.
    ///      Loss-only: does not authorise over-cap gains. Single-use and cleared on any accepted loss report.
    function setLossOverride(bytes32 moduleId, uint256 maxLoss, uint256 expiry) external onlyRole(GUARDIAN) {
        _setOverride(moduleId, maxLoss, expiry, false);
        emit LossOverrideSet(moduleId, maxLoss, expiry);
    }

    /// @notice Allow one gain above `maxDeltaBps` whose excess is not covered by creditable EL
    ///         receipts (or a zero-baseline recovery), with the full gain at most `maxGain`, on
    ///         `moduleId` until `expiry`.
    /// @dev GOV only. Expiry is at most 3 days ahead. Replaces any existing gain override on `moduleId`.
    ///      Gain-only: does not authorise over-cap losses. Single-use; cleared on consumption only. Stored apart from the
    ///      GUARDIAN loss override, so neither role can overwrite or clear the other's.
    function setGainOverride(bytes32 moduleId, uint256 maxGain, uint256 expiry) external onlyRole(GOV) {
        _setOverride(moduleId, maxGain, expiry, true);
        emit GainOverrideSet(moduleId, maxGain, expiry);
    }

    function _setOverride(bytes32 moduleId, uint256 maxDelta, uint256 expiry, bool gain) internal {
        _requireModuleRegistered(moduleId);
        if (expiry > block.timestamp + 3 days) revert Errors.InvalidAmount();
        DeltaOverride memory o = DeltaOverride({maxAmount: maxDelta, expiry: expiry});
        if (gain) gainOverride[moduleId] = o;
        else lossOverride[moduleId] = o;
    }

    /// @notice Set a global cap on totalPooledEther. 0 = unlimited.
    /// @param cap New maximum total pooled ETH in wei.
    function setMaxTotalPooledEther(uint256 cap) external onlyRole(GOV) {
        maxTotalPooledEther = cap;
        emit MaxTotalPooledEtherSet(cap);
    }

    // ── GUARDIAN: pause hub ──────────────────────────────────────────────────

    function pause(uint16 fnId) external onlyRole(GUARDIAN) {
        _pause(fnId);
    }

    function unpause(uint16 fnId) external onlyRole(GOV) {
        _unpause(fnId);
    }

    /// @notice Emergency: pause submit AND every registered module flag.
    /// @dev Iterates a caller-supplied list; we don't store enumerable list to keep storage lean.
    function emergencyPauseAll(bytes32[] calldata moduleIds) external onlyRole(GUARDIAN) {
        _pause(PAUSE_SUBMIT);
        for (uint256 i; i < moduleIds.length; ++i) {
            ModuleInfo storage m = _modules[moduleIds[i]];
            if (m.addr != address(0)) {
                m.paused = true;
                emit ModulePausedSet(moduleIds[i], true);
            }
        }
    }

    // ── Views ────────────────────────────────────────────────────────────────

    /// @inheritdoc IStakingRouter
    function modules(
        bytes32 moduleId
    ) external view override returns (address addr, bytes32 moduleType, uint256 mintCapEth, bool active, bool paused) {
        ModuleInfo storage m = _modules[moduleId];
        return (m.addr, m.moduleType, m.mintCapEth, m.active, m.paused);
    }

    /// @notice ETH attributable to the system, summed across an explicit list of modules.
    ///         Off-chain observers compute this by enumerating ModuleRegistered events.
    function totalEthOf(bytes32[] calldata ids) external view returns (uint256 sum) {
        for (uint256 i; i < ids.length; ++i) {
            address a = _modules[ids[i]].addr;
            if (a != address(0)) sum += IStakingModule(a).totalEth();
        }
    }

    /// @notice Smallest `moduleReportRefTime` over registered validator modules that hold
    ///         beacon exposure or have reported (paused or inactive modules stay in the min). The queue only finalizes requests made before this time.
    /// @dev A module that never deposited and never reported (baseline 0, ref time 0) has no
    ///      exposure and is skipped; any exposed module that never reported yields 0 (blocks).
    ///      With no exposed module the gate is open (type(uint256).max).
    function minValidatorReportRefTime() external view override returns (uint256 minRef) {
        minRef = type(uint256).max;
        for (uint256 i; i < _validatorModuleIds.length; ++i) {
            bytes32 id = _validatorModuleIds[i];
            uint256 ref = moduleReportRefTime[id];
            if (ref == 0 && moduleBeaconBalance[id] == 0) continue;
            if (ref < minRef) minRef = ref;
        }
    }

    // ── Storage gap ─────────────────────────────────────────────────────────────
    // 46 - 5 new slots (maxLossBps, moduleReportRefTime, lossOverride, gainOverride, _validatorModuleIds)
    uint256[41] private __gap;
}
