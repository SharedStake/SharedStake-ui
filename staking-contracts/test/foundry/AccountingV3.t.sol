// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.20;

import {Test, console2} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {StToken} from "contracts/v2/modular-staking/StToken.sol";
import {StakingRouter} from "contracts/v2/modular-staking/StakingRouter.sol";
import {ValidatorModule} from "contracts/v2/modular-staking/modules/ValidatorModule.sol";
import {WithdrawalQueueV2} from "contracts/v2/modular-staking/WithdrawalQueueV2.sol";
import {FeeController} from "contracts/v2/modular-staking/FeeController.sol";
import {MockBeaconDeposit} from "contracts/v2/test/MockBeaconDeposit.sol";

/// ACCEPTANCE TESTS for spec-accounting-v2 (frozen before the fix; do not edit to make them pass).
///
/// Model of the beacon chain (ghost state, independent of the protocol):
///  - A beacon deposit makes a PENDING validator (32 ETH in flight, not on the CL yet).
///  - `activate` makes the oldest pending validator ACTIVE after an activation delay (1h): CL = 32 ETH.
///  - `reward` raises, `slash` lowers a validator's CL balance. `skim` pays CL excess above 32 to the module
///    address. `exit` pays the whole CL balance to the module address (exit ETH goes to the module, by
///    the derived 0x01 credentials) and sets CL to 0 (the validator still counts as "appeared").
///  - `loseDeposit` models a deposit that never appears (foreign credentials); GOV writes it off.
///  - `donate` sends ETH to the module address from outside.
/// The truthful oracle report is (appeared = ever-appeared count, clBalance = true CL sum,
/// cumulativeReceived = ALL ETH ever sent to the module address from outside receiveDeposit, donations
/// included, ref = block.timestamp). Assumption: ref <= block.timestamp is accepted.
///
/// Checked after every call: I1, I3, no over-claim, share-rate (I4) per handler call.
/// Checked only right after a successful forced truthful report: I2.
contract AccountingHandler is Test {
  StToken public st;
  StakingRouter public router;
  ValidatorModule public mod;
  WithdrawalQueueV2 public queue;
  bytes32 public immutable SOLO;
  address public gov;
  address public oracle;
  address public nodeOp;
  address[] public actors;
  bytes32 public immutable WC;

  // validator ghosts: status 0 pending, 1 active, 2 exited, 3 lost (never appears)
  uint256[] public vCl;
  uint8[] public vStatus;
  uint256[] public vDepositTime;
  uint256 public pkNonce;
  uint256 public ghostAppeared; // cumulative ever-appeared
  uint256 public ghostWrittenOff;
  uint256 public ghostReceived; // ETH ever sent to the module address from outside receiveDeposit

  // economic ghosts
  uint256 public ghostDeposited; // user ETH into the router
  uint256 public ghostGains; // CL rewards accrued + donations
  uint256 public ghostLosses; // slashes + lost deposits (ETH really gone)
  uint256 public ghostSlashSinceReport;
  uint256 public ghostFinalizeSlack; // slashes not yet reported when a finalize landed (oracle lag, accepted)
  uint256 public ghostClaimedEth;

  // I2 gate: set only by a successful forced report, cleared by every other handler
  bool public i2Armed;
  uint256 public rateViolations;
  uint256 public doubleClaims;
  uint256 public overClaims;

  // effectiveness counters
  uint256 public nDeposit; uint256 public nBeacon; uint256 public nActivate; uint256 public nExit;
  uint256 public nSkim; uint256 public nReportOk; uint256 public nReportSkipped; uint256 public nReportRejected;
  uint256 public nRequest; uint256 public nFund; uint256 public nFinalize; uint256 public nClaim;
  uint256 public nWriteOff; uint256 public nAbsorb;

  uint256[] public requestIds;
  mapping(uint256 => address) public requestOwner;

  constructor(StToken st_, StakingRouter r, ValidatorModule m, WithdrawalQueueV2 q, bytes32 solo, address gov_, address oracle_, address nodeOp_) {
    st = st_; router = r; mod = m; queue = q; SOLO = solo; gov = gov_; oracle = oracle_; nodeOp = nodeOp_;
    WC = bytes32(abi.encodePacked(bytes1(0x01), bytes11(0), address(m)));
    for (uint160 i = 0; i < 4; i++) actors.push(address(0x10000 + i));
  }

  function actorList() external view returns (address[] memory) { return actors; }
  function validatorCount() external view returns (uint256) { return vCl.length; }

  // ── helpers ─────────────────────────────────────────────────────────────
  function trueCl() public view returns (uint256 s) {
    for (uint256 i; i < vCl.length; i++) if (vStatus[i] == 1) s += vCl[i];
  }
  function pendingCount() public view returns (uint256 n) {
    for (uint256 i; i < vStatus.length; i++) if (vStatus[i] == 0) n++;
  }
  function _toModule(uint256 x) internal {
    vm.deal(address(mod), address(mod).balance + x);
    ghostReceived += x;
  }
  /// Rate check around a non-report call: rate must not fall; it may not rise either unless allowed
  /// (capped finalize). Tolerance covers floor rounding (< one share of value).
  modifier rateGuard(bool allowUp) {
    i2Armed = false;
    uint256 s0 = st.getTotalShares();
    uint256 p0 = st.totalPooledEther();
    _;
    uint256 s1 = st.getTotalShares();
    uint256 p1 = st.totalPooledEther();
    if (s0 > 0 && s1 > 0) {
      uint256 lhs = p1 * s0;
      uint256 rhs = p0 * s1;
      if (lhs < rhs) rateViolations++;
      else if (!allowUp && lhs - rhs > p0 + s0) rateViolations++;
    }
  }

  // ── user flow ───────────────────────────────────────────────────────────
  function deposit(uint256 seed, uint256 amount) external rateGuard(false) {
    address a = actors[seed % actors.length];
    amount = bound(amount, 1 ether, 100 ether);
    vm.deal(a, amount);
    vm.prank(a);
    router.submit{value: amount}(address(0));
    ghostDeposited += amount;
    nDeposit++;
  }

  function requestWithdrawal(uint256 seed, uint256 amount) external rateGuard(false) {
    address a = actors[seed % actors.length];
    uint256 bal = st.balanceOf(a);
    if (bal < 0.01 ether) return;
    amount = bound(amount, 0.01 ether, bal > 100 ether ? 100 ether : bal);
    uint256[] memory amts = new uint256[](1);
    amts[0] = amount;
    vm.prank(a);
    uint256[] memory ids = queue.requestWithdrawals(amts, a);
    requestIds.push(ids[0]);
    requestOwner[ids[0]] = a;
    nRequest++;
  }

  function claim(uint256 id) external rateGuard(false) {
    uint256 last = queue.lastFinalizedRequestId();
    if (last == 0) return;
    id = bound(id, 1, last);
    address owner = requestOwner[id];
    if (owner == address(0)) return;
    (, bool claimed, uint256 amt) = queue.getRequestStatus(id);
    uint256 before = owner.balance;
    vm.prank(owner);
    if (claimed) {
      try queue.claimWithdrawal(id, payable(owner)) { doubleClaims++; } catch {}
      return;
    }
    queue.claimWithdrawal(id, payable(owner));
    uint256 got = owner.balance - before;
    ghostClaimedEth += got;
    if (got != amt) overClaims++;
    nClaim++;
  }

  // ── module / queue plumbing (permissionless or keeper) ──────────────────
  function absorb() external rateGuard(false) {
    mod.absorb();
    nAbsorb++;
  }

  function fundWithdrawals(uint256 maxAmount) external rateGuard(false) {
    maxAmount = bound(maxAmount, 0, 200 ether);
    uint256 got = mod.fundWithdrawals(maxAmount);
    if (got > 0) nFund++;
  }

  /// Keeper finalize (non-payable). Reverts (gate, funding) are legitimate and swallowed.
  function finalize(uint256 count) external rateGuard(true) {
    uint256 from = queue.lastFinalizedRequestId() + 1;
    uint256 next = queue.nextRequestId();
    if (from >= next) return;
    uint256 last = from + bound(count, 1, 4) - 1;
    if (last >= next) last = next - 1;
    vm.prank(gov);
    try queue.finalize(last) {
      nFinalize += last - from + 1;
      ghostFinalizeSlack += ghostSlashSinceReport;
    } catch {}
  }

  // ── validator flow ──────────────────────────────────────────────────────
  function beaconDeposit() external rateGuard(false) {
    if (mod.bufferedEther() < 32 ether) return;
    bytes memory pk = abi.encodePacked(keccak256(abi.encode("pk", pkNonce++)), bytes16(0));
    vm.prank(gov);
    mod.approvePubkey(pk);
    vm.prank(nodeOp);
    try mod.depositToBeaconChain(pk, abi.encodePacked(WC), new bytes(96), bytes32(0)) {
      vCl.push(0); vStatus.push(0); vDepositTime.push(block.timestamp);
      nBeacon++;
    } catch {}
  }

  /// Activation delay: the oldest pending validator appears on the CL 1h after its deposit.
  function activate() external rateGuard(false) {
    vm.warp(block.timestamp + 30 minutes);
    for (uint256 i; i < vStatus.length; i++) {
      if (vStatus[i] == 0) {
        if (block.timestamp >= vDepositTime[i] + 1 hours) {
          vStatus[i] = 1; vCl[i] = 32 ether; ghostAppeared++; nActivate++;
        }
        return;
      }
    }
  }

  function _active(uint256 seed) internal view returns (bool ok, uint256 idx) {
    uint256 n = vStatus.length;
    for (uint256 k; k < n; k++) {
      uint256 i = (seed + k) % n;
      if (vStatus[i] == 1) return (true, i);
    }
  }

  function reward(uint256 seed, uint256 amt) external rateGuard(false) {
    (bool ok, uint256 i) = _active(seed);
    if (!ok) return;
    amt = bound(amt, 0, 0.05 ether);
    vCl[i] += amt; ghostGains += amt;
  }

  function slash(uint256 seed, uint256 amt) external rateGuard(false) {
    (bool ok, uint256 i) = _active(seed);
    if (!ok || vCl[i] < 2 ether) return;
    amt = bound(amt, 1, 1 ether);
    vCl[i] -= amt; ghostLosses += amt; ghostSlashSinceReport += amt;
  }

  /// Partial withdrawal: CL excess above 32 ETH goes to the module address.
  function skim(uint256 seed) external rateGuard(false) {
    (bool ok, uint256 i) = _active(seed);
    if (!ok || vCl[i] <= 32 ether) return;
    uint256 x = vCl[i] - 32 ether;
    vCl[i] = 32 ether;
    _toModule(x);
    nSkim++;
  }

  function exitValidator(uint256 seed) external rateGuard(false) {
    (bool ok, uint256 i) = _active(seed);
    if (!ok) return;
    uint256 x = vCl[i];
    vCl[i] = 0; vStatus[i] = 2;
    _toModule(x);
    nExit++;
  }

  function donate(uint256 amt) external rateGuard(false) {
    amt = bound(amt, 1, 1 ether);
    _toModule(amt);
    ghostGains += amt;
  }

  /// ETH forced into the queue (selfdestruct-style): must never be counted as funding.
  function forceEthToQueue(uint256 amt) external rateGuard(false) {
    amt = bound(amt, 1, 2 ether);
    vm.deal(address(queue), address(queue).balance + amt);
  }

  /// A deposit that never appears (foreign credentials); GOV writes it off.
  function loseDeposit() external rateGuard(false) {
    for (uint256 i; i < vStatus.length; i++) {
      if (vStatus[i] == 0) {
        vm.prank(gov);
        try mod.writeOffMissingDeposits(1) {
          vStatus[i] = 3; ghostWrittenOff++; ghostLosses += 32 ether; ghostSlashSinceReport += 32 ether;
          nWriteOff++;
        } catch {}
        return;
      }
    }
  }

  /// Forced TRUTHFUL report at the current block. Skipped (not armed) when the truthful report would
  /// exceed the gain cap (carry case, covered by the hardhat spec). A net loss above the loss cap gets a
  /// GUARDIAN override first.
  // Reports are the one place the share rate may move (I4), so no rateGuard here.
  function forcedReport() external {
    i2Armed = false;
    if (mod.depositedValidatorCount() == 0) return;
    vm.warp(block.timestamp + 1 hours);
    uint256 prior = router.moduleBeaconBalance(SOLO);
    uint256 cl = trueCl();
    uint256 transient = (vCl.length - ghostAppeared - ghostWrittenOff) * 32 ether;
    uint256 creditable = address(mod).balance - mod.bufferedEther(); // == ghostReceived - credited so far
    uint256 total = cl + transient + creditable;
    if (total >= prior) {
      if (total - prior > (prior * router.maxDeltaBps()) / 10000) { nReportSkipped++; return; }
    } else if (prior - total > (prior * 1000) / 10000) {
      vm.prank(gov); // GOV holds GUARDIAN in the harness
      router.setLossOverride(SOLO, prior - total, block.timestamp + 1 days);
    }
    vm.prank(oracle);
    try mod.reportBeacon(ghostAppeared, cl, ghostReceived, block.timestamp) {
      nReportOk++;
      ghostSlashSinceReport = 0;
      i2Armed = true;
    } catch { nReportRejected++; }
  }
}

/// forge-config: default.invariant.runs = 64
/// forge-config: default.invariant.depth = 60
contract AccountingV3 is Test {
  bytes32 constant SOLO = keccak256("SOLO");
  bytes32 constant ORACLE_ROLE = keccak256("ORACLE");
  bytes32 constant NODE_OPERATOR_ROLE = keccak256("NODE_OPERATOR");

  address gov = address(0xA11CE);
  address oracle = address(0x0A11CE);
  address nodeOp = address(0xB0B);
  address treasury = address(0x7EEA5);
  address feeOperator = address(0x0FEE);
  address seeder = address(0x5EED);

  StToken st;
  StakingRouter router;
  ValidatorModule mod;
  WithdrawalQueueV2 queue;
  AccountingHandler h;
  bytes32 WC;

  function setUp() public {
    vm.warp(1_700_000_000);
    st = new StToken();
    FeeController fc = new FeeController(gov, treasury, feeOperator, address(0), address(0), 1000, 5000, 5000, 0);
    router = StakingRouter(payable(address(new ERC1967Proxy(
      address(new StakingRouter()), abi.encodeCall(StakingRouter.initialize, (address(st), gov))))));
    MockBeaconDeposit beacon = new MockBeaconDeposit();
    mod = ValidatorModule(payable(address(new ERC1967Proxy(
      address(new ValidatorModule()),
      abi.encodeCall(ValidatorModule.initialize, (address(router), SOLO, gov, address(beacon)))))));
    queue = new WithdrawalQueueV2(address(st), gov);
    st.addMinter(address(router));
    st.addMinter(address(queue));
    WC = bytes32(abi.encodePacked(bytes1(0x01), bytes11(0), address(mod)));
    vm.startPrank(gov);
    router.setFeeController(address(fc));
    router.registerModule(SOLO, address(mod), 0);
    router.setDefaultModule(SOLO);
    router.setMaxDeltaBps(1000);
    mod.grantRole(ORACLE_ROLE, oracle);
    mod.grantRole(NODE_OPERATOR_ROLE, nodeOp);
    // Wiring per spec 2.2-2.4. The queue's router comes from `setRouter` or the accounting syncer
    // (spec leaves this open): set both; `setRouter` is optional and tried by low-level call.
    queue.setAccountingSyncer(address(router));
    address(queue).call(abi.encodeWithSignature("setRouter(address)", address(router)));
    queue.setFunder(address(mod), true);
    mod.setWithdrawalQueue(address(queue));
    vm.stopPrank();

    // first deposit seeds the router so exact 1:1 maths survive stage 3 (dead shares)
    vm.deal(seeder, 1 ether);
    vm.prank(seeder);
    router.submit{value: 1 ether}(address(0));

    h = new AccountingHandler(st, router, mod, queue, SOLO, gov, oracle, nodeOp);
    targetContract(address(h));
    bytes4[] memory sel = new bytes4[](15);
    sel[0] = h.deposit.selector; sel[1] = h.requestWithdrawal.selector; sel[2] = h.claim.selector;
    sel[3] = h.absorb.selector; sel[4] = h.fundWithdrawals.selector; sel[5] = h.finalize.selector;
    sel[6] = h.beaconDeposit.selector; sel[7] = h.activate.selector; sel[8] = h.reward.selector;
    sel[9] = h.slash.selector; sel[10] = h.skim.selector; sel[11] = h.exitValidator.selector;
    sel[12] = h.donate.selector; sel[13] = h.forcedReport.selector; sel[14] = h.loseDeposit.selector;
    targetSelector(FuzzSelector({addr: address(h), selectors: sel}));
    // forceEthToQueue is also fuzzed through a second, rarer entry
    bytes4[] memory sel2 = new bytes4[](2);
    sel2[0] = h.forceEthToQueue.selector; sel2[1] = h.forcedReport.selector;
    targetSelector(FuzzSelector({addr: address(h), selectors: sel2}));
  }

  function afterInvariant() public view {
    console2.log("deposit/beacon/activate", h.nDeposit(), h.nBeacon(), h.nActivate());
    console2.log("exit/skim/writeOff", h.nExit(), h.nSkim(), h.nWriteOff());
    console2.log("reportOk/skipped/rejected", h.nReportOk(), h.nReportSkipped(), h.nReportRejected());
    console2.log("request/fund/finalize/claim", h.nRequest(), h.nFund(), h.nFinalize());
    console2.log("claims", h.nClaim());
  }

  /// I1 (exact up to a few wei) always; I2 right after a forced truthful report; I3 always;
  /// I4 and claim hygiene via handler counters; sum paid within real backing.
  /// One invariant function so each fuzz campaign runs the assertions once per call.
  function invariant_accounting() public view {
    uint256 pooled = st.totalPooledEther();
    uint256 funded = queue.fundedEther();
    uint256 buffered = mod.bufferedEther();
    uint256 baseline = router.moduleBeaconBalance(SOLO);

    // I1
    assertApproxEqAbs(pooled, buffered + baseline + funded, 10, "I1: pooled != buffered + baseline + funded");

    // I3
    uint256 locked = queue.lockedEther();
    assertGe(address(queue).balance, locked + funded, "I3: queue balance < locked + funded");
    uint256 last = queue.lastFinalizedRequestId();
    uint256 owed;
    uint256 paidTotal;
    for (uint256 i = 1; i <= last; i++) {
      (bool fin, bool claimed, uint256 amt) = queue.getRequestStatus(i);
      assertTrue(fin, "id <= lastFinalized not finalized");
      paidTotal += amt;
      if (!claimed) owed += amt;
    }
    assertEq(owed, locked, "I3: lockedEther != sum(paid) of finalized unclaimed");

    // I4 + claim hygiene
    assertEq(h.rateViolations(), 0, "I4: share rate moved on a non-report call");
    assertEq(h.doubleClaims(), 0, "request claimed twice");
    assertEq(h.overClaims(), 0, "claim paid != recorded paid");

    // no over-claim: everything ever paid out is bounded by user principal plus real net gains
    // (plus slashes that were unreported at finalize time, the accepted oracle-lag window)
    int256 real = int256(h.ghostDeposited()) + 1 ether + int256(h.ghostGains()) - int256(h.ghostLosses())
      + int256(h.ghostFinalizeSlack());
    assertLe(int256(paidTotal), real, "sum paid exceeds real backing");

    // I2 (only right after a forced truthful report)
    if (h.i2Armed()) {
      uint256 cl = h.trueCl();
      uint256 inflight = (h.validatorCount() - h.ghostAppeared() - h.ghostWrittenOff()) * 32 ether;
      assertEq(baseline, cl + inflight, "I2: baseline != trueCL + in-flight deposits");
      assertEq(address(mod).balance, buffered, "I2: module raw balance != buffered (uncredited carry != 0)");
      assertApproxEqAbs(pooled, address(mod).balance + cl + inflight + funded, 10, "I2: pooled != real backing");
    }
  }

  // ── deterministic walk (harness is effective, exact numbers) ─────────────
  function test_walkExitFundFinalizeClaim() public {
    address alice = address(0x10000);
    vm.deal(alice, 64 ether);
    vm.startPrank(alice);
    router.submit{value: 64 ether}(address(0));
    vm.stopPrank();
    // two validators
    for (uint256 i; i < 2; i++) {
      bytes memory pk = abi.encodePacked(keccak256(abi.encode("w", i)), bytes16(0));
      vm.prank(gov); mod.approvePubkey(pk);
      vm.prank(nodeOp); mod.depositToBeaconChain(pk, abi.encodePacked(WC), new bytes(96), bytes32(0));
    }
    uint256 pooled0 = st.totalPooledEther(); // 65 ETH
    assertEq(pooled0, 65 ether);
    // in-flight deposits are not a loss: report that none appeared yet
    vm.warp(block.timestamp + 1 hours);
    vm.prank(oracle); mod.reportBeacon(0, 0, 0, block.timestamp);
    assertEq(st.totalPooledEther(), pooled0, "in-flight deposits must not change pooled");
    // both appear, one exits (32 ETH lands on the module)
    vm.warp(block.timestamp + 1 hours);
    vm.deal(address(mod), address(mod).balance + 32 ether);
    vm.prank(oracle); mod.reportBeacon(2, 32 ether, 32 ether, block.timestamp);
    assertEq(st.totalPooledEther(), pooled0, "exit is not a gain or loss");
    assertEq(router.moduleBeaconBalance(SOLO), 32 ether);
    assertEq(mod.bufferedEther(), 1 ether + 32 ether);
    // alice requests 32 ETH, a later report lets it be finalized
    uint256[] memory amts = new uint256[](1); amts[0] = 32 ether;
    vm.prank(alice); uint256[] memory ids = queue.requestWithdrawals(amts, alice);
    assertEq(st.totalPooledEther(), pooled0, "escrow request leaves pooled unchanged");
    vm.warp(block.timestamp + 1 hours);
    vm.prank(oracle); mod.reportBeacon(2, 32 ether, 32 ether, block.timestamp);
    assertEq(mod.fundWithdrawals(type(uint256).max), 32 ether);
    assertEq(queue.fundedEther(), 32 ether);
    assertEq(st.totalPooledEther(), pooled0, "fund moves buffered to fundedEther, pooled unchanged");
    vm.prank(gov); queue.finalize(ids[0]);
    assertEq(st.totalPooledEther(), pooled0 - 32 ether);
    assertEq(queue.lockedEther(), 32 ether);
    uint256 before = alice.balance;
    vm.prank(alice); queue.claimWithdrawal(ids[0], payable(alice));
    assertEq(alice.balance - before, 32 ether);
    assertEq(queue.lockedEther(), 0);
  }

  /// The handler can reach every stage (otherwise an all-reverting harness would pass).
  function test_handlerReachesAllStages() public {
    h.deposit(0, 100 ether);
    h.beaconDeposit();
    h.beaconDeposit();
    h.activate(); h.activate();
    h.exitValidator(0);
    h.donate(0.5 ether);
    h.forcedReport();
    assertGt(h.nReportOk(), 0, "forced report never succeeds");
    assertTrue(h.i2Armed());
    h.requestWithdrawal(0, 30 ether);
    h.forcedReport();
    h.absorb();
    h.fundWithdrawals(type(uint256).max);
    h.finalize(5);
    h.claim(1);
    assertGt(h.nRequest(), 0); assertGt(h.nFund(), 0); assertGt(h.nFinalize(), 0); assertGt(h.nClaim(), 0);
    invariant_accounting();
  }

  function test_receiveFundingOnlyFromAllowlistedFunder() public {
    vm.deal(address(this), 1 ether);
    vm.expectRevert();
    queue.receiveFunding{value: 1 ether}();
    assertEq(queue.fundedEther(), 0);
  }

  function test_derivedWithdrawalCredentialsOnly() public {
    bytes memory pk = abi.encodePacked(keccak256("foreign"), bytes16(0));
    vm.deal(address(mod), 0);
    vm.deal(seeder, 40 ether);
    vm.prank(seeder); router.submit{value: 40 ether}(address(0));
    vm.prank(gov); mod.approvePubkey(pk);
    // a foreign credential (queue address) is refused; spec 1.1 binds credentials to the module itself
    bytes32 foreign = bytes32(abi.encodePacked(bytes1(0x01), bytes11(0), address(queue)));
    vm.prank(nodeOp);
    vm.expectRevert();
    mod.depositToBeaconChain(pk, abi.encodePacked(foreign), new bytes(96), bytes32(0));
    vm.prank(nodeOp);
    mod.depositToBeaconChain(pk, abi.encodePacked(WC), new bytes(96), bytes32(0));
  }
}
