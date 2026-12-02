import {ethers, network} from "hardhat";
import {expect} from "chai";
import {parseEther as E} from "ethers";
import {Ctx, setupAccounting} from "./helpers/accountingV3";

const MAX_DURATION = 3 * 86400;

describe("router override durations", function () {
  this.timeout(600_000);

  for (const [kind, setter, getter, event, target, reportError] of [
    ["gain", "setGainOverride", "gainOverride", "GainOverrideSet", "72", "BeaconReportSanityFailed"],
    ["loss", "setLossOverride", "lossOverride", "LossOverrideSet", "56", "NetLossExceedsCap"],
  ] as const) {
    describe(kind, () => {
      let c: Ctx;
      let router: Awaited<ReturnType<typeof ethers.getContractAt>>;
      const maxAmount = E("8");
      const setOverride = (duration: number) => router[setter](c.moduleId, maxAmount, duration);

      beforeEach(async () => {
        c = await setupAccounting();
        router = await ethers.getContractAt("StakingRouter", c.routerAddr, kind === "gain" ? c.gov : c.b);
      });

      it("rejects zero seconds", async () => {
        await expect(setOverride(0)).to.be.revertedWithCustomError(router, "InvalidAmount");
      });

      it("rejects three days plus one second", async () => {
        await expect(setOverride(MAX_DURATION + 1)).to.be.revertedWithCustomError(router, "InvalidAmount");
      });

      for (const duration of [1, MAX_DURATION]) {
        it(`accepts ${duration} seconds and stores and emits the expiry from the execution block`, async () => {
          const tx = await setOverride(duration);
          const receipt = await tx.wait();
          const block = (await ethers.provider.getBlock(receipt.blockNumber))!;
          const expiry = BigInt(block.timestamp + duration);
          expect(await router[getter](c.moduleId)).to.deep.equal([maxAmount, expiry]);
          await expect(tx).to.emit(router, event).withArgs(c.moduleId, maxAmount, expiry);
        });
      }

      it("a zero-amount override withdraws a live one early", async () => {
        await c.submit(c.a, E("64"));
        await c.deposit32(2);
        await c.report(2, E("64"), 0n);
        await setOverride(86400);
        const tx = await router[setter](c.moduleId, 0n, 86400);
        const expiry = BigInt((await tx.getBlock())!.timestamp + 86400);
        expect(await router[getter](c.moduleId)).to.deep.equal([0n, expiry]); // still live, amount 0
        await expect(c.report(2, E(target), 0n)).to.be.revertedWithCustomError(router, reportError);
      });

      it("does not apply an expired override to an over-cap report", async () => {
        await c.submit(c.a, E("64"));
        await c.deposit32(2);
        await c.report(2, E("64"), 0n);
        const tx = await setOverride(60);
        const expiry = (await tx.getBlock())!.timestamp + 60;
        await network.provider.send("evm_setNextBlockTimestamp", [expiry + 1]);
        await network.provider.send("evm_mine", []);
        await expect(c.report(2, E(target), 0n)).to.be.revertedWithCustomError(router, reportError);
      });
    });
  }
});
