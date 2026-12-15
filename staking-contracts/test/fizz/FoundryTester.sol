// SPDX-License-Identifier: MIT
pragma solidity >=0.6.2 <0.9.0;

import {Test} from "forge-std/Test.sol";
import {console} from "forge-std/console.sol";
import {Base} from "./Base.sol";
import {FuzzTester} from "./FuzzTester.sol";
import {Handlers} from "./handlers/Handlers.sol";

/// @notice Contract to be used for quick testing with Foundry
contract FoundryTester is Test, Handlers {
    modifier asActor() override {
        vm.startPrank(actor);
        _;
        vm.stopPrank();
    }

    function setUp() public {
        setup();
    }

    // forge test --match-test test_sequence -vv
    function test_sequence() public {
        _runLifecycle(0, 100, 0.25 ether);
        console.log("submit successful calls", ghosts.successfulSubmits);
        console.log("beacon deposits", ghosts.validatorsPushed);
        console.log("reportBeacon successful calls", ghosts.successfulReports);
        console.log("fundWithdrawals successful calls", ghosts.successfulFundingCalls);
        console.log("request successful calls", ghosts.successfulRequestCalls);
        console.log("finalize successful calls", ghosts.successfulFinalizeCalls);
        console.log("claim successful calls", ghosts.successfulClaimCalls);
        console.log("ETH deposited (wei)", ghosts.totalDeposited);
        console.log("ETH funded (wei)", ghosts.totalFunded);
        console.log("ETH paid to requesters (wei)", ghosts.totalPaidToRequesters);
    }

    function testFuzz_reachability(uint256 actorSeed, uint16 gainSeed, uint96 amountSeed) public {
        _runLifecycle(actorSeed, uint256(gainSeed) % 1001, amountSeed);
    }

    function _runLifecycle(uint256 actorSeed, uint256 gainSeed, uint256 amountSeed) internal {
        stakingRouter_submit_clamped(actorSeed, 64 ether);
        _assertBacking();
        validatorModule_depositToBeaconChain_clamped(1);
        _assertBacking();
        validatorModule_reportBeacon_clamped(gainSeed);
        _assertBacking();
        wstToken_wrap_clamped(actorSeed, 1 ether);
        wstToken_unwrap_clamped(actorSeed, 0.5 ether);
        withdrawalQueueV2_requestWithdrawals_clamped(actorSeed, amountSeed, 2);
        _assertBacking();
        validatorModule_fundWithdrawals_clamped(withdrawalQueueV2.unfundedPending());
        _assertBacking();
        // Requests must strictly predate a fresh report, even within a single fuzz transaction.
        skipTime(1);
        validatorModule_reportBeacon_clamped(0);
        withdrawalQueueV2_finalize_clamped(withdrawalQueueV2.nextRequestId() - 1);
        _assertBacking();
        withdrawalQueueV2_claimWithdrawals_clamped(actorSeed % actors.length, 1, 4);
        _assertBacking();

        assertGt(ghosts.successfulSubmits, 0, "submit unreachable");
        assertGt(ghosts.validatorsPushed, 0, "beacon deposit unreachable");
        assertGt(ghosts.successfulReports, 0, "report unreachable");
        assertGt(ghosts.successfulFundingCalls, 0, "funding unreachable");
        assertGt(ghosts.successfulRequestCalls, 0, "request unreachable");
        assertGt(ghosts.successfulFinalizeCalls, 0, "finalize unreachable");
        assertGt(ghosts.successfulClaimCalls, 0, "claim unreachable");
        assertEq(ghosts.claimedRequests, ghosts.withdrawalRequests, "all requests must be paid");
        assertGt(ghosts.totalPaidToRequesters, 0, "claim must transfer real ETH");

        _assertProperties();
    }

    function _assertBacking() internal view {
        assertTrue(property_pooledMatchesBacking(), "pooled backing identity");
        assertTrue(property_noOverClaim(), "claims exceed real ETH inflows");
    }

    function _assertProperties() internal {
        _assertBacking();
        assertTrue(property_totalSupplyEqualsTotalPooled());
        assertTrue(property_queueUnclaimedMatchesPendingPlusLocked());
        assertTrue(property_queueBalanceCoversFinalizedClaims());
        assertTrue(property_moduleAccountingMatchesBufferedPlusBeacon());
        assertTrue(property_zeroBackingRequiresRecordedInsolvency());
        assertTrue(property_postInsolvencyDepositsBlocked());
        assertTrue(property_actorClaimsDoNotExceedPool());
    }

    // Exercise existing properties with a pending request, not just after a completed lifecycle.
    function test_pendingRequestAccounting() public {
        stakingRouter_submit_clamped(0, 64 ether);
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = 1 ether;
        withdrawalQueueV2_requestWithdrawals(amounts, address(0));
        assertEq(ghosts.withdrawalRequests, 1, "pending request unreachable");
        _assertProperties();
    }

    // ── Violation Repros ──────────────────────────────────────────────
    // Add test_repro_* functions here when a fuzzer produces a shrunk call
    // sequence that violates a property. Run all with:
    //   forge test --match-contract FoundryTester -vvv
}

/// @notice Stateful invariant runner over FuzzTester handlers.
contract FuzzInvariantTester is Test {
    FuzzTester internal fuzz;

    function setUp() public {
        fuzz = new FuzzTester{value: 5_000 ether}();

        bytes4[] memory selectors = new bytes4[](24);
        selectors[0] = fuzz.stakingRouter_submit_clamped.selector;
        selectors[1] = fuzz.stakingRouter_submitToModule_clamped.selector;
        selectors[2] = fuzz.stakingRouter_secondary.selector;
        selectors[3] = fuzz.stakingRouter_submit.selector;
        selectors[4] = fuzz.stakingRouter_submitToModule.selector;
        selectors[5] = fuzz.validatorModule_depositToBeaconChain_clamped.selector;
        selectors[6] = fuzz.validatorModule_reportBeacon_clamped.selector;
        selectors[7] = fuzz.validatorModule_reportBeaconLoss_clamped.selector;
        selectors[8] = fuzz.validatorModule_fundWithdrawals_clamped.selector;
        selectors[9] = fuzz.validatorModule_depositToBeaconChain.selector;
        selectors[10] = fuzz.validatorModule_reportBeacon.selector;
        selectors[11] = fuzz.withdrawalQueueV2_requestWithdrawals_clamped.selector;
        selectors[12] = fuzz.withdrawalQueueV2_finalize_clamped.selector;
        selectors[13] = fuzz.withdrawalQueueV2_claimWithdrawal_clamped.selector;
        selectors[14] = fuzz.withdrawalQueueV2_claimWithdrawals_clamped.selector;
        selectors[15] = fuzz.withdrawalQueueV2_requestWithdrawals.selector;
        selectors[16] = fuzz.withdrawalQueueV2_finalize.selector;
        selectors[17] = fuzz.withdrawalQueueV2_claimWithdrawal.selector;
        selectors[18] = fuzz.withdrawalQueueV2_claimWithdrawals.selector;
        selectors[19] = fuzz.wstToken_wrap_clamped.selector;
        selectors[20] = fuzz.wstToken_unwrap_clamped.selector;
        selectors[21] = fuzz.wstToken_wrap.selector;
        selectors[22] = fuzz.wstToken_unwrap.selector;
        selectors[23] = fuzz.setCurrentActor.selector;

        targetSelector(FuzzSelector({addr: address(fuzz), selectors: selectors}));
        targetContract(address(fuzz));
    }

    function invariant_properties() public {
        assertTrue(fuzz.property_pooledMatchesBacking(), "pooled backing identity");
        assertTrue(fuzz.property_noOverClaim(), "claims exceed real ETH inflows");
        assertTrue(fuzz.property_totalSupplyEqualsTotalPooled(), "total supply equals total pooled");
        assertTrue(fuzz.property_queueUnclaimedMatchesPendingPlusLocked(), "queue unclaimed matches pending plus locked");
        assertTrue(fuzz.property_queueBalanceCoversFinalizedClaims(), "queue balance covers locked");
        assertTrue(fuzz.property_moduleAccountingMatchesBufferedPlusBeacon(), "module accounting matches buffered plus beacon");
        assertTrue(fuzz.property_zeroBackingRequiresRecordedInsolvency(), "zero backing requires recorded insolvency");
        assertTrue(fuzz.property_postInsolvencyDepositsBlocked(), "post-insolvency deposits blocked");
        assertTrue(fuzz.property_actorClaimsDoNotExceedPool(), "actor claims exceed pool");
    }

    function afterInvariant() public view {
        Base.Ghosts memory g = fuzz.reachabilityCounters();
        console.log("invariant submit successful calls", g.successfulSubmits);
        console.log("invariant beacon deposits", g.validatorsPushed);
        console.log("invariant reportBeacon successful calls", g.successfulReports);
        console.log("invariant fundWithdrawals successful calls", g.successfulFundingCalls);
        console.log("invariant request successful calls", g.successfulRequestCalls);
        console.log("invariant finalize successful calls", g.successfulFinalizeCalls);
        console.log("invariant claim successful calls", g.successfulClaimCalls);
    }
}
