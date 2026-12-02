// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IReportable} from "./interfaces/IReportable.sol";
import {Errors} from "../lib/Errors.sol";
import {OracleValidation} from "./lib/OracleValidation.sol";

/// @title OracleAdapter - beacon chain report ingestion with sanity gates
/// @notice Accepts signed reports from authorized submitters and forwards valid
///         ones to a target implementing IReportable.
///
/// Safety rules enforced before forwarding:
///   1. Staleness   — report must arrive within `maxStalenessSeconds` of now.
///   2. Drift       — REMOVED (R-02): `maxDriftBps` is stored but not enforced; gains are
///                    capped by StakingRouter `maxDeltaBps` (router mode). Standalone StakingCore has no gain cap.
///   Net-loss capping lives in StakingRouter (`maxLossBps` + GUARDIAN override), not here.
///
/// @dev Multiple submitters are supported so oracle infra can be redundant.
///      A quorum mechanism (requiring M-of-N) is intentionally deferred to Phase 2.
contract OracleAdapter is AccessControl {
    // ── Roles ─────────────────────────────────────────────────────────────────
    bytes32 public constant GOV = keccak256("GOV");
    bytes32 public constant SUBMITTER = keccak256("SUBMITTER");

    // ── Config ────────────────────────────────────────────────────────────────
    IReportable public immutable REPORT_TARGET;

    uint256 public constant MIN_DRIFT_BPS = 100; // 1% minimum drift cap (cannot be disabled)
    uint256 public constant MIN_SLASH_BPS = 50; // 0.5% minimum slash cap (cannot be disabled)
    // One beacon slot minimum age prevents a submitter setting reportTimestamp = block.timestamp
    // to bypass validateStaleness (which would compute reportAge = 0, passing any staleness cap).
    uint256 public constant MIN_REPORT_TIMESTAMP_AGE = 12; // 1 Ethereum beacon slot = 12 s

    uint256 public maxStalenessSeconds = 6 hours;
    uint256 public maxDriftBps = 1000; // DEPRECATED: not enforced since R-02 (see setMaxDriftBps)
    uint256 public maxSlashBps = 500; // 5% total-balance slash cap per report
    uint256 public minReportIntervalSeconds = 1 hours;

    // ── State ─────────────────────────────────────────────────────────────────
    uint256 public submitterCount;
    uint256 public lastReportTime;
    uint256 public lastReportTimestamp;
    uint256 public lastBeaconBalance;
    uint256 public lastBeaconValidators;

    // ── Events ────────────────────────────────────────────────────────────────
    event ReportSubmitted(
        address indexed submitter,
        uint256 beaconValidators,
        uint256 beaconBalance,
        uint256 timestamp
    );
    event ReportRejected(address indexed submitter, string reason);
    event MaxStalenessSet(uint256 seconds_);
    event MaxDriftSet(uint256 bps);
    event MaxSlashSet(uint256 bps);
    event MinReportIntervalSet(uint256 seconds_);

    // ── Errors ────────────────────────────────────────────────────────────────
    error BelowMinimum(uint256 value, uint256 minimum);
    error CannotRemoveLastSubmitter();
    error ReportTimestampTooFresh(uint256 reportTimestamp, uint256 blockTimestamp, uint256 minAge);

    // Re-exported from OracleValidation library so these appear in the ABI and
    // off-chain tools (ethers.js / viem) can decode oracle revert reasons.
    error StaleReport(uint256 reportAge, uint256 maxAge);
    error BalanceDriftTooHigh(uint256 actual, uint256 max);
    error SlashTooLarge(uint256 actual, uint256 max);
    error FutureReportTimestamp(uint256 reportTimestamp, uint256 currentTimestamp);
    error InvalidBeaconReportTuple(uint256 beaconValidators, uint256 beaconBalance);
    error NonMonotonicReportTimestamp(uint256 reportTimestamp, uint256 lastReportTimestamp);
    error ReportTooFrequent(uint256 earliestNextReportTime, uint256 currentTime);

    constructor(address reportTarget, address gov) {
        if (reportTarget == address(0) || gov == address(0)) revert Errors.ZeroAddress();
        REPORT_TARGET = IReportable(reportTarget);
        _grantRole(DEFAULT_ADMIN_ROLE, gov);
        _grantRole(GOV, gov);
    }

    // ── Report submission ─────────────────────────────────────────────────────

    /// @notice Submit a beacon chain report.
    ///         Reverts if any sanity check fails.
    /// @param beaconValidators  Cumulative count of validators that ever appeared on the CL.
    /// @param beaconBalance     Sum of validator balances in wei.
    /// @param cumulativeReceived All ETH that ever reached the module from outside receiveDeposit.
    /// @param reportTimestamp   Reference timestamp of the report (staleness check, finalize gate).
    function submitReport(
        uint256 beaconValidators,
        uint256 beaconBalance,
        uint256 cumulativeReceived,
        uint256 reportTimestamp
    ) external onlyRole(SUBMITTER) {
        OracleValidation.validateBeaconTuple(beaconValidators, beaconBalance);
        OracleValidation.validateTimestamp(reportTimestamp, lastReportTimestamp);
        OracleValidation.validateReportInterval(lastReportTime, minReportIntervalSeconds);
        OracleValidation.validateStaleness(reportTimestamp, maxStalenessSeconds);
        // Minimum age gate (C1 fix): reportTimestamp must be at least one beacon slot old.
        // Prevents a submitter setting reportTimestamp = block.timestamp to make stale beacon
        // data appear fresh (reportAge = 0 would bypass the staleness check above).
        if (block.timestamp - reportTimestamp < MIN_REPORT_TIMESTAMP_AGE) {
            revert ReportTimestampTooFresh(reportTimestamp, block.timestamp, MIN_REPORT_TIMESTAMP_AGE);
        }
        OracleValidation.validateDrift(
            beaconValidators,
            beaconBalance,
            lastBeaconValidators,
            lastBeaconBalance,
            maxDriftBps
        );

        // All checks pass — update state and forward to report target.
        lastBeaconBalance = beaconBalance;
        lastBeaconValidators = beaconValidators;
        lastReportTime = block.timestamp;
        lastReportTimestamp = reportTimestamp;

        REPORT_TARGET.reportBeacon(beaconValidators, beaconBalance, cumulativeReceived, reportTimestamp);

        emit ReportSubmitted(msg.sender, beaconValidators, beaconBalance, reportTimestamp);
    }

    // ── Config (GOV only) ─────────────────────────────────────────────────────

    function setMaxStaleness(uint256 seconds_) external onlyRole(GOV) {
        maxStalenessSeconds = seconds_;
        emit MaxStalenessSet(seconds_);
    }

    /// @notice DEPRECATED: no longer enforced. `OracleValidation.validateDrift` is a no-op since R-02;
    ///         per-report gains are bounded by StakingRouter `maxDeltaBps`. Kept for ABI compatibility.
    function setMaxDriftBps(uint256 bps) external onlyRole(GOV) {
        if (bps < MIN_DRIFT_BPS) revert BelowMinimum(bps, MIN_DRIFT_BPS);
        maxDriftBps = bps;
        emit MaxDriftSet(bps);
    }

    function setMaxSlashBps(uint256 bps) external onlyRole(GOV) {
        if (bps < MIN_SLASH_BPS) revert BelowMinimum(bps, MIN_SLASH_BPS);
        maxSlashBps = bps;
        emit MaxSlashSet(bps);
    }

    /// @notice Set minimum interval between accepted reports. 0 disables cadence gating.
    function setMinReportInterval(uint256 seconds_) external onlyRole(GOV) {
        minReportIntervalSeconds = seconds_;
        emit MinReportIntervalSet(seconds_);
    }

    function addSubmitter(address submitter) external onlyRole(GOV) {
        if (submitter == address(0)) revert Errors.ZeroAddress();
        grantRole(SUBMITTER, submitter); // _grantRole override maintains submitterCount
    }

    function removeSubmitter(address submitter) external onlyRole(GOV) {
        if (!hasRole(SUBMITTER, submitter)) return;
        revokeRole(SUBMITTER, submitter); // _revokeRole override enforces CannotRemoveLastSubmitter
    }

    // ── Internal role overrides ───────────────────────────────────────────────
    // Maintains submitterCount at the OZ AccessControl level so that direct
    // revokeRole calls (e.g., by DEFAULT_ADMIN_ROLE) cannot desync the counter.

    function _grantRole(bytes32 role, address account) internal override {
        if (role == SUBMITTER && !hasRole(SUBMITTER, account)) {
            ++submitterCount;
        }
        super._grantRole(role, account);
    }

    function _revokeRole(bytes32 role, address account) internal override {
        if (role == SUBMITTER && hasRole(SUBMITTER, account)) {
            if (submitterCount <= 1) revert CannotRemoveLastSubmitter();
            super._revokeRole(role, account);
            --submitterCount;
        } else {
            super._revokeRole(role, account);
        }
    }
}
