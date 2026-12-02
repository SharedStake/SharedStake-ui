// SPDX-License-Identifier: MIT
pragma solidity >=0.6.2 <0.9.0;

import {Properties} from "../Properties.sol";
import {vm} from "../utils/Hevm.sol";

abstract contract ValidatorModuleHandler is Properties {
    function validatorModule_depositToBeaconChain_clamped(uint256 validatorsSeed) public {
        uint256 maxByBuffer = _depositableBuffer() / 32 ether;
        if (maxByBuffer == 0) return;
        uint256 validators = clampBetween(validatorsSeed, 1, maxByBuffer > 4 ? 4 : maxByBuffer);

        for (uint256 i; i < validators; i++) {
            uint256 seed = ghosts.validatorsPushed + 1;
            bytes memory pubkey = makeBytes(seed, 48);
            bytes memory creds = withdrawalCredentialsBytes();
            bytes memory signature = makeBytes(seed + 10_000, 96);
            bytes32 root = keccak256(abi.encode(seed, "deposit-root"));

            vm.prank(gov);
            validatorModule.approvePubkey(pubkey);
            vm.prank(nodeOperator);
            validatorModule.depositToBeaconChain(pubkey, creds, signature, root);
            ghosts.validatorsPushed += 1;
        }
    }

    function validatorModule_reportBeacon_clamped(uint256 gainBpsSeed) public {
        uint256 validators = validatorModule.depositedValidatorCount();
        uint256 currentBalance = stakingRouter.moduleBeaconBalance(SOLO);
        uint256 gainBps = clampBetween(gainBpsSeed, 0, 1000);
        uint256 newBalance = currentBalance + ((currentBalance * gainBps) / 10000);
        uint256 maxPlausible = validators * 48 ether;
        if (newBalance > maxPlausible) newBalance = maxPlausible;
        _reportBeacon(validators, newBalance);
    }

    function validatorModule_reportBeaconLoss_clamped(uint256 lossBpsSeed, uint256 exitSeed) public {
        uint256 validators = validatorModule.depositedValidatorCount();
        uint256 currentBalance = stakingRouter.moduleBeaconBalance(SOLO);
        if (currentBalance == 0) return;

        uint256 exitedValidators = clampBetween(exitSeed, 0, validators);
        uint256 lossBps = clampBetween(lossBpsSeed, 1, 10000);
        uint256 balanceAfterLoss = currentBalance - ((currentBalance * lossBps) / 10000);
        uint256 maxPlausible = (validators - exitedValidators) * 48 ether;
        uint256 newBalance = balanceAfterLoss > maxPlausible ? maxPlausible : balanceAfterLoss;
        // Appeared validators are cumulative: exits reduce balance, never this count.
        _reportBeacon(validators, newBalance);
    }

    function validatorModule_fundWithdrawals_clamped(uint256 amountSeed) public {
        uint256 available = validatorModule.bufferedEther();
        uint256 pending = withdrawalQueueV2.unfundedPending();
        if (available > pending) available = pending;
        if (available == 0) return;
        uint256 amount = validatorModule.fundWithdrawals(clampBetween(amountSeed, 1, available));
        if (amount != 0) {
            ghosts.successfulFundingCalls += 1;
            ghosts.totalFunded += amount;
        }
    }

    function validatorModule_depositToBeaconChain(
        bytes memory pubkey,
        bytes memory withdrawalCredentials,
        bytes memory signature,
        bytes32 depositDataRoot
    ) public {
        if (_depositableBuffer() < 32 ether) return;
        if (pubkey.length != 48) pubkey = makeBytes(ghosts.validatorsPushed + 1, 48);
        withdrawalCredentials = withdrawalCredentialsBytes();
        if (signature.length != 96) signature = makeBytes(ghosts.validatorsPushed + 10_001, 96);

        vm.prank(gov);
        validatorModule.approvePubkey(pubkey);
        vm.prank(nodeOperator);
        validatorModule.depositToBeaconChain(pubkey, withdrawalCredentials, signature, depositDataRoot);
        ghosts.validatorsPushed += 1;
    }

    function validatorModule_reportBeacon(uint256 validators, uint256 balance) public {
        uint256 deposited = validatorModule.depositedValidatorCount();
        validators = clampBetween(validators, validatorModule.beaconValidators(), deposited);
        uint256 transientBalance = (deposited - validators) * 32 ether;
        uint256 currentBalance = stakingRouter.moduleBeaconBalance(SOLO);
        uint256 maxTarget = currentBalance + ((currentBalance * 1000) / 10000);
        uint256 maxBalance = maxTarget > transientBalance ? maxTarget - transientBalance : 0;
        uint256 maxPlausible = validators * 48 ether;
        if (maxBalance > maxPlausible) maxBalance = maxPlausible;
        balance = clampBetween(balance, 0, maxBalance);
        _reportBeacon(validators, balance);
    }

    function _reportBeacon(uint256 appeared, uint256 clBalance) internal {
        uint256 target = clBalance + (validatorModule.depositedValidatorCount() - appeared) * 32 ether;
        bool insolvent = _wouldMakePoolInsolvent(target);
        uint256 prior = stakingRouter.moduleBeaconBalance(SOLO);
        uint256 previousRef = stakingRouter.moduleReportRefTime(SOLO);
        uint256 refTimestamp = block.timestamp;
        if (refTimestamp <= previousRef) {
            uint256 nextRef = previousRef + 1;
            skipTime(nextRef - refTimestamp);
            refTimestamp = nextRef;
        }

        vm.startPrank(gov);
        stakingRouter.setMaxDeltaBps(1000);
        if (target < prior && prior - target > (prior * stakingRouter.maxLossBps()) / 10000) {
            // Exercise accepted slash/exit reports through the production guardian escape hatch.
            stakingRouter.setLossOverride(SOLO, prior - target, refTimestamp + 1 days);
        }
        vm.stopPrank();
        uint256 cumulativeReceived = validatorModule.totalReceived();
        vm.prank(oracle);
        validatorModule.reportBeacon(appeared, clBalance, cumulativeReceived, refTimestamp);
        if (insolvent) ghosts.insolvencyObserved = true;
        ghosts.successfulReports += 1;
    }

    function _depositableBuffer() internal view returns (uint256) {
        uint256 buffer = validatorModule.bufferedEther();
        uint256 reserve = withdrawalQueueV2.unfundedPending();
        return buffer > reserve ? buffer - reserve : 0;
    }

    function _wouldMakePoolInsolvent(uint256 newBeaconBalance) internal view returns (bool) {
        uint256 prior = stakingRouter.moduleBeaconBalance(SOLO);
        if (newBeaconBalance >= prior) return false;
        return stToken.totalPooledEther() <= prior - newBeaconBalance;
    }
}
