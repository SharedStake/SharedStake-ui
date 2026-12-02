/** Protocol fees after a booked loss (current policy, no high-water mark): every booked gain is charged,
 *  including a gain that only restores an earlier loss. Default fee 10%. Pins the behaviour the router
 *  NatSpec documents. */
import {ethers} from "hardhat";
import {expect} from "chai";
import {parseEther as E} from "ethers";
import {Ctx, setupAccounting} from "./helpers/accountingV3";

const FEE_BPS = 1000n;
const WEI_TOL = 10n;
const fee = (eth: string) => (E(eth) * FEE_BPS) / 10000n;

describe("fees after a loss", function () {
  this.timeout(600_000);
  let c: Ctx;

  beforeEach(async () => {
    c = await setupAccounting();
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
    expectFee(await feeOf(() => c.report(2, E("65"), 0n)), fee("1"));
  });

  it("loss of 2 then gain of 3: the whole 3 is charged", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(2, E("64"), 0n);
    expect(await feeOf(() => c.report(2, E("62"), 0n)), "a loss mints nothing").to.eq(0n);
    expectFee(await feeOf(() => c.report(2, E("65"), 0n)), fee("3"));
  });

  it("each gain after a loss is charged in full", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(2, E("64"), 0n);
    await c.report(2, E("61"), 0n);
    expectFee(await feeOf(() => c.report(2, E("62"), 0n)), fee("1"));
    expectFee(await feeOf(() => c.report(2, E("64"), 0n)), fee("2"));
    expectFee(await feeOf(() => c.report(2, E("65"), 0n)), fee("1"));
  });

  it("after losses in a row, the gain back to the previous high is charged", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(2, E("64"), 0n);
    await c.report(2, E("63"), 0n);
    await c.report(2, E("61"), 0n);
    expectFee(await feeOf(() => c.report(2, E("64"), 0n)), fee("3"));
  });

  it("a written-off deposit that reappears (GOV gain override) is charged the fee", async () => {
    await c.submit(c.a, E("64"));
    await c.deposit32(2);
    await c.report(1, E("32"), 0n);
    await c.vm.connect(c.gov).writeOffMissingDeposits(1);
    await c.router.connect(c.gov).setLossOverride(c.moduleId, E("32"), await later(86400));
    const before = await c.pooled();
    await c.report(1, E("32"), 0n);
    expect(await c.pooled()).to.eq(before - E("32"));

    await c.router.connect(c.gov).setGainOverride(c.moduleId, E("32"), await later(86400));
    expectFee(await feeOf(() => c.report(2, E("64"), 0n)), fee("32"));
    expect(await c.pooled()).to.eq(before);
    await c.assertI1();
  });

  it("large module: a written-off deposit reappears under the gain cap with no override and is charged the fee", async () => {
    await c.submit(c.a, E("512"));
    await c.deposit32(16);
    await c.report(15, E("480"), 0n);
    await c.vm.connect(c.gov).writeOffMissingDeposits(1);
    const before = await c.pooled();
    await c.report(15, E("480"), 0n); // 32 of 512: under the 10% loss cap
    expect(await c.pooled()).to.eq(before - E("32"));

    expectFee(await feeOf(() => c.report(16, E("512"), 0n)), fee("32")); // 32 of 480: under the gain cap
    expect(await c.pooled()).to.eq(before);
    await c.assertI1();
  });
});
