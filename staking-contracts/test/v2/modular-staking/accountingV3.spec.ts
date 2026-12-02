/**
 * ACCEPTANCE TESTS, spec-accounting-v2 stages 1-2 (frozen before the fix; do not edit to make them pass).
 * S = pooled ETH after setup (the seed deposit); every expectation is stated relative to S, with
 * exact numbers elsewhere. "Rate 1.0" means no gain or loss has been booked yet.
 */
import {ethers, network} from "hardhat";
import {expect} from "chai";
import {parseEther as E, ZeroAddress} from "ethers";
import {Ctx, setupAccounting, TOL} from "./helpers/accountingV3";

const near = (x: bigint, y: bigint, tol = TOL) => expect((x > y ? x - y : y - x) <= tol, `${x} vs ${y}`).to.eq(true);
const bal = (a: string) => ethers.provider.getBalance(a);

describe("accounting V3 (stages 1-2)", function () {
  this.timeout(600_000);
  let c: Ctx;
  beforeEach(async () => { c = await setupAccounting(); });

  /** A and B deposit 32 each, two validators deposited, both reported appeared with CL 32 each. */
  async function twoValidators() {
    await c.submit(c.a, E("32"));
    await c.submit(c.b, E("32"));
    await c.deposit32(2);
    await c.report(2, E("64"), 0n);
  }

  it("exit: 2 validators, one exits, report, request 32, fund, finalize: user gets 32, pooled 32, B unharmed", async () => {
    await twoValidators();
    const S = c.seedPooled;
    expect(await c.pooled()).to.eq(S + E("64"));
    expect(await c.router.moduleBeaconBalance(c.moduleId)).to.eq(E("64"));
    expect(await c.vm.bufferedEther()).to.eq(S);

    // validator 1 exits: its 32 ETH lands on the module (derived withdrawal credentials)
    await c.addEth(c.vmAddr, E("32"));
    // exit ETH is NOT spendable until a report credits it
    await c.vm.connect(c.stranger).absorb(); // permissionless
    expect(await c.vm.bufferedEther()).to.eq(S);
    expect(await c.pooled()).to.eq(S + E("64"));
    // truthful report: 2 ever appeared, CL now 32, 32 ETH received in total
    await c.report(2, E("32"), E("32"));
    expect(await c.pooled(), "exit is neither gain nor loss").to.eq(S + E("64"));
    expect(await c.router.moduleBeaconBalance(c.moduleId)).to.eq(E("32"));
    expect(await c.vm.bufferedEther()).to.eq(S + E("32"));
    expect(await ethers.provider.getBalance(c.vmAddr)).to.eq(S + E("32")); // nothing left uncredited
    await c.assertI1();

    // A requests all 32; escrow leaves pooled unchanged
    const aBal = await c.st.balanceOf(c.a.address);
    near(aBal, E("32"));
    const ids = await c.queue.connect(c.a).requestWithdrawals.staticCall([aBal], c.a.address);
    await c.queue.connect(c.a).requestWithdrawals([aBal], c.a.address);
    expect(await c.pooled(), "escrow request keeps pooled").to.eq(S + E("64"));
    await c.assertI1();
    await c.report(2, E("32"), E("32")); // zero-change report is accepted; unlocks the finalize gate

    const funded = await c.vm.connect(c.stranger).fundWithdrawals.staticCall(ethers.MaxUint256);
    near(funded, aBal);
    await c.vm.connect(c.stranger).fundWithdrawals(ethers.MaxUint256);
    expect(await c.queue.fundedEther()).to.eq(funded);
    expect(await c.pooled(), "funding moves buffered to fundedEther, pooled unchanged").to.eq(S + E("64"));
    await c.assertI1();

    await c.queue.connect(c.gov).finalize(ids[0]);
    near(await c.pooled(), S + E("32"));
    expect(await c.queue.lockedEther()).to.eq(funded);
    await c.assertI1();

    const before = await bal(c.recipient.address);
    await c.queue.connect(c.a).claimWithdrawal(ids[0], c.recipient.address);
    near((await bal(c.recipient.address)) - before, E("32"));
    near(await c.st.balanceOf(c.b.address), E("32"));
    expect(await c.queue.lockedEther()).to.eq(0n);
  });

  it("exit ETH is unusable before a report: absorb credits nothing, funding cannot touch it", async () => {
    await twoValidators();
    const S = c.seedPooled;
    await c.addEth(c.vmAddr, E("32"));
    const aBal = await c.st.balanceOf(c.a.address);
    await c.queue.connect(c.a).requestWithdrawals([aBal], c.a.address);
    await c.vm.connect(c.stranger).absorb();
    expect(await c.vm.bufferedEther()).to.eq(S);
    const funded = await c.vm.connect(c.stranger).fundWithdrawals.staticCall(ethers.MaxUint256);
    expect(funded, "at most the credited buffer (seed), never the 32 ETH exit").to.be.lte(S);
    expect(await c.pooled()).to.eq(S + E("64"));
  });

  it("in-flight deposit is not a loss; appearance later is not a gain", async () => {
    await c.submit(c.a, E("32"));
    await c.submit(c.b, E("32"));
    await c.deposit32(2);
    const S = c.seedPooled;
    const shares0 = await c.st.getTotalShares();
    await c.report(0, 0n, 0n); // nothing appeared yet
    expect(await c.pooled()).to.eq(S + E("64"));
    expect(await c.router.moduleBeaconBalance(c.moduleId)).to.eq(E("64")); // 2 in flight
    await c.report(1, E("32"), 0n);
    expect(await c.pooled()).to.eq(S + E("64"));
    await c.report(2, E("64"), 0n);
    expect(await c.pooled()).to.eq(S + E("64"));
    expect(await c.st.getTotalShares(), "no fee shares minted").to.eq(shares0);
    await c.assertI1();
  });

  it("report sanity: monotonic count, count <= deposited, 48 ETH per validator cap, none => zero balance", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(2, E("64"), 0n);
    await expect(c.report(1, E("32"), 0n), "appeared must not decrease").to.be.reverted;
    await expect(c.report(3, E("64"), 0n), "appeared > deposited").to.be.reverted;
    await expect(c.report(2, E("96.1"), 0n), "CL above 48 ETH per validator").to.be.reverted;
    await expect(c.report(0, E("1"), 0n), "no validator but CL balance").to.be.reverted;
  });

  it("finalize gate: blocked until a report with refTimestamp after the request; finalize is non-payable", async () => {
    await twoValidators();
    await c.addEth(c.vmAddr, E("32"));
    await c.report(2, E("32"), E("32"));
    const aBal = await c.st.balanceOf(c.a.address);
    await c.queue.connect(c.a).requestWithdrawals([aBal], c.a.address);
    await c.vm.connect(c.stranger).fundWithdrawals(ethers.MaxUint256); // fully funded, only the gate can block
    expect(await c.queue.unfundedPending()).to.eq(0n);
    await expect(c.queue.connect(c.gov).finalize(1), "no report after the request").to.be.reverted;
    await c.report(2, E("32"), E("32"));
    await expect(c.queue.connect(c.gov).finalize(1, {value: 1n}), "non-payable").to.be.reverted;
    await c.queue.connect(c.gov).finalize(1);
    expect(await c.queue.lastFinalizedRequestId()).to.eq(1n);
    await expect(c.queue.connect(c.stranger).finalize(1), "only keeper or guardian").to.be.reverted;
  });

  it("loss between request and finalize is split pro rata (P=S=100, queue 50, loss 10: requester 45, holder 45)", async () => {
    const base = c.seedPooled;
    await c.submit(c.a, E("50"));
    await c.submit(c.b, E("50") - base);
    expect(await c.pooled()).to.eq(E("100"));
    await c.deposit32(1);
    await c.report(1, E("32"), 0n);
    const ids = await c.queue.connect(c.a).requestWithdrawals.staticCall([E("50")], c.a.address);
    await c.queue.connect(c.a).requestWithdrawals([E("50")], c.a.address);
    expect(await c.pooled()).to.eq(E("100"));
    // slash of 10 ETH: 31% of the module baseline, above the 10% cap, so GUARDIAN overrides it
    const now = (await ethers.provider.getBlock("latest"))!.timestamp;
    await c.router.connect(c.gov).setLossOverride(c.moduleId, E("10"), now + 86400);
    await c.report(1, E("22"), 0n);
    near(await c.pooled(), E("90"));
    await c.assertI1();
    await c.vm.connect(c.stranger).fundWithdrawals(ethers.MaxUint256);
    await c.queue.connect(c.gov).finalize(ids[0]);
    near(await c.pooled(), E("45"));
    const before = await bal(c.recipient.address);
    await c.queue.connect(c.a).claimWithdrawal(ids[0], c.recipient.address);
    near((await bal(c.recipient.address)) - before, E("45"));
    // b holds 50 - base of the 100 shares; after a 10% loss it is worth 90% of that
    near(await c.st.balanceOf(c.b.address), ((E("50") - base) * 9n) / 10n, 2n * TOL);
    await c.assertI1();
  });

  it("net-loss cap (10% of baseline) needs a live GUARDIAN override, which is consumed", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(2, E("64"), 0n);
    const P = await c.pooled();
    // 10 ETH off 64 = 15.6% > 10%
    await expect(c.report(2, E("54"), 0n), "over the cap without override").to.be.reverted;
    expect(await c.pooled()).to.eq(P);
    const now = (await ethers.provider.getBlock("latest"))!.timestamp;
    await expect(c.router.connect(c.gov).setLossOverride(c.moduleId, E("10"), now + 4 * 86400), "expiry beyond 3 days").to.be.reverted;
    await expect(c.router.connect(c.stranger).setLossOverride(c.moduleId, E("10"), now + 86400), "guardian only").to.be.reverted;
    await c.router.connect(c.gov).setLossOverride(c.moduleId, E("5"), now + 86400);
    await expect(c.report(2, E("54"), 0n), "override smaller than the loss").to.be.reverted;
    await c.router.connect(c.gov).setLossOverride(c.moduleId, E("10"), now + 86400);
    await c.report(2, E("54"), 0n);
    expect(await c.pooled()).to.eq(P - E("10"));
    // consumed: another loss above the cap (10% of 54 = 5.4) reverts again
    await expect(c.report(2, E("47"), 0n), "override is single use").to.be.reverted;
    // an expired override does not apply
    await c.router.connect(c.gov).setLossOverride(c.moduleId, E("10"), (await ethers.provider.getBlock("latest"))!.timestamp + 100);
    await network.provider.send("evm_increaseTime", [1000]);
    await network.provider.send("evm_mine", []); // report() pins next timestamp to latest + 10, so mine first
    await expect(c.report(2, E("47"), 0n), "expired override").to.be.reverted;
    // a loss within the cap needs no override
    await c.report(2, E("50"), 0n);
    expect(await c.pooled()).to.eq(P - E("14"));
    await c.assertI1();
  });

  it("write-off: a deposit that never appears is a loss only after GOV writes it off and a report lands it", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(1, E("32"), 0n); // second deposit never appears
    const P = await c.pooled();
    await expect(c.vm.connect(c.stranger).writeOffMissingDeposits(1), "GOV only").to.be.reverted;
    await expect(c.vm.connect(c.gov).writeOffMissingDeposits(2), "more than the missing count").to.be.reverted;
    await c.vm.connect(c.gov).writeOffMissingDeposits(1);
    expect(await c.pooled(), "write-off alone does not move pooled").to.eq(P);
    const now = (await ethers.provider.getBlock("latest"))!.timestamp;
    await expect(c.report(1, E("32"), 0n), "32 ETH loss over the cap without override").to.be.reverted;
    await c.router.connect(c.gov).setLossOverride(c.moduleId, E("32"), now + 86400);
    await c.report(1, E("32"), 0n);
    expect(await c.pooled()).to.eq(P - E("32"));
    expect(await c.router.moduleBeaconBalance(c.moduleId)).to.eq(E("32")); // no transient left
    await c.assertI1();
    await expect(c.vm.connect(c.gov).writeOffMissingDeposits(1), "nothing left to write off").to.be.reverted;
  });

  it("credential binding: only the module-derived 0x01 credentials deposit; a setter cannot widen it", async () => {
    await c.submit(c.a, E("64"));
    const foreign = "0x01" + "00".repeat(11) + c.queueAddr.slice(2).toLowerCase();
    const pk = ethers.hexlify(ethers.randomBytes(48));
    await c.vm.connect(c.gov).approvePubkey(pk);
    const dep = (cr: string) => c.vm.connect(c.op).depositToBeaconChain(pk, cr, ethers.hexlify(ethers.randomBytes(96)), ethers.ZeroHash);
    await expect(dep(foreign)).to.be.reverted;
    // the legacy setter is either gone or refuses a foreign value; both leave behaviour unchanged
    const legacy = new ethers.Interface(["function setExpectedWithdrawalCredentials(bytes32)"]);
    try {
      await c.gov.sendTransaction({to: c.vmAddr, data: legacy.encodeFunctionData("setExpectedWithdrawalCredentials", [foreign]), gasLimit: 500000});
    } catch (_) { /* removed or reverting */ }
    await expect(dep(foreign), "foreign credentials still refused").to.be.reverted;
    await dep(c.creds);
    expect(await c.vm.depositedValidatorCount()).to.eq(1n);
  });

  it("gain cap carry: credit above the cap stays uncredited at the module and drains over later reports", async () => {
    await c.router.connect(c.gov).setMaxDeltaBps(100); // 1%: cap on a 32 ETH baseline is 0.32
    await c.submit(c.a, E("32"));
    await c.deposit32(1);
    await c.report(1, E("32"), 0n);
    const P = await c.pooled();
    await c.addEth(c.vmAddr, E("1")); // 1 ETH of skimmed rewards
    const uncredited = async () => (await bal(c.vmAddr)) - (await c.vm.bufferedEther());
    await c.report(1, E("32"), E("1"));
    expect(await c.pooled(), "only the cap is booked").to.eq(P + E("0.32"));
    expect(await uncredited(), "carry stays uncredited").to.eq(E("0.68"));
    await c.report(1, E("32"), E("1"));
    expect(await c.pooled()).to.eq(P + E("0.64"));
    expect(await uncredited()).to.eq(E("0.36"));
    await c.report(1, E("32"), E("1"));
    await c.report(1, E("32"), E("1"));
    expect(await c.pooled()).to.eq(P + E("1"));
    expect(await uncredited()).to.eq(0n);
    await c.assertI1();
    // CL gain alone above the cap is rejected outright
    await expect(c.report(1, E("33"), E("1")), "CL-only gain over cap").to.be.reverted;
  });

  it("credit is capped by what the module really received, not by the oracle's claim", async () => {
    await c.submit(c.a, E("32"));
    await c.deposit32(1);
    await c.report(1, E("32"), 0n);
    const P = await c.pooled();
    await c.addEth(c.vmAddr, E("1"));
    await c.report(1, E("32"), E("100")); // oracle overstates cumulativeReceived
    expect(await c.pooled()).to.eq(P + E("1"));
    await c.report(1, E("32"), E("100"));
    expect(await c.pooled(), "nothing more to credit").to.eq(P + E("1"));
    await c.assertI1();
  });

  it("queue funding: only allowlisted funders count; plain ETH is not funding and stays recoverable", async () => {
    await expect(c.queue.connect(c.stranger).receiveFunding({value: E("1")})).to.be.reverted;
    await c.stranger.sendTransaction({to: c.queueAddr, value: E("1")}).catch(() => {});
    expect(await c.queue.fundedEther()).to.eq(0n);
    const held = await bal(c.queueAddr);
    if (held > 0n) {
      await expect(c.queue.connect(c.gov).recoverEth(c.recipient.address, held + 1n)).to.be.reverted;
      await c.queue.connect(c.gov).recoverEth(c.recipient.address, held);
    }
  });

  it("deposit reserve: a beacon deposit cannot eat the buffer owed to unfunded withdrawals", async () => {
    await c.submit(c.a, E("40"));
    const buffered = await c.vm.bufferedEther();
    const free = buffered - E("32"); // what a 32 ETH deposit would leave
    await c.queue.connect(c.a).requestWithdrawals([free + E("1")], c.a.address);
    const pk = ethers.hexlify(ethers.randomBytes(48));
    await c.vm.connect(c.gov).approvePubkey(pk);
    await expect(
      c.vm.connect(c.op).depositToBeaconChain(pk, c.creds, ethers.hexlify(ethers.randomBytes(96)), ethers.ZeroHash),
    ).to.be.reverted;
    // after funding the request (buffer shrinks, pending is funded) the reserve is satisfied or the buffer too small
    await c.vm.connect(c.stranger).fundWithdrawals(ethers.MaxUint256);
    expect(await c.queue.unfundedPending()).to.eq(0n);
  });
});
