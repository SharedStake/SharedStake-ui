// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.20;

import {StToken} from "../StToken.sol";
import {FeeController} from "../FeeController.sol";
import {IReferralRegistry} from "../interfaces/IReferralRegistry.sol";

/// @title IDebtPool - Interface for DebtPool contract
interface IDebtPool {
    function receiveStETHAndUnwrap(uint256 _amount) external;
}

/// @title StakingRouterFees - protocol fee minting for StakingRouter
/// @notice Moved out of StakingRouter unchanged to keep the router well under the EIP-170 size limit.
///         Linked as an external library: StakingRouter DELEGATECALLs `distributeFees`, so it runs with
///         the router's identity (MINTER on StToken) and its events are logged at the router address.
///         Stateless: reads and writes no router storage.
library StakingRouterFees {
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

    /// @notice Mint the protocol fee on `rewards` as new stToken shares at the post-report rate.
    /// @dev Called by StakingRouter (DELEGATECALL, so `stToken` sees the router as MINTER and events
    ///      are logged at the router address). Never reverts on a fee-side failure: the pool update
    ///      has already landed and report liveness comes first.
    function distributeFees(
        StToken stToken,
        FeeController feeController,
        bytes32 moduleId,
        uint256 rewards,
        uint256 newTotalPooled
    ) external {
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
        uint256 newTotalShares = stToken.getTotalShares();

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
        _mintFeeShares(stToken, treasury, treasuryShares, operator, operatorShares, referralRegistry, referralShares);
        _distributeToDebtPool(stToken, debtPool, debtPoolShares);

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

    /// @notice Record a referred deposit with the fee controller's referral registry, if one is set.
    /// @dev Called by StakingRouter (DELEGATECALL) after a referred deposit; a registry revert reverts the deposit.
    function recordReferral(
        FeeController feeController,
        address user,
        address referral,
        uint256 amount,
        uint256 sharesAmount
    ) external {
        (, , , , , , address referralRegistry, ) = feeController.getFeeConfig();
        if (referralRegistry == address(0)) return;
        IReferralRegistry(referralRegistry).recordDeposit(referral, user, amount, sharesAmount);
    }

    function _mintFeeShares(
        StToken stToken,
        address treasury,
        uint256 treasuryShares,
        address operator,
        uint256 operatorShares,
        address referralRegistry,
        uint256 referralShares
    ) private {
        if (treasuryShares > 0) stToken.mintShares(treasury, treasuryShares);
        if (operatorShares > 0) stToken.mintShares(operator, operatorShares);
        if (referralRegistry != address(0) && referralShares > 0) {
            stToken.mintShares(referralRegistry, referralShares);
            try IReferralRegistry(referralRegistry).depositReferralFeeShares(referralShares) {
                // delivered
            } catch {
                // Undo the mint to the registry and give the same shares to treasury (conserved, not doubled).
                stToken.burnShares(referralRegistry, referralShares);
                stToken.mintShares(treasury, referralShares);
            }
        }
    }

    function _distributeToDebtPool(StToken stToken, address debtPool, uint256 debtPoolShares) private {
        if (debtPool != address(0) && debtPoolShares > 0) {
            stToken.mintShares(debtPool, debtPoolShares);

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
}
