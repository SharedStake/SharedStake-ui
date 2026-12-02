/** Review fixes for the V3 accounting branch: paused-module gate, queue sync source, override clearing,
 *  write-off reversal, queue pause-flag authority. */
import {ethers} from "hardhat";
import {expect} from "chai";
import {parseEther as E} from "ethers";
import {Ctx, setupAccounting, h} from "./helpers/accountingV3";

describe("accounting V3 review fixes", function () {
  this.timeout(600_000);
  let c: Ctx;
  let rt: any;
  let qf: any; // full queue ABI (custom errors)
  beforeEach(async () => {
    c = await setupAccounting();
    qf = await ethers.getContractAt("WithdrawalQueueV2", c.queueAddr);
    rt = await ethers.getContractAt(["function pauseModule(bytes32)", "function unpauseModule(bytes32)"], c.routerAddr);
  });

  it("a router-paused exposed module keeps the finalize gate closed until unpause + report", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(2, E("64"), 0n);
    await c.queue.connect(c.a).requestWithdrawals([E("10")], c.a.address);
    await expect(c.queue.connect(c.gov).finalize(1)).to.be.revertedWithCustomError(qf, "ReportGateNotMet");
    await rt.connect(c.gov).pauseModule(c.moduleId);
    expect(await c.router.minValidatorReportRefTime()).to.not.eq(ethers.MaxUint256);
    await expect(c.report(2, E("64"), 0n), "report blocked while paused").to.be.reverted;
    await expect(c.queue.connect(c.gov).finalize(1)).to.be.revertedWithCustomError(qf, "ReportGateNotMet");
    await rt.connect(c.gov).unpauseModule(c.moduleId);
    await c.report(2, E("64"), 0n);
    await c.vm.connect(c.stranger).fundWithdrawals(ethers.MaxUint256);
    expect(await c.router.minValidatorReportRefTime()).to.be.gt(0n);
    await expect(c.queue.connect(c.gov).finalize(1)).to.not.be.revertedWithCustomError(qf, "ReportGateNotMet");
  });

  it("a paused never-reported module without exposure is still skipped", async () => {
    await rt.connect(c.gov).pauseModule(c.moduleId);
    expect(await c.router.minValidatorReportRefTime()).to.eq(ethers.MaxUint256);
  });

  it("the queue syncs through the router when only setRouter is wired", async () => {
    // a syncer without syncAccounting would revert every request and finalize if it were used
    await c.queue.connect(c.gov).setAccountingSyncer(c.vmAddr);
    await c.submit(c.a, E("32"));
    await c.queue.connect(c.a).requestWithdrawals([E("1")], c.a.address);
    expect(await c.queue.nextRequestId()).to.eq(2n);
  });

  it("a loss override is cleared by any accepted loss report, even one within the cap", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(2, E("64"), 0n);
    const now = (await ethers.provider.getBlock("latest"))!.timestamp;
    await c.router.connect(c.gov).setLossOverride(c.moduleId, E("20"), now + 86400);
    await c.report(2, E("62"), 0n); // 2 ETH, within the 10% cap
    const o = await ethers.getContractAt(["function lossOverride(bytes32) view returns (uint256,uint256,bool)"], c.routerAddr);
    const [maxLoss, expiry, gain] = await o.lossOverride(c.moduleId);
    expect(maxLoss).to.eq(0n);
    expect(expiry).to.eq(0n);
    expect(gain).to.eq(false);
    await expect(c.report(2, E("50"), 0n), "override is gone").to.be.reverted;
  });

  it("a live GOV gain override survives an in-cap loss report", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(2, E("64"), 0n);
    const now = (await ethers.provider.getBlock("latest"))!.timestamp;
    await c.router.connect(c.gov).setGainOverride(c.moduleId, E("20"), now + 86400);
    await c.report(2, E("62"), 0n); // 2 ETH loss, within the 10% cap
    const o = await ethers.getContractAt(["function lossOverride(bytes32) view returns (uint256,uint256,bool)"], c.routerAddr);
    expect(await o.lossOverride(c.moduleId)).to.deep.equal([E("20"), BigInt(now + 86400), true]);
  });

  it("a written-off deposit that appears later is accepted and the write-off shrinks", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(1, E("32"), 0n);
    await c.vm.connect(c.gov).writeOffMissingDeposits(1);
    await expect(c.report(3, E("96"), 0n), "above deposited still reverts").to.be.reverted;
    await c.report(2, E("64"), 0n);
    expect(await c.router.moduleBeaconBalance(c.moduleId)).to.eq(E("64"));
    await expect(c.vm.connect(c.gov).writeOffMissingDeposits(1), "write-off was reversed, nothing missing").to.be.reverted;
    await c.assertI1();
  });

  it("queue pause flags: GUARDIAN may set, only GOV may clear", async () => {
    const q: any = await ethers.getContractAt(
      ["function setPauseFlags(uint256)", "function grantRole(bytes32,address)", "function pauseFlags() view returns (uint256)"], c.queueAddr);
    await q.connect(c.gov).grantRole(h("GUARDIAN"), c.stranger.address);
    await q.connect(c.stranger).setPauseFlags(1n);
    await expect(q.connect(c.stranger).setPauseFlags(0n), "guardian cannot clear").to.be.reverted;
    await q.connect(c.stranger).setPauseFlags(3n);
    expect(await q.pauseFlags()).to.eq(3n);
    await q.connect(c.gov).setPauseFlags(0n);
    expect(await q.pauseFlags()).to.eq(0n);
  });
});
