/** Beacon reports above the gain cap: ETH that really arrived at the module (`creditable`) is deferred, never a
 *  reason to fail. Only the CL-only part of the gain needs a GOV gain override, and the override still bounds the
 *  total booked gain (CL gain + credited ETH). */
import {ethers} from "hardhat";
import {expect} from "chai";
import {parseEther as E} from "ethers";
import {Ctx, setupAccounting} from "./helpers/accountingV3";

describe("report: creditable ETH above the gain cap is deferred", function () {
  this.timeout(600_000);
  let c: Ctx;
  let router: any;
  let vm: any;

  /** One live validator (32 ETH) and one written-off deposit; the module's baseline is 32 ETH. */
  beforeEach(async () => {
    c = await setupAccounting();
    router = await ethers.getContractAt("StakingRouter", c.routerAddr);
    vm = await ethers.getContractAt("ValidatorModule", c.vmAddr);
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(1, E("32"), 0n);
    await c.vm.connect(c.gov).writeOffMissingDeposits(1);
    await c.router.connect(c.gov).setLossOverride(c.moduleId, E("32"), 86400);
    await c.report(1, E("32"), 0n);
    expect(await router.moduleBeaconBalance(c.moduleId)).to.eq(E("32"));
  });

  it("without an override, ETH arriving above the cap is credited up to the cap and the rest deferred", async () => {
    await c.addEth(c.vmAddr, E("5")); // 5 ETH on a 32 ETH baseline: above the gain cap
    const pooled0 = await c.pooled();
    await c.report(1, E("32"), E("5"));
    const cap = (E("32") * (await router.maxDeltaBps())) / 10000n;
    expect(await c.pooled()).to.eq(pooled0 + cap);
    expect(await vm.totalCredited()).to.eq(cap);
    expect(await vm.uncreditedEther()).to.eq(E("5") - cap);
  });

  it("an override sized to the CL gain still applies when ETH also arrived; that ETH is deferred", async () => {
    await c.router.connect(c.gov).setGainOverride(c.moduleId, E("32"), 86400);
    await c.addEth(c.vmAddr, E("1"));
    const pooled0 = await c.pooled();
    const ts = await c.nextTs();
    await ethers.provider.send("evm_setNextBlockTimestamp", [ts]);
    await expect(c.vm.connect(c.oracle).reportBeacon(2, E("64"), E("1"), ts))
      .to.emit(router, "GainOverrideConsumed")
      .withArgs(c.moduleId, E("32"));
    expect(await c.pooled()).to.eq(pooled0 + E("32"));
    expect(await vm.totalCredited()).to.eq(0n);
    expect(await vm.uncreditedEther()).to.eq(E("1"));
    expect((await router.gainOverride(c.moduleId))[0]).to.eq(0n); // consumed

    // The deferred ETH is credited by a later report, within the cap.
    await c.report(2, E("64"), E("1"));
    expect(await vm.totalCredited()).to.eq(E("1"));
    expect(await vm.uncreditedEther()).to.eq(0n);
    expect(await c.pooled()).to.eq(pooled0 + E("33"));
  });

  it("an override larger than the CL gain credits arrived ETH only up to the approved amount", async () => {
    await c.router.connect(c.gov).setGainOverride(c.moduleId, E("32.5"), 86400);
    await c.addEth(c.vmAddr, E("1"));
    const pooled0 = await c.pooled();
    const ts = await c.nextTs();
    await ethers.provider.send("evm_setNextBlockTimestamp", [ts]);
    await expect(c.vm.connect(c.oracle).reportBeacon(2, E("64"), E("1"), ts))
      .to.emit(router, "GainOverrideConsumed")
      .withArgs(c.moduleId, E("32.5"));
    expect(await c.pooled()).to.eq(pooled0 + E("32.5"));
    expect(await vm.totalCredited()).to.eq(E("0.5"));
    expect(await vm.uncreditedEther()).to.eq(E("0.5"));
  });

  it("an override smaller than the CL gain still reverts, with or without arrived ETH", async () => {
    await c.router.connect(c.gov).setGainOverride(c.moduleId, E("31"), 86400);
    await c.addEth(c.vmAddr, E("1"));
    await expect(c.report(2, E("64"), E("1"))).to.be.revertedWithCustomError(router, "BeaconReportSanityFailed");
    await expect(c.report(2, E("64"), 0n)).to.be.revertedWithCustomError(router, "BeaconReportSanityFailed");
  });
});
