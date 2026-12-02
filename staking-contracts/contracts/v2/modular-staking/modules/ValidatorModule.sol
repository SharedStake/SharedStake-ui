// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.20;

import {AccessControlUpgradeable} from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import {ContextUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ContextUpgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/security/ReentrancyGuardUpgradeable.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {IStakingRouter} from "../interfaces/IStakingRouter.sol";
import {IStakingModule} from "../interfaces/IStakingModule.sol";
import {IDepositContract} from "../../interfaces/IDepositContract.sol";
import {IOperatorRegistry} from "../interfaces/IOperatorRegistry.sol";
import {GranularPauseUpgradeable} from "../../lib/GranularPauseUpgradeable.sol";
import {Errors} from "../../lib/Errors.sol";

interface IFundableQueue {
    function receiveFunding() external payable;
    function unfundedPending() external view returns (uint256);
}

/// @title ValidatorModule - solo-validator staking module behind StakingRouter
/// @notice Refactor of `StakingCore`. The Router is now the sole MINTER on StToken,
///         so this module never touches share supply directly. Instead it:
///           1. Buffers ETH on `receiveDeposit()` (router-only entry).
///           2. Pushes 32-ETH chunks to the canonical beacon-chain deposit contract.
///           3. Forwards oracle-validated beacon balance reports to the Router so the
///              Router can rebase StToken.
///
///         ETH that reaches the module from outside `receiveDeposit` (validator exits, skims,
///         donations) is first absorbed into `_uncreditedEther`; it becomes spendable
///         (`_bufferedEther`) only when an oracle report credits it. Withdrawal credentials are
///         derived from this contract's address, so exit proceeds always land here.
///
/// Roles:
///   GOV          — config
///   ORACLE       — submit beacon balance reports (typically `OracleAdapter`)
///   GUARDIAN     — emergency pause
///   NODE_OPERATOR— call `depositToBeaconChain` with a validator's deposit data
/// @custom:oz-upgrades-unsafe-allow constructor
contract ValidatorModule is Initializable, UUPSUpgradeable, AccessControlUpgradeable, ReentrancyGuardUpgradeable, GranularPauseUpgradeable, IStakingModule {
    // ── Roles ─────────────────────────────────────────────────────────────────
    bytes32 public constant GOV = keccak256("GOV");
    bytes32 public constant ORACLE = keccak256("ORACLE");
    bytes32 public constant GUARDIAN = keccak256("GUARDIAN");
    bytes32 public constant NODE_OPERATOR = keccak256("NODE_OPERATOR");

    // ── Pause IDs ─────────────────────────────────────────────────────────────
    /// @notice Blocks `receiveDeposit`, `reportBeacon`, and `depositToBeaconChain`.
    uint16 public constant PAUSE_RECEIVE = 0;
    /// @notice Blocks `fundWithdrawals`.
    uint16 public constant PAUSE_FUND_WITHDRAWALS = 1;

    // ── Constants ─────────────────────────────────────────────────────────────
    /// @notice Default mainnet beacon-chain deposit contract address. Used when
    ///         the constructor receives `address(0)` for `beaconDepositContract`.
    address public constant DEFAULT_BEACON_DEPOSIT_CONTRACT = 0x00000000219ab540356cBB839Cbe05303d7705Fa;
    uint256 public constant DEPOSIT_AMOUNT = 32 ether;

    // ── State (was immutables) ────────────────────────────────────────────────
    IStakingRouter public ROUTER;
    bytes32 public MODULE_ID;
    /// @notice Configurable beacon-chain deposit contract. Defaults to the mainnet
    ///         address when constructor arg is `address(0)`. Holesky/Hoodi and
    ///         hardhat tests pass alternative addresses.
    address public BEACON_DEPOSIT_CONTRACT;

    // ── State ─────────────────────────────────────────────────────────────────
    uint256 internal _bufferedEther; // ETH held here, pending validator assignment
    uint256 internal _beaconBalance; // last reported sum of validator balances
    uint256 internal _beaconValidators; // last reported validator count
    uint256 internal _depositedValidatorCount; // number of validator deposits ever pushed on beacon
    bytes32 private __deprecated_expectedWithdrawalCredentials; // slot kept; credentials are now derived
    mapping(bytes32 => bool) internal _depositedPubkeys; // keccak256(pubkey) → already deposited
    IOperatorRegistry public operatorRegistry; // Optional operator registry for bond-based access
    mapping(bytes32 => bool) public approvedPubkeys; // keccak256(pubkey) → pre-approved for deposit
    uint256 internal _uncreditedEther; // absorbed from outside receiveDeposit, not yet credited by a report
    uint256 internal _totalReceived; // cumulative ETH absorbed from outside receiveDeposit
    uint256 internal _totalCredited; // cumulative ETH credited into `_bufferedEther` by reports
    uint256 internal _writtenOff; // deposits written off by GOV because they never appeared
    address public withdrawalQueue; // queue funded by `fundWithdrawals`

    // ── Events ────────────────────────────────────────────────────────────────
    event DepositReceived(uint256 amount, uint256 newBufferedEther);
    event BeaconReported(uint256 beaconValidators, uint256 beaconBalance);
    event EthAbsorbed(uint256 amount, uint256 newUncreditedEther);
    event EthCredited(uint256 amount, uint256 newBufferedEther, uint256 uncreditedEther);
    event WithdrawalsFunded(address indexed queue, uint256 amount, uint256 newBufferedEther);
    event WithdrawalQueueSet(address indexed queue);
    event DepositsWrittenOff(uint256 count, uint256 totalWrittenOff);
    event BeaconChainDeposit(bytes pubkey, uint256 amount, uint256 newBufferedEther);
    event OperatorRegistrySet(address indexed registry);
    event PubkeyApproved(bytes32 indexed pubkeyHash);
    event PubkeyRevoked(bytes32 indexed pubkeyHash);

    // ── Errors ────────────────────────────────────────────────────────────────
    error NotRouter(address caller);
    error InsufficientBuffer(uint256 available, uint256 required);
    error BeaconBalanceSanityFailed(uint256 reported, uint256 maxAllowed);
    error BeaconValidatorCountSanityFailed(uint256 reported, uint256 maxAllowed);
    error InvalidBeaconReportTuple(uint256 beaconValidators, uint256 beaconBalance);
    error BeaconValidatorCountNotMonotonic(uint256 reported, uint256 previous);
    error InsufficientMissingDeposits(uint256 requested, uint256 missing);
    error DepositReserveViolated(uint256 bufferAfter, uint256 unfundedPending);
    error InvalidWithdrawalCredentials();
    error BeaconDepositContractUnavailable(address beaconDepositContract);
    error DuplicatePubkey(bytes32 pubkeyHash);
    error OperatorNotEligible(address operator);
    error PubkeyNotApproved(bytes32 pubkeyHash);

    constructor() {
        _disableInitializers();
    }

    function initialize(address router, bytes32 moduleId, address gov, address beaconDepositContract) public virtual initializer {
        __AccessControl_init();
        __ReentrancyGuard_init();
        __UUPSUpgradeable_init();

        if (router == address(0) || gov == address(0)) revert Errors.ZeroAddress();
        if (moduleId == bytes32(0)) revert Errors.InvalidAmount();
        ROUTER = IStakingRouter(router);
        MODULE_ID = moduleId;
        BEACON_DEPOSIT_CONTRACT = beaconDepositContract == address(0)
            ? DEFAULT_BEACON_DEPOSIT_CONTRACT
            : beaconDepositContract;

        _grantRole(DEFAULT_ADMIN_ROLE, gov);
        _grantRole(GOV, gov);
        _grantRole(GUARDIAN, gov);
    }

    function _authorizeUpgrade(address) internal override onlyRole(GOV) {}

    /// @dev Disambiguate _msgSender across ContextUpgradeable and GranularPauseUpgradeable.
    function _msgSender() internal view override(ContextUpgradeable, GranularPauseUpgradeable) returns (address) {
        return ContextUpgradeable._msgSender();
    }

    // ── Module hooks (router-only) ───────────────────────────────────────────

    modifier onlyRouter() {
        if (msg.sender != address(ROUTER)) revert NotRouter(msg.sender);
        _;
    }

    /// @inheritdoc IStakingModule
    function receiveDeposit() external payable virtual override onlyRouter whenNotPaused(PAUSE_RECEIVE) {
        _bufferedEther += msg.value;
        emit DepositReceived(msg.value, _bufferedEther);
    }

    /// @inheritdoc IStakingModule
    function totalEth() external view virtual override returns (uint256) {
        return _bufferedEther + _beaconBalance + _transientEther();
    }

    /// @dev Deposits pushed to the beacon chain that have not appeared yet (and were not written off).
    function _transientEther() internal view returns (uint256) {
        return (_depositedValidatorCount - _beaconValidators - _writtenOff) * DEPOSIT_AMOUNT;
    }

    /// @inheritdoc IStakingModule
    function moduleType() external pure virtual override returns (bytes32) {
        return keccak256("SOLO_VALIDATOR");
    }

    /// @inheritdoc IStakingModule
    function implementationCodeHash() external view virtual override returns (bytes32) {
        address implementation = _getImplementation();
        if (implementation == address(0)) return address(this).codehash;
        return implementation.codehash;
    }

    // ── Oracle reporting ─────────────────────────────────────────────────────

    /// @notice Absorb ETH that arrived outside `receiveDeposit` (exits, skims, donations).
    ///         Permissionless. Absorbed ETH is not credited (not spendable, not pooled) until a report.
    function absorb() external nonReentrant returns (uint256 absorbed) {
        return _absorb();
    }

    function _absorb() internal returns (uint256 absorbed) {
        uint256 accounted = _bufferedEther + _uncreditedEther;
        uint256 bal = address(this).balance;
        if (bal <= accounted) return 0;
        absorbed = bal - accounted;
        _uncreditedEther += absorbed;
        _totalReceived += absorbed;
        emit EthAbsorbed(absorbed, _uncreditedEther);
    }

    /// @notice ORACLE forwards a (already sanity-checked at adapter) report.
    /// @param appearedValidators   Cumulative count of this module's deposits that ever appeared on the CL
    ///                             (exited validators stay counted).
    /// @param clBalance            Sum of current CL balances of the module's validators.
    /// @param cumulativeReceived   All ETH that ever reached the module from outside `receiveDeposit`.
    /// @param refTimestamp         Reference time of the report; strictly increasing, not in the future.
    function reportBeacon(
        uint256 appearedValidators,
        uint256 clBalance,
        uint256 cumulativeReceived,
        uint256 refTimestamp
    ) external onlyRole(ORACLE) nonReentrant whenNotPaused(PAUSE_RECEIVE) {
        _absorb();

        if (appearedValidators < _beaconValidators) {
            revert BeaconValidatorCountNotMonotonic(appearedValidators, _beaconValidators);
        }
        // Appeared validators cannot exceed deposits that can still appear.
        if (appearedValidators > _depositedValidatorCount) {
            revert BeaconValidatorCountSanityFailed(appearedValidators, _depositedValidatorCount);
        }
        // A written-off deposit that appeared after all: shrink the write-off (gain flows through the cap).
        if (appearedValidators + _writtenOff > _depositedValidatorCount) {
            _writtenOff = _depositedValidatorCount - appearedValidators;
        }
        uint256 maxAppeared = _depositedValidatorCount - _writtenOff;
        // Balance cap per appeared validator (also bounds the first report); none appeared => zero.
        uint256 maxPlausible = appearedValidators * 48 ether;
        if (clBalance > maxPlausible) revert BeaconBalanceSanityFailed(clBalance, maxPlausible);
        if (appearedValidators == 0 && clBalance != 0) {
            revert InvalidBeaconReportTuple(appearedValidators, clBalance);
        }

        // Credit only what the module really received, as bounded by the oracle's claim.
        uint256 received = cumulativeReceived < _totalReceived ? cumulativeReceived : _totalReceived;
        uint256 creditable = received > _totalCredited ? received - _totalCredited : 0;

        uint256 transient = (maxAppeared - appearedValidators) * DEPOSIT_AMOUNT;
        uint256 credited = ROUTER.reportModuleBeaconBalance(MODULE_ID, clBalance + transient, creditable, refTimestamp);
        if (credited > creditable) credited = creditable;

        _uncreditedEther -= credited;
        _bufferedEther += credited;
        _totalCredited += credited;
        _beaconValidators = appearedValidators;
        _beaconBalance = clBalance;

        emit BeaconReported(appearedValidators, clBalance);
        if (credited != 0) emit EthCredited(credited, _bufferedEther, _uncreditedEther);
    }

    /// @notice Move credited buffer ETH to the withdrawal queue to cover unfunded requests.
    ///         Permissionless: fixed destination, bounded by buffer and the queue's unfunded demand.
    ///         Pooled ETH is unchanged (module buffer becomes queue `fundedEther`).
    function fundWithdrawals(
        uint256 maxAmount
    ) external nonReentrant whenNotPaused(PAUSE_FUND_WITHDRAWALS) returns (uint256 amount) {
        address queue = withdrawalQueue;
        if (queue == address(0)) return 0;
        amount = IFundableQueue(queue).unfundedPending();
        if (amount > _bufferedEther) amount = _bufferedEther;
        if (amount > maxAmount) amount = maxAmount;
        if (amount == 0) return 0;
        _bufferedEther -= amount;
        IFundableQueue(queue).receiveFunding{value: amount}();
        emit WithdrawalsFunded(queue, amount, _bufferedEther);
    }

    // ── Beacon-chain deposit (NODE_OPERATOR) ─────────────────────────────────

    /// @notice Push exactly 32 ETH from the buffer into the canonical beacon deposit
    ///         contract using the supplied validator credentials. Notifies the Router
    ///         so its `moduleBeaconBalance` baseline tracks the principal.
    function depositToBeaconChain(
        bytes calldata pubkey,
        bytes calldata withdrawal_credentials,
        bytes calldata signature,
        bytes32 deposit_data_root
    ) external virtual onlyRole(NODE_OPERATOR) nonReentrant whenNotPaused(PAUSE_RECEIVE) {
        // Check operator registry if configured
        if (address(operatorRegistry) != address(0)) {
            if (!operatorRegistry.canDeposit(msg.sender)) revert OperatorNotEligible(msg.sender);
        }

        _doBeaconDeposit(pubkey, withdrawal_credentials, signature, deposit_data_root);

        // Increment active validator count after successful deposit.
        // NOTE: decrementActive is the keeper's responsibility on validator exit.
        // It must be called (via OperatorRegistry.decrementActive or the GOV escape
        // hatch adminDecrementActive) once the validator has fully exited the beacon
        // chain (EL withdrawal received + validator balance = 0). Omitting this call
        // will permanently exhaust canDeposit() slots and block exitBond().
        if (address(operatorRegistry) != address(0)) {
            operatorRegistry.incrementActive(msg.sender);
        }
    }

    /// @dev Core deposit logic extracted so subclasses (e.g. DVTModule) can reuse
    ///      it without duplicating reentrancy guards.
    // Complexity is accepted here: deposit checks are kept inline so the guard order is easy to audit.
    // solhint-disable-next-line code-complexity
    function _doBeaconDeposit(
        bytes calldata pubkey,
        bytes calldata withdrawal_credentials,
        bytes calldata signature,
        bytes32 deposit_data_root
    ) internal {
        if (_bufferedEther < DEPOSIT_AMOUNT) {
            revert InsufficientBuffer(_bufferedEther, DEPOSIT_AMOUNT);
        }

        // Credentials are bound to this module: exits and skims pay back to this contract.
        bytes32 expected = expectedWithdrawalCredentials();
        if (withdrawal_credentials.length != 32) revert InvalidWithdrawalCredentials();
        bytes32 provided;
        assembly {
            provided := calldataload(add(withdrawal_credentials.offset, 0))
        }
        if (provided != expected) revert InvalidWithdrawalCredentials();

        if (BEACON_DEPOSIT_CONTRACT.code.length == 0) {
            revert BeaconDepositContractUnavailable(BEACON_DEPOSIT_CONTRACT);
        }

        bytes32 pkHash = keccak256(pubkey);
        if (!approvedPubkeys[pkHash]) revert PubkeyNotApproved(pkHash);
        if (_depositedPubkeys[pkHash]) revert DuplicatePubkey(pkHash);
        // Clear approval before external call — each pubkey can only be deposited once
        delete approvedPubkeys[pkHash];

        _bufferedEther -= DEPOSIT_AMOUNT;
        // Keep enough buffer to cover withdrawal requests the queue has not been funded for.
        address queue = withdrawalQueue;
        if (queue != address(0)) {
            uint256 unfunded = IFundableQueue(queue).unfundedPending();
            if (_bufferedEther < unfunded) revert DepositReserveViolated(_bufferedEther, unfunded);
        }

        IDepositContract(BEACON_DEPOSIT_CONTRACT).deposit{value: DEPOSIT_AMOUNT}(
            pubkey,
            withdrawal_credentials,
            signature,
            deposit_data_root
        );

        // Mark deposited only after confirmed success — prevents permanent blacklist if
        // the beacon deposit reverts (e.g. malformed BLS data), which would brick the pubkey
        // by setting _depositedPubkeys = true with no actual on-chain deposit.
        _depositedPubkeys[pkHash] = true;
        _depositedValidatorCount += 1;

        ROUTER.notifyBeaconDeposit(MODULE_ID, DEPOSIT_AMOUNT);
        emit BeaconChainDeposit(pubkey, DEPOSIT_AMOUNT, _bufferedEther);
    }

    // ── Admin ────────────────────────────────────────────────────────────────

    /// @notice Withdrawal credentials every beacon deposit must carry: 0x01 type, this contract.
    function expectedWithdrawalCredentials() public view returns (bytes32) {
        return bytes32(abi.encodePacked(bytes1(0x01), bytes11(0), address(this)));
    }

    /// @notice Set the withdrawal queue that `fundWithdrawals` pays into.
    function setWithdrawalQueue(address queue) external onlyRole(GOV) {
        withdrawalQueue = queue;
        emit WithdrawalQueueSet(queue);
    }

    /// @notice Write off deposits that never appeared on the beacon chain. The loss reaches
    ///         pooled ETH at the next report (through the transient term and the loss cap).
    function writeOffMissingDeposits(uint256 count) external onlyRole(GOV) {
        uint256 missing = _depositedValidatorCount - _beaconValidators - _writtenOff;
        if (count == 0 || count > missing) revert InsufficientMissingDeposits(count, missing);
        _writtenOff += count;
        emit DepositsWrittenOff(count, _writtenOff);
    }

    /// @notice Pre-approve a validator pubkey for beacon deposit. Must be called by GOV
    ///         before `depositToBeaconChain` to prevent withdrawal-credential frontrun attacks.
    function approvePubkey(bytes calldata pubkey) external onlyRole(GOV) {
        bytes32 h = keccak256(pubkey);
        approvedPubkeys[h] = true;
        emit PubkeyApproved(h);
    }

    /// @notice Revoke a previously approved pubkey (e.g., if the validator set changes).
    function revokePubkey(bytes calldata pubkey) external onlyRole(GOV) {
        bytes32 h = keccak256(pubkey);
        approvedPubkeys[h] = false;
        emit PubkeyRevoked(h);
    }

    /// @notice Set the operator registry for bond-based access control
    /// @param registry Address of the OperatorRegistry contract, or address(0) to disable
    function setOperatorRegistry(address registry) external onlyRole(GOV) {
        operatorRegistry = IOperatorRegistry(registry);
        emit OperatorRegistrySet(registry);
    }

    // ── Pause ────────────────────────────────────────────────────────────────

    function pause(uint16 fnId) external onlyRole(GUARDIAN) {
        _pause(fnId);
    }

    function unpause(uint16 fnId) external onlyRole(GOV) {
        _unpause(fnId);
    }

    // ── Views ────────────────────────────────────────────────────────────────

    function bufferedEther() external view returns (uint256) {
        return _bufferedEther;
    }

    function beaconBalance() external view returns (uint256) {
        return _beaconBalance;
    }

    function beaconValidators() external view returns (uint256) {
        return _beaconValidators;
    }

    function depositedValidatorCount() external view returns (uint256) {
        return _depositedValidatorCount;
    }

    function uncreditedEther() external view returns (uint256) {
        return _uncreditedEther;
    }

    function totalReceived() external view returns (uint256) {
        return _totalReceived;
    }

    function totalCredited() external view returns (uint256) {
        return _totalCredited;
    }

    function writtenOffDeposits() external view returns (uint256) {
        return _writtenOff;
    }

    /// @dev Direct ETH transfers are accepted but do NOT update _bufferedEther.
    ///      They stay unabsorbed until `absorb()` and are credited only by a report.
    receive() external payable virtual {
        emit DepositReceived(msg.value, _bufferedEther);
    }

    // ── Storage gap ─────────────────────────────────────────────────────────────
    // 50 - 5 new slots (_uncreditedEther, _totalReceived, _totalCredited, _writtenOff, withdrawalQueue)
    uint256[45] private __gap;
}
