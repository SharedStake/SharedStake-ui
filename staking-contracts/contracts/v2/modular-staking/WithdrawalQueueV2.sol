// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/security/ReentrancyGuard.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {StToken} from "./StToken.sol";
import {Errors} from "../lib/Errors.sol";

interface IAccountingSyncer {
    function syncAccounting() external;
}

interface IReportTimeSource {
    function minValidatorReportRefTime() external view returns (uint256);
}

/// @title WithdrawalQueueV2 - SharedStake V2 withdrawal queue (escrow model)
/// @notice Lifecycle:
///   1. requestWithdrawals  - user's shares move into escrow at the queue; the pool is unchanged
///   2. finalize            - FINALIZER or GUARDIAN settles requests in order, paying
///                            min(ethCap, current value of the escrowed shares) from funded ETH
///   3. claimWithdrawal     - request owner withdraws the paid amount
///
/// Funding: allowlisted modules push buffered ETH in through receiveFunding(); it stays part of
/// totalPooledEther until a request is finalized. Router source for the finalize gate is
/// `router` (setRouter) and, if unset, `accountingSyncer`.
// slither-disable-next-line missing-inheritance
contract WithdrawalQueueV2 is AccessControl, ReentrancyGuard {
    using Address for address payable;

    // ── Roles ─────────────────────────────────────────────────────────────────
    bytes32 public constant GOV = keccak256("GOV");
    bytes32 public constant ORACLE = keccak256("ORACLE");
    bytes32 public constant GUARDIAN = keccak256("GUARDIAN");
    bytes32 public constant FINALIZER = keccak256("FINALIZER");

    uint256 public constant PAUSE_REQUESTS = 1;

    // ── Types ─────────────────────────────────────────────────────────────────
    enum WithdrawalMode {
        TURBO,
        BUNKER
    }

    struct WithdrawalRequest {
        address owner;
        uint256 stShares; // shares escrowed at request time
        uint256 ethAmount; // ETH paid, set during finalize
        uint256 requestedAt; // request creation timestamp
        bool finalized;
        bool claimed;
        uint256 ethCap; // value of the shares at request time (upper bound of the payout)
    }

    // ── State ─────────────────────────────────────────────────────────────────
    StToken public immutable ST_TOKEN;

    uint256 public nextRequestId = 1;
    uint256 public lastFinalizedRequestId; // inclusive upper bound of finalized range

    mapping(uint256 => WithdrawalRequest) public requests;

    // ETH locked for finalized-but-unclaimed requests.
    uint256 public lockedEther;

    // Sum of ethCap and shares over requested-but-not-finalized requests.
    uint256 public pendingCap;
    uint256 public pendingShares;

    // ETH received from modules and not yet assigned to a finalized request.
    uint256 public fundedEther;

    // Source of the minimum validator report reference time (finalize gate).
    address public router;
    mapping(address => bool) public isFunder;
    uint256 public pauseFlags;

    // Queue finalization mode is oracle-controlled.
    WithdrawalMode public withdrawalMode;
    uint256 public lastOracleReportTimestamp;

    // Optional hook used by router deployments to refresh module accounting before
    // request-time share math. Zero address preserves standalone deployments.
    address public accountingSyncer;

    // Bunker mode finalize guardrails.
    uint256 public bunkerMaxRequestsPerFinalize = 16;
    uint256 public bunkerMinRequestAge = 1 days;

    // ── Limits ────────────────────────────────────────────────────────────────
    uint256 public constant MIN_WITHDRAWAL = 0.01 ether;
    uint256 public constant MAX_WITHDRAWAL = 1000 ether;

    // ── Events ────────────────────────────────────────────────────────────────
    event WithdrawalRequested(
        address indexed owner,
        uint256 indexed requestId,
        uint256 stShares,
        uint256 stTokenAmount
    );
    event BatchFinalized(uint256 indexed fromRequestId, uint256 indexed toRequestId, uint256 ethProvided);
    event WithdrawalClaimed(
        address indexed owner,
        address indexed recipient,
        uint256 indexed requestId,
        uint256 ethAmount
    );
    event WithdrawalModeUpdated(WithdrawalMode mode, uint256 reportTimestamp);
    event BunkerParamsUpdated(uint256 bunkerMaxRequestsPerFinalize, uint256 bunkerMinRequestAge);
    event AccountingSyncerSet(address indexed syncer);
    event RouterSet(address indexed router);
    event FunderSet(address indexed funder, bool allowed);
    event Funded(address indexed funder, uint256 amount, uint256 fundedEther);
    event PauseFlagsSet(uint256 flags);

    // ── Errors ────────────────────────────────────────────────────────────────
    error RequestNotFinalized(uint256 requestId);
    error RequestAlreadyClaimed(uint256 requestId);
    error NotRequestOwner(uint256 requestId, address caller);
    error AmountOutOfBounds(uint256 amount);
    error InsufficientFunding(uint256 required, uint256 funded);
    error NotFunder(address caller);
    error NotFinalizer(address caller);
    error ReportGateNotMet(uint256 requestId, uint256 requestedAt, uint256 minReportRefTime);
    error Paused();
    error InvalidRequestRange(uint256 from, uint256 to);
    error BunkerBatchTooLarge(uint256 requested, uint256 maxAllowed);
    error RequestTooYoung(uint256 requestId, uint256 requestTimestamp, uint256 minFinalizableTimestamp);
    error InvalidBunkerParam();
    error InvalidReportTimestamp(uint256 reportTimestamp, uint256 currentTimestamp);
    error StaleReportTimestamp(uint256 reportTimestamp, uint256 lastReportTimestamp);

    constructor(address stToken, address gov) {
        if (stToken == address(0) || gov == address(0)) revert Errors.ZeroAddress();
        ST_TOKEN = StToken(stToken);
        _grantRole(DEFAULT_ADMIN_ROLE, gov);
        _grantRole(GOV, gov);
        _grantRole(ORACLE, gov);
        _grantRole(GUARDIAN, gov);
        _grantRole(FINALIZER, gov);
    }

    // ── Request ───────────────────────────────────────────────────────────────

    /// @notice Burn stTokens and enqueue withdrawal requests.
    /// @param amounts  Array of stToken amounts to withdraw (each entry = one request).
    /// @param owner    Address that will own the requests and can claim ETH. Must be msg.sender.
    /// @return requestIds Assigned request IDs.
    function requestWithdrawals(
        uint256[] calldata amounts,
        address owner
    ) external nonReentrant returns (uint256[] memory requestIds) {
        if (pauseFlags & PAUSE_REQUESTS != 0) revert Paused();
        if (amounts.length == 0) revert Errors.InvalidAmount();
        if (owner == address(0)) revert Errors.ZeroAddress();
        if (owner != msg.sender) revert Errors.PermissionDenied();
        // slither-disable-start reentrancy-benign
        // Sync happens before request state is written and the nonReentrant guard
        // prevents callback entry into queue mutators.
        _syncAccounting();

        requestIds = new uint256[](amounts.length);
        for (uint256 i; i < amounts.length; ++i) {
            requestIds[i] = _enqueueRequest(amounts[i], owner);
        }
        // slither-disable-end reentrancy-benign
    }

    function _enqueueRequest(uint256 stTokenAmount, address owner) internal returns (uint256 requestId) {
        if (stTokenAmount < MIN_WITHDRAWAL || stTokenAmount > MAX_WITHDRAWAL) {
            revert AmountOutOfBounds(stTokenAmount);
        }

        uint256 shares = ST_TOKEN.getSharesByPooledEth(stTokenAmount);
        if (shares == 0) revert Errors.InvalidAmount();

        // Escrow: shares move to the queue, the pool is unchanged. The cap is the value now.
        uint256 ethValue = ST_TOKEN.getPooledEthByShares(shares);
        ST_TOKEN.burnShares(msg.sender, shares);
        ST_TOKEN.mintShares(address(this), shares);

        requestId = nextRequestId++;
        requests[requestId] = WithdrawalRequest({
            owner: owner,
            stShares: shares,
            ethAmount: 0,
            requestedAt: block.timestamp,
            finalized: false,
            claimed: false,
            ethCap: ethValue
        });

        pendingCap += ethValue;
        pendingShares += shares;
        emit WithdrawalRequested(owner, requestId, shares, stTokenAmount);
    }

    // ── Finalize ──────────────────────────────────────────────────────────────

    /// @notice Finalize pending requests up to and including `lastRequestId`.
    /// @dev Each request pays min(ethCap, value of its escrowed shares) out of fundedEther and the
    ///      escrowed shares are burned. Requests must predate the oldest validator report reference time.
    // Complexity is accepted here: per-request payout checks are kept in one loop.
    // solhint-disable-next-line code-complexity
    function finalize(uint256 lastRequestId) external nonReentrant {
        if (!hasRole(FINALIZER, msg.sender) && !hasRole(GUARDIAN, msg.sender)) {
            revert NotFinalizer(msg.sender);
        }
        _syncAccounting();

        uint256 fromId = lastFinalizedRequestId + 1;
        if (lastRequestId < fromId || lastRequestId >= nextRequestId) {
            revert InvalidRequestRange(fromId, lastRequestId);
        }
        uint256 requestsCount = lastRequestId - fromId + 1;
        bool bunkerModeActive = withdrawalMode == WithdrawalMode.BUNKER;
        if (bunkerModeActive && requestsCount > bunkerMaxRequestsPerFinalize) {
            revert BunkerBatchTooLarge(requestsCount, bunkerMaxRequestsPerFinalize);
        }

        address gate = router != address(0) ? router : accountingSyncer;
        uint256 minRef = gate == address(0) ? type(uint256).max : IReportTimeSource(gate).minValidatorReportRefTime();

        uint256 totalPaid;
        for (uint256 id = fromId; id <= lastRequestId; ++id) {
            WithdrawalRequest storage req = requests[id];
            if (gate != address(0) && req.requestedAt >= minRef) {
                revert ReportGateNotMet(id, req.requestedAt, minRef);
            }
            if (bunkerModeActive) {
                uint256 minFinalizableTimestamp = req.requestedAt + bunkerMinRequestAge;
                if (lastOracleReportTimestamp < minFinalizableTimestamp) {
                    revert RequestTooYoung(id, req.requestedAt, minFinalizableTimestamp);
                }
            }
            uint256 shares = req.stShares;
            uint256 paid = ST_TOKEN.getPooledEthByShares(shares);
            if (paid > req.ethCap) paid = req.ethCap;
            if (paid > fundedEther - totalPaid) revert InsufficientFunding(totalPaid + paid, fundedEther);

            ST_TOKEN.burnShares(address(this), shares);
            ST_TOKEN.setTotalPooledEther(ST_TOKEN.totalPooledEther() - paid);

            req.finalized = true;
            req.ethAmount = paid;
            totalPaid += paid;
            pendingCap -= req.ethCap;
            pendingShares -= shares;
        }

        fundedEther -= totalPaid;
        lockedEther += totalPaid;
        lastFinalizedRequestId = lastRequestId;

        emit BatchFinalized(fromId, lastRequestId, totalPaid);
    }

    /// @notice Receive ETH from an allowlisted module. Counted in fundedEther.
    function receiveFunding() external payable {
        if (!isFunder[msg.sender]) revert NotFunder(msg.sender);
        fundedEther += msg.value;
        emit Funded(msg.sender, msg.value, fundedEther);
    }

    // ── Oracle mode update ────────────────────────────────────────────────────

    /// @notice Update queue mode from oracle report context.
    /// @param isBunkerMode Whether bunker mode should be active.
    /// @param reportTimestamp Oracle report timestamp used for age-based finalization checks.
    function updateModeFromOracle(bool isBunkerMode, uint256 reportTimestamp) external onlyRole(ORACLE) {
        if (reportTimestamp > block.timestamp) {
            revert InvalidReportTimestamp(reportTimestamp, block.timestamp);
        }
        if (reportTimestamp <= lastOracleReportTimestamp) {
            revert StaleReportTimestamp(reportTimestamp, lastOracleReportTimestamp);
        }
        withdrawalMode = isBunkerMode ? WithdrawalMode.BUNKER : WithdrawalMode.TURBO;
        lastOracleReportTimestamp = reportTimestamp;
        emit WithdrawalModeUpdated(withdrawalMode, reportTimestamp);
    }

    // ── Gov setters ───────────────────────────────────────────────────────────

    function setBunkerMaxRequestsPerFinalize(uint256 maxRequests) external onlyRole(GOV) {
        if (maxRequests == 0) revert InvalidBunkerParam();
        bunkerMaxRequestsPerFinalize = maxRequests;
        emit BunkerParamsUpdated(bunkerMaxRequestsPerFinalize, bunkerMinRequestAge);
    }

    function setBunkerMinRequestAge(uint256 minAge) external onlyRole(GOV) {
        if (minAge == 0) revert Errors.InvalidAmount();
        bunkerMinRequestAge = minAge;
        emit BunkerParamsUpdated(bunkerMaxRequestsPerFinalize, bunkerMinRequestAge);
    }

    /// @notice Set a contract that refreshes accounting before withdrawal requests.
    /// @dev Router deployments should set this to StakingRouter. Standalone deployments
    ///      can leave it unset.
    function setAccountingSyncer(address syncer) external onlyRole(GOV) {
        if (syncer != address(0) && syncer.code.length == 0) revert Errors.NotAContract();
        accountingSyncer = syncer;
        emit AccountingSyncerSet(syncer);
    }

    function setRouter(address router_) external onlyRole(GOV) {
        if (router_ != address(0) && router_.code.length == 0) revert Errors.NotAContract();
        router = router_;
        emit RouterSet(router_);
    }

    function setFunder(address funder, bool allowed) external onlyRole(GOV) {
        if (funder == address(0)) revert Errors.ZeroAddress();
        isFunder[funder] = allowed;
        emit FunderSet(funder, allowed);
    }

    /// @notice GUARDIAN or GOV may set pause flags; only GOV may clear them.
    function setPauseFlags(uint256 flags) external {
        bool isGov = hasRole(GOV, msg.sender);
        if (!isGov && !hasRole(GUARDIAN, msg.sender)) revert Errors.Unauthorized();
        if (pauseFlags & ~flags != 0 && !isGov) revert Errors.Unauthorized();
        pauseFlags = flags;
        emit PauseFlagsSet(flags);
    }

    /// @notice Recover ETH that is neither locked for claims nor funded for requests
    ///         (for example plain transfers to receive()).
    function recoverEth(address payable to, uint256 amount) external onlyRole(GOV) {
        uint256 available = address(this).balance - lockedEther - fundedEther;
        if (amount > available) revert Errors.InsufficientBalance();
        to.sendValue(amount);
    }

    // ── Claim ─────────────────────────────────────────────────────────────────

    /// @notice Claim ETH for a finalized withdrawal request.
    /// @param requestId  The request to claim.
    /// @param recipient  Address to send ETH to.
    function claimWithdrawal(uint256 requestId, address payable recipient) external nonReentrant {
        WithdrawalRequest storage req = requests[requestId];

        if (!req.finalized) revert RequestNotFinalized(requestId);
        if (req.claimed) revert RequestAlreadyClaimed(requestId);
        if (req.owner != msg.sender) revert NotRequestOwner(requestId, msg.sender);
        if (recipient == address(0)) revert Errors.ZeroAddress();

        req.claimed = true;
        uint256 ethAmount = req.ethAmount;
        lockedEther -= ethAmount;

        recipient.sendValue(ethAmount);
        emit WithdrawalClaimed(msg.sender, recipient, requestId, ethAmount);
    }

    /// @notice Batch claim multiple finalized requests in one transaction.
    function claimWithdrawals(uint256[] calldata requestIds, address payable recipient) external nonReentrant {
        if (requestIds.length == 0) revert Errors.InvalidAmount();
        if (recipient == address(0)) revert Errors.ZeroAddress();
        uint256 totalEth = 0;
        for (uint256 i; i < requestIds.length; ++i) {
            uint256 id = requestIds[i];
            WithdrawalRequest storage req = requests[id];

            if (!req.finalized) revert RequestNotFinalized(id);
            if (req.claimed) revert RequestAlreadyClaimed(id);
            if (req.owner != msg.sender) revert NotRequestOwner(id, msg.sender);

            req.claimed = true;
            totalEth += req.ethAmount;
            emit WithdrawalClaimed(msg.sender, recipient, id, req.ethAmount);
        }
        lockedEther -= totalEth;
        recipient.sendValue(totalEth);
    }

    function _syncAccounting() private {
        address syncer = router != address(0) ? router : accountingSyncer;
        if (syncer != address(0)) {
            IAccountingSyncer(syncer).syncAccounting();
        }
    }

    // ── Views ─────────────────────────────────────────────────────────────────

    function getRequest(uint256 requestId) external view returns (WithdrawalRequest memory) {
        return requests[requestId];
    }

    function getRequestStatus(
        uint256 requestId
    ) external view returns (bool finalized, bool claimed, uint256 ethAmount) {
        WithdrawalRequest storage req = requests[requestId];
        return (req.finalized, req.claimed, req.ethAmount);
    }

    /// @notice ETH held by the queue and not assigned to claims or funding.
    function availableEther() external view returns (uint256) {
        return address(this).balance - lockedEther - fundedEther;
    }

    /// @notice ETH still to be funded for requested-but-not-finalized requests.
    function unfundedPending() public view returns (uint256) {
        return pendingCap > fundedEther ? pendingCap - fundedEther : 0;
    }

    /// @notice Alias kept for integrations: sum of caps of unfinalized requests.
    function pendingEther() external view returns (uint256) {
        return pendingCap;
    }

    /// @notice ETH owed to requestors at most: unfinalized caps + finalized-but-unclaimed payouts.
    function totalUnclaimedEther() external view returns (uint256) {
        return pendingCap + lockedEther;
    }

    /// @notice Plain ETH is accepted but not counted as funding; only recoverEth can move it.
    receive() external payable {}
}
