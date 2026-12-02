/** Protocol fees after a booked loss: a later gain first makes the loss good with no fee; only the part
 *  above the previous high is charged (per-module `moduleUnrecoveredLoss`). Default fee 10%. */
import {deployments, ethers, upgrades} from "hardhat";
import {expect} from "chai";
import {parseEther as E} from "ethers";
import {Ctx, h, setupAccounting} from "./helpers/accountingV3";

const FEE_BPS = 1000n;
const WEI_TOL = 10n;

describe("fees after a loss", function () {
  this.timeout(600_000);
  let c: Ctx;
  let unrecovered: (id: string) => Promise<bigint>;

  beforeEach(async () => {
    c = await setupAccounting();
    const r = await ethers.getContractAt(
      ["function moduleUnrecoveredLoss(bytes32) view returns (uint256)"],
      c.routerAddr,
    );
    unrecovered = id => r.moduleUnrecoveredLoss(id);
  });

  /** ETH value of the fee shares minted by `fn` (no deposits or withdrawals inside `fn`). */
  async function feeOf(fn: () => Promise<unknown>): Promise<bigint> {
    const s0 = await c.st.getTotalShares();
    await fn();
    const s1 = await c.st.getTotalShares();
    return ((s1 - s0) * (await c.pooled())) / s1;
  }
  const expectFee = (got: bigint, want: bigint) =>
    expect(got >= want - WEI_TOL && got <= want + WEI_TOL, `fee ${got} vs ${want}`).to.eq(true);
  const later = async (s: number) => (await ethers.provider.getBlock("latest"))!.timestamp + s;

  it("no prior loss: the whole gain is charged", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(2, E("64"), 0n);
    expectFee(await feeOf(() => c.report(2, E("65"), 0n)), (E("1") * FEE_BPS) / 10000n);
    expect(await unrecovered(c.moduleId)).to.eq(0n);
  });

  it("loss of 2 then gain of 3: fee only on the 1 above the previous high", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(2, E("64"), 0n);
    expect(await feeOf(() => c.report(2, E("62"), 0n)), "a loss mints nothing").to.eq(0n);
    expect(await unrecovered(c.moduleId)).to.eq(E("2"));
    expectFee(await feeOf(() => c.report(2, E("65"), 0n)), (E("1") * FEE_BPS) / 10000n);
    expect(await unrecovered(c.moduleId)).to.eq(0n);
  });

  it("a loss is paid down over several gains before any fee", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(2, E("64"), 0n);
    await c.report(2, E("61"), 0n);
    expect(await unrecovered(c.moduleId)).to.eq(E("3"));
    expect(await feeOf(() => c.report(2, E("62"), 0n))).to.eq(0n);
    expect(await unrecovered(c.moduleId)).to.eq(E("2"));
    expect(await feeOf(() => c.report(2, E("64"), 0n))).to.eq(0n);
    expect(await unrecovered(c.moduleId)).to.eq(0n);
    expectFee(await feeOf(() => c.report(2, E("65"), 0n)), (E("1") * FEE_BPS) / 10000n);
  });

  it("losses in a row add up and are all made good before any fee", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(2, E("64"), 0n);
    await c.report(2, E("63"), 0n);
    await c.report(2, E("61"), 0n);
    expect(await unrecovered(c.moduleId)).to.eq(E("3"));
    expect(await feeOf(() => c.report(2, E("64"), 0n))).to.eq(0n);
    expectFee(await feeOf(() => c.report(2, E("65"), 0n)), (E("1") * FEE_BPS) / 10000n);
  });

  it("a written-off deposit that reappears (GOV gain override) is returned with no fee", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(1, E("32"), 0n);
    await c.vm.connect(c.gov).writeOffMissingDeposits(1);
    await c.router.connect(c.gov).setLossOverride(c.moduleId, E("32"), await later(86400));
    const before = await c.pooled();
    await c.report(1, E("32"), 0n);
    expect(await c.pooled()).to.eq(before - E("32"));
    expect(await unrecovered(c.moduleId)).to.eq(E("32"));

    await c.router.connect(c.gov).setGainOverride(c.moduleId, E("32"), await later(86400));
    expect(await feeOf(() => c.report(2, E("64"), 0n))).to.eq(0n);
    expect(await c.pooled()).to.eq(before);
    expect(await unrecovered(c.moduleId)).to.eq(0n);
    await c.assertI1();
  });

  it("large module: a written-off deposit reappears under the gain cap with no override and no fee", async () => {
    await c.submit(c.a, E("512"));
    await c.deposit32(16);
    await c.report(15, E("480"), 0n);
    await c.vm.connect(c.gov).writeOffMissingDeposits(1);
    const before = await c.pooled();
    await c.report(15, E("480"), 0n); // 32 of 512: under the 10% loss cap
    expect(await c.pooled()).to.eq(before - E("32"));
    expect(await unrecovered(c.moduleId)).to.eq(E("32"));

    expect(await feeOf(() => c.report(16, E("512"), 0n))).to.eq(0n); // 32 of 480: under the gain cap
    expect(await c.pooled()).to.eq(before);
    expect(await unrecovered(c.moduleId)).to.eq(0n);
    await c.assertI1();
  });

  it("charges module B's whole gain while module A recovers its own loss fee-free", async () => {
    const moduleBId = h("SOLO_VALIDATOR_2");
    const beacon = await deployments.get("MockBeaconDeposit");
    const moduleB: any = await upgrades.deployProxy(
      await ethers.getContractFactory("ValidatorModule"),
      [c.routerAddr, moduleBId, c.tl, beacon.address],
      {kind: "uups", initializer: "initialize"},
    );
    await moduleB.waitForDeployment();
    const router = await ethers.getContractAt("StakingRouter", c.routerAddr, c.gov);
    await router.registerModule(moduleBId, moduleB.target, 0n);
    await moduleB.connect(c.gov).grantRole(h("ORACLE"), c.oracle.address);

    await c.submit(c.a, E("32"));
    await c.deposit32(1);
    await c.report(1, E("32"), 0n);
    await c.report(1, E("30"), 0n);
    expect(await unrecovered(c.moduleId)).to.eq(E("2"));

    const gain = E("1");
    await c.donor.sendTransaction({to: moduleB.target, value: gain});
    const ts = await later(0);
    expectFee(await feeOf(() => moduleB.connect(c.oracle).reportBeacon(0, 0n, gain, ts)), (gain * FEE_BPS) / 10000n);
    expect(await unrecovered(moduleBId)).to.eq(0n);
    expect(await unrecovered(c.moduleId)).to.eq(E("2"));

    expect(await feeOf(() => c.report(1, E("32"), 0n))).to.eq(0n);
    expect(await unrecovered(c.moduleId)).to.eq(0n);
  });

  it("adds the full reported loss to prior losses when the pool has less ETH than the loss", async () => {
    await c.submit(c.a, E("32"));
    await c.deposit32(1);
    await c.report(1, E("32"), 0n);
    await c.report(1, E("31"), 0n); // a 1 ETH loss
    expect(await unrecovered(c.moduleId)).to.eq(E("1"));
    const loss = E("31"); // the next report drops the remaining 31 ETH to 0

    // Set the pool below the module's remaining beacon balance for this report.
    const pool = E("8");
    const st = await ethers.getContractAt("StToken", await c.st.getAddress(), c.gov);
    await st.addMinter(c.tl);
    await st.setTotalPooledEther(pool);
    await c.router.connect(c.gov).setLossOverride(c.moduleId, loss, await later(86400));
    const router = await ethers.getContractAt("StakingRouter", c.routerAddr);
    await expect(c.vm.connect(c.oracle).reportBeacon(1, 0n, 0n, await later(0)))
      .to.emit(router, "PoolInsolvent")
      .withArgs(c.moduleId, loss, pool);
    expect(await c.pooled()).to.eq(0n);
    expect(await unrecovered(c.moduleId)).to.eq(E("1") + loss);
  });
});
