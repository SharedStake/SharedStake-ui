/**
 * ACCEPTANCE TESTS, spec-accounting-v2 stage 3 (frozen before the fix; do not edit to make them pass).
 * 3.1 dead shares on a freshly deployed router + StToken (not the fixture, which is seeded at deploy).
 * 3.2 referral catch: a failing referral registry must not block a report; its shares go to treasury.
 */
import {deployments, ethers, upgrades} from "hardhat";
import {expect} from "chai";
import {parseEther as E, ZeroAddress} from "ethers";
import {Ctx, DEAD, setupAccounting, h} from "./helpers/accountingV3";
import {routerFactory, ROUTER_UNSAFE} from "./helpers/routerFactory";

describe("accounting V3 hardening (stage 3)", function () {
  this.timeout(600_000);

  describe("3.1 dead shares", () => {
    let st: any, router: any, user: any, user2: any;
    const SOLO = h("SOLO_TEST");
    beforeEach(async () => {
      const [gov, , u1, u2, treasury, operator] = await ethers.getSigners();
      user = u1; user2 = u2;
      st = await (await ethers.getContractFactory("StToken")).deploy();
      const fc = await (await ethers.getContractFactory("FeeController")).deploy(
        gov.address, treasury.address, operator.address, ZeroAddress, ZeroAddress, 1000, 5000, 5000, 0);
      const r = await upgrades.deployProxy(await routerFactory(), [await st.getAddress(), gov.address], {...ROUTER_UNSAFE, kind: "uups"});
      router = await ethers.getContractAt(
        ["function submit(address) payable returns (uint256)", "function setFeeController(address)",
         "function registerModule(bytes32,address,uint256)", "function setDefaultModule(bytes32)"],
        await r.getAddress());
      await st.addMinter(await router.getAddress());
      const beacon = await (await ethers.getContractFactory("MockBeaconDeposit")).deploy();
      const mod = await upgrades.deployProxy(await ethers.getContractFactory("ValidatorModule"),
        [await router.getAddress(), SOLO, gov.address, await beacon.getAddress()], {kind: "uups"});
      await router.setFeeController(await fc.getAddress());
      await router.registerModule(SOLO, await mod.getAddress(), 0);
      await router.setDefaultModule(SOLO);
      st = await ethers.getContractAt(["function totalPooledEther() view returns (uint256)", "function getTotalShares() view returns (uint256)", "function sharesOf(address) view returns (uint256)", "function balanceOf(address) view returns (uint256)"], await st.getAddress());
    });

    it("a first deposit below MIN_BOOTSTRAP (1e15) reverts", async () => {
      await expect(router.connect(user).submit(ZeroAddress, {value: E("0.0009")})).to.be.reverted;
      await expect(router.connect(user).submit(ZeroAddress, {value: 1n})).to.be.reverted;
    });

    it("the first mint carves 1e9 shares to 0xdEaD and the rate stays 1.0", async () => {
      await router.connect(user).submit(ZeroAddress, {value: E("1")});
      expect(await st.sharesOf(DEAD)).to.eq(1_000_000_000n);
      expect(await st.getTotalShares()).to.eq(E("1"));
      expect(await st.totalPooledEther()).to.eq(E("1"));
      expect(await st.sharesOf(user.address)).to.eq(E("1") - 1_000_000_000n);
      // second depositor mints at rate 1.0 and holds exactly what it paid
      await router.connect(user2).submit(ZeroAddress, {value: E("5")});
      expect(await st.balanceOf(user2.address)).to.eq(E("5"));
      expect(await st.sharesOf(DEAD)).to.eq(1_000_000_000n); // unchanged: carve-out happens once
    });

    it("the minimum first deposit (1e15) is accepted", async () => {
      await router.connect(user).submit(ZeroAddress, {value: E("0.001")});
      expect(await st.sharesOf(DEAD)).to.eq(1_000_000_000n);
    });
  });

  describe("3.2 referral catch", () => {
    let c: Ctx, mock: any;
    const sh = (a: string) => c.st.sharesOf(a);
    beforeEach(async () => {
      c = await setupAccounting();
      mock = await (await ethers.getContractFactory("MockRevertingReferralRegistry")).deploy();
      await c.fee.connect(c.gov).setReferralRegistry(await mock.getAddress());
      await c.fee.connect(c.gov).setFee(1000, 4000, 4000, 0); // 20% of the fee goes to referral
      await c.submit(c.a, E("32"));
      await c.deposit32(1);
      await c.report(1, E("32"), 0n);
    });

    for (const viewReverts of [false, true]) {
      it(`gain report succeeds when depositReferralFeeShares reverts (totalReferredEth reverts: ${viewReverts})`, async () => {
        if (viewReverts) await mock.setViewReverts(true);
        const mockAddr = await mock.getAddress();
        const feeCtrl: any = await ethers.getContractAt(["function getRecipients() view returns (address,address,address)"], (await deployments.get("FeeController")).address);
        const [treasury, operator] = await feeCtrl.getRecipients();
        const total0 = await c.st.getTotalShares();
        const t0 = await sh(treasury), o0 = await sh(operator);
        await c.report(1, E("32.3"), 0n); // 0.3 ETH CL gain: must not revert
        const minted = (await c.st.getTotalShares()) - total0;
        expect(minted, "fee shares were minted").to.be.gt(0n);
        expect(await sh(mockAddr), "no shares stranded at the failing registry").to.eq(0n);
        const toTreasury = (await sh(treasury)) - t0;
        const toOperator = (await sh(operator)) - o0;
        expect(toTreasury + toOperator, "every fee share is at treasury or operator").to.eq(minted);
        expect(toOperator, "operator split unchanged").to.be.gt(0n);
        expect(toTreasury, "treasury also receives the referral part (60% vs 40%)").to.be.gt(toOperator);
        await c.assertI1();
      });
    }
  });
});
