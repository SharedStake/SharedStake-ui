/**
 * Review findings R-01..R-04 reproduction & regression tests for V3 modular-staking accounting.
 */
import {ethers, network, upgrades} from "hardhat";
import {expect} from "chai";
import {parseEther as E, ZeroAddress} from "ethers";
import {Ctx, setupAccounting, h} from "./helpers/accountingV3";
import {routerFactory, ROUTER_UNSAFE} from "./helpers/routerFactory";

describe("V3 accounting review findings (R-01..R-04)", function () {
  this.timeout(600_000);

  it("R-01: reportBeacon(0,0,donation,t) before any shares exist must not credit donation or brick deposits", async () => {
    const [gov, , user, donor, oracle] = await ethers.getSigners();
    const SOLO = h("SOLO_R01");

    const st = await (await ethers.getContractFactory("StToken")).deploy();
    const router = await upgrades.deployProxy(
      await routerFactory(),
      [await st.getAddress(), gov.address],
      {...ROUTER_UNSAFE, kind: "uups"},
    );
    await st.addMinter(await router.getAddress());

    const beacon = await (await ethers.getContractFactory("MockBeaconDeposit")).deploy();
    const vm = await upgrades.deployProxy(
      await ethers.getContractFactory("ValidatorModule"),
      [await router.getAddress(), SOLO, gov.address, await beacon.getAddress()],
      {kind: "uups"},
    );
    await router.connect(gov).registerModule(SOLO, await vm.getAddress(), 0);
    await router.connect(gov).setDefaultModule(SOLO);
    await vm.connect(gov).grantRole(h("ORACLE"), oracle.address);

    // Pre-deposit donation to the validator module while totalShares == 0.
    const vmAddr = await vm.getAddress();
    await donor.sendTransaction({to: vmAddr, value: E("1")});

    // Even a covering gain override cannot book CL value before bootstrap.
    await router.connect(gov).setGainOverride(SOLO, E("2"), 86400);
    await network.provider.send("hardhat_impersonateAccount", [vmAddr]);
    const moduleBalance = await ethers.provider.getBalance(vmAddr);
    await network.provider.send("hardhat_setBalance", [vmAddr, "0x56BC75E2D63100000"]);
    const moduleSigner = await ethers.getSigner(vmAddr);
    const ref = (await ethers.provider.getBlock("latest"))!.timestamp;
    await expect(router.connect(moduleSigner).reportModuleBeaconBalance(SOLO, E("1"), E("1"), ref))
      .to.be.revertedWithCustomError(router, "BeaconBaselineNotInitialized");
    await network.provider.send("hardhat_stopImpersonatingAccount", [vmAddr]);
    await network.provider.send("hardhat_setBalance", [vmAddr, ethers.toQuantity(moduleBalance)]);

    const ts1 = (await ethers.provider.getBlock("latest"))!.timestamp;
    await vm.connect(oracle).reportBeacon(0, 0, E("1"), ts1);

    // Carry must remain uncredited at the module so totalPooledEther stays 0 while totalShares == 0.
    expect(await st.getTotalShares()).to.eq(0n);
    expect(await st.totalPooledEther()).to.eq(0n);
    expect(await vm.uncreditedEther()).to.eq(E("1"));
    expect(await vm.bufferedEther()).to.eq(0n);

    // Deposits must not compute 0 shares and revert.
    await router.connect(user).submit(ZeroAddress, {value: E("1")});
    expect(await st.getTotalShares()).to.eq(E("1"));
    expect(await st.totalPooledEther()).to.eq(E("1"));

    // Once shares exist, a subsequent report credits the uncredited carry.
    await network.provider.send("evm_increaseTime", [10]);
    await network.provider.send("evm_mine", []);
    const ts2 = (await ethers.provider.getBlock("latest"))!.timestamp;
    await vm.connect(oracle).reportBeacon(0, 0, E("1"), ts2);
    expect(await vm.uncreditedEther()).to.eq(0n);
    expect(await vm.bufferedEther()).to.eq(E("2"));
    expect(await st.totalPooledEther()).to.eq(E("2"));
  });

  describe("R-02: cumulative appeared count after exits must not trigger adapter BalanceDriftTooHigh", () => {
    async function deployAdapterHarness(useQuorum: boolean) {
      const [gov, , user, oracle, op, sub1, sub2] = await ethers.getSigners();
      const SOLO = h("SOLO_R02");

      const st = await (await ethers.getContractFactory("StToken")).deploy();
      const router = await upgrades.deployProxy(
        await routerFactory(),
        [await st.getAddress(), gov.address],
        {...ROUTER_UNSAFE, kind: "uups"},
      );
      await st.addMinter(await router.getAddress());

      const beacon = await (await ethers.getContractFactory("MockBeaconDeposit")).deploy();
      const vm = await upgrades.deployProxy(
        await ethers.getContractFactory("ValidatorModule"),
        [await router.getAddress(), SOLO, gov.address, await beacon.getAddress()],
        {kind: "uups"},
      );
      await router.connect(gov).registerModule(SOLO, await vm.getAddress(), 0);
      await router.connect(gov).setDefaultModule(SOLO);
      await vm.connect(gov).grantRole(h("NODE_OPERATOR"), op.address);
      await vm.connect(gov).setOperatorRegistry(ZeroAddress);

      const vmAddr = await vm.getAddress();
      let adapter: any;
      if (useQuorum) {
        adapter = await (await ethers.getContractFactory("QuorumOracleAdapter")).deploy(vmAddr, gov.address, 2);
        await adapter.connect(gov).addSubmitter(sub1.address);
        await adapter.connect(gov).addSubmitter(sub2.address);
      } else {
        adapter = await (await ethers.getContractFactory("OracleAdapter")).deploy(vmAddr, gov.address);
        await adapter.connect(gov).addSubmitter(oracle.address);
      }
      await vm.connect(gov).grantRole(h("ORACLE"), await adapter.getAddress());

      // Fund 11 validators (352 ETH) and push all 11 deposits to beacon.
      await router.connect(user).submit(ZeroAddress, {value: E("352")});
      const creds = "0x01" + "00".repeat(11) + vmAddr.slice(2).toLowerCase();
      for (let i = 0; i < 11; i++) {
        const pk = ethers.hexlify(ethers.randomBytes(48));
        await vm.connect(gov).approvePubkey(pk);
        await vm
          .connect(op)
          .depositToBeaconChain(pk, creds, ethers.hexlify(ethers.randomBytes(96)), ethers.hexlify(ethers.randomBytes(32)));
      }

      // 9 validators exit -> 288 ETH arrives at module; 10 appeared, 1 still in-flight (32 ETH CL + 32 ETH transient).
      await network.provider.send("hardhat_setBalance", [
        vmAddr,
        "0x" + (E("288") + (await ethers.provider.getBalance(vmAddr))).toString(16),
      ]);

      return {gov, oracle, sub1, sub2, router, st, vm, adapter, SOLO};
    }

    it("OracleAdapter accepts new validator appearing after exits and keeps tuple/module bounds", async () => {
      const {oracle, router, vm, adapter, SOLO} = await deployAdapterHarness(false);

      await network.provider.send("evm_increaseTime", [3600]);
      await network.provider.send("evm_mine", []);
      const ts1 = (await ethers.provider.getBlock("latest"))!.timestamp - 30;
      await adapter.connect(oracle).submitReport(10, E("32"), E("288"), ts1);

      // 11th validator appears: (11, 64 ETH, 288 ETH). Avg jumps 3.2 -> 5.818 ETH (8181 bps), net delta = 0.
      await network.provider.send("evm_increaseTime", [3600]);
      await network.provider.send("evm_mine", []);
      const ts2 = (await ethers.provider.getBlock("latest"))!.timestamp - 30;
      await adapter.connect(oracle).submitReport(11, E("64"), E("288"), ts2);

      expect(await vm.beaconValidators()).to.eq(11n);
      expect(await vm.beaconBalance()).to.eq(E("64"));
      expect(await router.moduleBeaconBalance(SOLO)).to.eq(E("64"));

      // Absolute bounds still enforced: non-monotonic appeared reverts, >48 ETH/validator reverts, >2048 ETH/validator reverts.
      await network.provider.send("evm_increaseTime", [3600]);
      await network.provider.send("evm_mine", []);
      const ts3 = (await ethers.provider.getBlock("latest"))!.timestamp - 30;
      await expect(adapter.connect(oracle).submitReport(10, E("64"), E("288"), ts3)).to.be.revertedWithCustomError(
        vm,
        "BeaconValidatorCountNotMonotonic",
      );
      await expect(adapter.connect(oracle).submitReport(11, E("529"), E("288"), ts3)).to.be.revertedWithCustomError(
        vm,
        "BeaconBalanceSanityFailed",
      );
      await expect(adapter.connect(oracle).submitReport(11, E("22529"), E("288"), ts3)).to.be.revertedWithCustomError(
        adapter,
        "InvalidBeaconReportTuple",
      );
    });

    it("QuorumOracleAdapter accepts new validator appearing after exits (10 appeared, 9 exited -> 11th appears)", async () => {
      const {sub1, sub2, router, vm, adapter, SOLO} = await deployAdapterHarness(true);

      await network.provider.send("evm_increaseTime", [3600]);
      await network.provider.send("evm_mine", []);
      const ts1 = (await ethers.provider.getBlock("latest"))!.timestamp - 30;
      await adapter.connect(sub1).submitReport(10, E("32"), E("288"), ts1);
      await adapter.connect(sub2).submitReport(10, E("32"), E("288"), ts1);

      await network.provider.send("evm_increaseTime", [3600]);
      await network.provider.send("evm_mine", []);
      const ts2 = (await ethers.provider.getBlock("latest"))!.timestamp - 30;
      await adapter.connect(sub1).submitReport(11, E("64"), E("288"), ts2);
      await adapter.connect(sub2).submitReport(11, E("64"), E("288"), ts2);

      expect(await vm.beaconValidators()).to.eq(11n);
      expect(await vm.beaconBalance()).to.eq(E("64"));
      expect(await router.moduleBeaconBalance(SOLO)).to.eq(E("64"));
    });
  });

  it("R-03: written-off validator appearing later uses bounded, single-use, expiring GOV gain override", async () => {
    const c: Ctx = await setupAccounting();
    const routerFull = await ethers.getContractAt("StakingRouter", c.routerAddr);

    await c.submit(c.a, E("96"));
    await c.deposit32(3);
    await c.report(1, E("32"), 0n);

    // Book a 64 ETH write-off loss for the two missing deposits (GUARDIAN loss override).
    await c.vm.connect(c.gov).writeOffMissingDeposits(2);
    await c.router.connect(c.gov).setLossOverride(c.moduleId, E("64"), 86400);
    await c.report(1, E("32"), 0n);
    expect(await c.router.moduleBeaconBalance(c.moduleId)).to.eq(E("32"));

    // Written-off validator #2 appears later: +32 ETH CL-only gain (> 10% maxDeltaBps).
    // 1. Without an override, ordinary A8 protection reverts.
    await expect(c.report(2, E("64"), 0n)).to.be.revertedWithCustomError(routerFull, "BeaconReportSanityFailed");

    // 2. Undersized gain override (maxGain < gain) reverts.
    await c.router.connect(c.gov).setGainOverride(c.moduleId, E("31"), 86400);
    await expect(c.report(2, E("64"), 0n)).to.be.revertedWithCustomError(routerFull, "BeaconReportSanityFailed");

    // 3. Expired gain override reverts.
    await c.router.connect(c.gov).setGainOverride(c.moduleId, E("32"), 5);
    await network.provider.send("evm_increaseTime", [10]);
    await network.provider.send("evm_mine", []);
    await expect(c.report(2, E("64"), 0n)).to.be.revertedWithCustomError(routerFull, "BeaconReportSanityFailed");

    // 4. Live gain override covering the gain succeeds, emits GainOverrideConsumed, and clears the override.
    await c.router.connect(c.gov).setGainOverride(c.moduleId, E("32"), 86400);
    const ts = await c.nextTs();
    await network.provider.send("evm_setNextBlockTimestamp", [ts]);
    await expect(c.vm.connect(c.oracle).reportBeacon(2, E("64"), 0n, ts))
      .to.emit(routerFull, "GainOverrideConsumed")
      .withArgs(c.moduleId, E("32"));

    expect(await c.router.moduleBeaconBalance(c.moduleId)).to.eq(E("64"));
    expect(await c.vm.beaconValidators()).to.eq(2n);
    const [maxAmount, expiry] = await routerFull.gainOverride(c.moduleId);
    expect(maxAmount).to.eq(0n);
    expect(expiry).to.eq(0n);

    // 5. Single-use: written-off validator #3 appearing next without a fresh override reverts.
    await expect(c.report(3, E("96"), 0n)).to.be.revertedWithCustomError(routerFull, "BeaconReportSanityFailed");

    // 6. Ordinary A8 carry still works when gain > cap is covered by creditable ETH (no override needed).
    await c.router.connect(c.gov).setMaxDeltaBps(100); // 1% of 64 ETH = 0.64 ETH
    await c.addEth(c.vmAddr, E("2"));
    const pooledBefore = await c.pooled();
    await c.report(2, E("64"), E("2"));
    expect(await c.pooled()).to.eq(pooledBefore + E("0.64"));
    await c.assertI1();
  });

  describe("R-03: recovery after a full write-off", () => {
    async function writtenOff() {
      const c = await setupAccounting();
      await c.submit(c.a, E("32"));
      await c.deposit32(1);
      await c.vm.connect(c.gov).writeOffMissingDeposits(1);
      await c.router.connect(c.gov).setLossOverride(c.moduleId, E("32"), 86400);
      await c.report(0, 0n, 0n);
      expect(await c.router.moduleBeaconBalance(c.moduleId)).to.eq(0n);
      return c;
    }

    it("books recovery with a covering GOV gain override and consumes it", async () => {
      const c = await writtenOff();
      const r = await ethers.getContractAt("StakingRouter", c.routerAddr);
      await c.router.connect(c.gov).setGainOverride(c.moduleId, E("32"), 86400);
      const before = await c.pooled();
      const ts = await c.nextTs();
      await network.provider.send("evm_setNextBlockTimestamp", [ts]);
      await expect(c.vm.connect(c.oracle).reportBeacon(1, E("32"), 0n, ts))
        .to.emit(r, "GainOverrideConsumed").withArgs(c.moduleId, E("32"));
      expect(await c.pooled()).to.eq(before + E("32"));
      expect(await c.router.moduleBeaconBalance(c.moduleId)).to.eq(E("32"));
      expect((await r.gainOverride(c.moduleId)).maxAmount).to.eq(0n);
      await c.assertI1();
    });

    it("rejects recovery without an override", async () => {
      const c = await writtenOff();
      const r = await ethers.getContractAt("StakingRouter", c.routerAddr);
      await expect(c.report(1, E("32"), 0n)).to.be.revertedWithCustomError(r, "BeaconBaselineNotInitialized");
    });

    it("rejects recovery with an undersized or expired gain override", async () => {
      const c = await writtenOff();
      const r = await ethers.getContractAt("StakingRouter", c.routerAddr);
      await c.router.connect(c.gov).setGainOverride(c.moduleId, E("31"), 86400);
      await expect(c.report(1, E("32"), 0n)).to.be.revertedWithCustomError(r, "BeaconBaselineNotInitialized");
      await c.router.connect(c.gov).setGainOverride(c.moduleId, E("32"), 5);
      await network.provider.send("evm_increaseTime", [10]);
      await network.provider.send("evm_mine", []);
      await expect(c.report(1, E("32"), 0n)).to.be.revertedWithCustomError(r, "BeaconBaselineNotInitialized");
    });

    it("rejects recovery with only a GUARDIAN loss override and keeps it live", async () => {
      const c = await writtenOff();
      const r = await ethers.getContractAt("StakingRouter", c.routerAddr);
      const guardian = c.b;
      expect(await r.hasRole(h("GUARDIAN"), guardian.address)).to.eq(true);
      expect(await r.hasRole(h("GOV"), guardian.address)).to.eq(false);
      const tx = await c.router.connect(guardian).setLossOverride(c.moduleId, E("32"), 86400);
      const now = (await tx.getBlock())!.timestamp;
      await expect(c.report(1, E("32"), 0n)).to.be.revertedWithCustomError(r, "BeaconBaselineNotInitialized");
      expect(await r.lossOverride(c.moduleId)).to.deep.equal([E("32"), BigInt(now + 86400)]);
    });

    it("an override must cover the CL recovery; absorbed ETH is credited only within it", async () => {
      const c = await writtenOff();
      const r = await ethers.getContractAt("StakingRouter", c.routerAddr);
      const vm = await ethers.getContractAt("ValidatorModule", c.vmAddr);
      await c.donor.sendTransaction({to: c.vmAddr, value: E("1")});
      await c.router.connect(c.gov).setGainOverride(c.moduleId, E("31"), 86400); // below the CL recovery
      await expect(c.report(1, E("32"), E("1"))).to.be.revertedWithCustomError(r, "BeaconBaselineNotInitialized");

      const snap = await network.provider.send("evm_snapshot", []);
      await c.router.connect(c.gov).setGainOverride(c.moduleId, E("32"), 86400); // covers CL only
      let before = await c.pooled();
      let ts = await c.nextTs();
      await network.provider.send("evm_setNextBlockTimestamp", [ts]);
      await expect(c.vm.connect(c.oracle).reportBeacon(1, E("32"), E("1"), ts))
        .to.emit(r, "GainOverrideConsumed").withArgs(c.moduleId, E("32"));
      expect(await c.pooled()).to.eq(before + E("32"));
      expect(await vm.uncreditedEther()).to.eq(E("1")); // deferred, not lost
      await c.assertI1();
      await network.provider.send("evm_revert", [snap]);

      await c.router.connect(c.gov).setGainOverride(c.moduleId, E("33"), 86400); // CL + absorbed
      before = await c.pooled();
      ts = await c.nextTs();
      await network.provider.send("evm_setNextBlockTimestamp", [ts]);
      await expect(c.vm.connect(c.oracle).reportBeacon(1, E("32"), E("1"), ts))
        .to.emit(r, "GainOverrideConsumed").withArgs(c.moduleId, E("33"));
      expect(await c.pooled()).to.eq(before + E("33"));
      expect(await vm.uncreditedEther()).to.eq(0n);
      await c.assertI1();
    });

    it("absorbed-ETH-only credit at a zero baseline leaves a live gain override untouched", async () => {
      const c = await writtenOff();
      const r = await ethers.getContractAt("StakingRouter", c.routerAddr);
      const tx = await c.router.connect(c.gov).setGainOverride(c.moduleId, E("32"), 86400);
      const now = (await tx.getBlock())!.timestamp;
      await c.donor.sendTransaction({to: c.vmAddr, value: E("1")});
      const before = await c.pooled();
      const ts = await c.nextTs();
      await network.provider.send("evm_setNextBlockTimestamp", [ts]);
      await expect(c.vm.connect(c.oracle).reportBeacon(0, 0n, E("1"), ts)).to.not.emit(r, "GainOverrideConsumed");
      expect(await c.pooled()).to.eq(before + E("1"));
      expect(await r.gainOverride(c.moduleId)).to.deep.equal([E("32"), BigInt(now + 86400)]);
      expect(await c.router.moduleBeaconBalance(c.moduleId)).to.eq(0n);
    });
  });

  it("R-04: GOV can set/clear WithdrawalQueueV2 pauseFlags and GUARDIAN can only set when roles are separate", async () => {
    const c: Ctx = await setupAccounting();
    const q: any = await ethers.getContractAt(
      [
        "function setPauseFlags(uint256)",
        "function grantRole(bytes32,address)",
        "function revokeRole(bytes32,address)",
        "function hasRole(bytes32,address) view returns (bool)",
        "function pauseFlags() view returns (uint256)",
      ],
      c.queueAddr,
    );

    const guardian = c.stranger;
    const outsider = c.a;
    await q.connect(c.gov).grantRole(h("GUARDIAN"), guardian.address);
    await q.connect(c.gov).revokeRole(h("GUARDIAN"), c.gov.address);
    expect(await q.hasRole(h("GUARDIAN"), c.gov.address)).to.eq(false);
    expect(await q.hasRole(h("GOV"), guardian.address)).to.eq(false);

    // Outsider cannot set or clear.
    await expect(q.connect(outsider).setPauseFlags(1n)).to.be.reverted;

    // GUARDIAN sets pause flag and can set additional bits without clearing.
    await q.connect(guardian).setPauseFlags(1n);
    expect(await q.pauseFlags()).to.eq(1n);
    await q.connect(guardian).setPauseFlags(3n);
    expect(await q.pauseFlags()).to.eq(3n);

    // GUARDIAN cannot clear any bit.
    await expect(q.connect(guardian).setPauseFlags(1n)).to.be.reverted;
    await expect(q.connect(guardian).setPauseFlags(0n)).to.be.reverted;

    // GOV (without GUARDIAN role) can clear and also set pause flags.
    await q.connect(c.gov).setPauseFlags(0n);
    expect(await q.pauseFlags()).to.eq(0n);
    await q.connect(c.gov).setPauseFlags(1n);
    expect(await q.pauseFlags()).to.eq(1n);
    await q.connect(c.gov).setPauseFlags(0n);
    expect(await q.pauseFlags()).to.eq(0n);
  });
  describe("pins from the 12-01 fix-diff review (gaps with no mutant)", () => {
    const OVR_ABI = [
      "function lossOverride(bytes32) view returns (uint256 maxAmount, uint256 expiry)",
      "function gainOverride(bytes32) view returns (uint256 maxAmount, uint256 expiry)",
      "function setLossOverride(bytes32 moduleId,uint256 maxLoss,uint256 duration)",
      "function setGainOverride(bytes32 moduleId,uint256 maxGain,uint256 duration)",
      "event GainOverrideSet(bytes32 indexed moduleId, uint256 maxGain, uint256 expiry)",
      "event LossOverrideConsumed(bytes32 indexed moduleId, uint256 loss)",
      "event GainOverrideConsumed(bytes32 indexed moduleId, uint256 gain)",
    ];

    it("another module's override cannot authorize over-cap gains or losses", async () => {
      const c: Ctx = await setupAccounting();
      const router = await ethers.getContractAt("StakingRouter", c.routerAddr);
      const moduleA = h("OVERRIDE_MODULE_A");
      const beacon = await (await ethers.getContractFactory("MockBeaconDeposit")).deploy();
      const vmA = await upgrades.deployProxy(await ethers.getContractFactory("ValidatorModule"),
        [c.routerAddr, moduleA, c.gov.address, await beacon.getAddress()], {kind: "uups"});
      await router.connect(c.gov).setModuleCodeHashAllowed(await vmA.moduleType(), await vmA.implementationCodeHash(), true);
      await router.connect(c.gov).registerModule(moduleA, await vmA.getAddress(), 0);
      await c.submit(c.a, E("64"));
      await c.deposit32(2);
      await c.report(2, E("64"), 0n);
      const lossTx = await router.connect(c.gov).setLossOverride(moduleA, E("32"), 86400);
      let expiry = (await lossTx.getBlock())!.timestamp + 86400;
      await expect(c.report(2, E("80"), 0n)).to.be.revertedWithCustomError(router, "BeaconReportSanityFailed");
      expect(await router.lossOverride(moduleA)).to.deep.equal([E("32"), BigInt(expiry)]);
      await expect(c.report(2, E("32"), 0n)).to.be.revertedWithCustomError(router, "NetLossExceedsCap");
      expect(await router.lossOverride(moduleA)).to.deep.equal([E("32"), BigInt(expiry)]);
      // GOV gain override on the other module: same scope check for the gain side.
      const gainTx = await router.connect(c.gov).setGainOverride(moduleA, E("32"), 86400);
      expiry = (await gainTx.getBlock())!.timestamp + 86400;
      await expect(c.report(2, E("80"), 0n)).to.be.revertedWithCustomError(router, "BeaconReportSanityFailed");
      expect(await router.gainOverride(moduleA)).to.deep.equal([E("32"), BigInt(expiry)]);
      await expect(c.report(2, E("32"), 0n)).to.be.revertedWithCustomError(router, "NetLossExceedsCap");
      expect(await router.gainOverride(moduleA)).to.deep.equal([E("32"), BigInt(expiry)]);
    });

    it("a live gain override is left untouched when receipts cover the excess (EL-only gain is capped and carried)", async () => {
      const c: Ctx = await setupAccounting();
      const r: any = await ethers.getContractAt(OVR_ABI, c.routerAddr);
      await c.submit(c.a, E("64"));
      await c.deposit32(2);
      await c.report(2, E("64"), 0n);
      await c.router.connect(c.gov).setMaxDeltaBps(100); // cap = 0.64 ETH on a 64 ETH baseline
      await r.connect(c.gov).setGainOverride(c.moduleId, E("100"), 86400);

      await c.addEth(c.vmAddr, E("2"));
      const before = await c.pooled();
      await c.report(2, E("64"), E("2"));
      expect(await c.pooled()).to.eq(before + E("0.64")); // capped, rest carried
      const [maxAmount] = await r.gainOverride(c.moduleId);
      expect(maxAmount).to.eq(E("100")); // not consumed
      await c.assertI1();
    });

    it("an override must cover the CL gain; the booked total stays within it, and repeating cumulative receipts credits nothing", async () => {
      const c: Ctx = await setupAccounting();
      const r: any = await ethers.getContractAt(OVR_ABI, c.routerAddr);
      const routerFull = await ethers.getContractAt("StakingRouter", c.routerAddr);
      await c.submit(c.a, E("64"));
      await c.deposit32(2);
      await c.report(2, E("64"), 0n);
      await c.router.connect(c.gov).setMaxDeltaBps(100);

      await c.addEth(c.vmAddr, E("1")); // EL receipt 1 + CL gain 3 = net gain 4
      await r.connect(c.gov).setGainOverride(c.moduleId, E("2.9"), 86400); // below the CL gain
      await expect(c.report(2, E("67"), E("1"))).to.be.revertedWithCustomError(routerFull, "BeaconReportSanityFailed");

      const snap = await network.provider.send("evm_snapshot", []);
      await r.connect(c.gov).setGainOverride(c.moduleId, E("3"), 86400); // covers CL only: books 3, defers 1
      const before3 = await c.pooled();
      const ts3 = await c.nextTs();
      await network.provider.send("evm_setNextBlockTimestamp", [ts3]);
      await expect(c.vm.connect(c.oracle).reportBeacon(2, E("67"), E("1"), ts3))
        .to.emit(routerFull, "GainOverrideConsumed")
        .withArgs(c.moduleId, E("3"));
      expect(await c.pooled()).to.eq(before3 + E("3"));
      const vmFull = await ethers.getContractAt("ValidatorModule", c.vmAddr);
      expect(await vmFull.uncreditedEther()).to.eq(E("1"));
      await network.provider.send("evm_revert", [snap]);

      await r.connect(c.gov).setGainOverride(c.moduleId, E("4"), 86400); // CL + EL: books 4
      const before = await c.pooled();
      const ts = await c.nextTs();
      await network.provider.send("evm_setNextBlockTimestamp", [ts]);
      await expect(c.vm.connect(c.oracle).reportBeacon(2, E("67"), E("1"), ts))
        .to.emit(routerFull, "GainOverrideConsumed")
        .withArgs(c.moduleId, E("4"));
      expect(await c.pooled()).to.eq(before + E("4"));

      await c.report(2, E("67"), E("1")); // same cumulative receipts again
      expect(await c.pooled()).to.eq(before + E("4"));
      await c.assertI1();
    });

    it("a gain between request and finalize does not raise the payout above the request-time cap", async () => {
      const c: Ctx = await setupAccounting();
      const base = c.seedPooled;
      await c.submit(c.a, E("50"));
      await c.submit(c.b, E("50") - base);
      await c.deposit32(1);
      await c.report(1, E("32"), 0n);
      const ids = await c.queue.connect(c.a).requestWithdrawals.staticCall([E("50")], c.a.address);
      await c.queue.connect(c.a).requestWithdrawals([E("50")], c.a.address);
      await c.report(1, E("33"), 0n); // +1 ETH CL gain (within the 10% cap), pooled 101
      expect(await c.pooled()).to.eq(E("101"));
      await c.vm.connect(c.stranger).fundWithdrawals(ethers.MaxUint256);
      await c.queue.connect(c.gov).finalize(ids[0]);
      const before = await ethers.provider.getBalance(c.recipient.address);
      await c.queue.connect(c.a).claimWithdrawal(ids[0], c.recipient.address);
      expect((await ethers.provider.getBalance(c.recipient.address)) - before).to.eq(E("50")); // not 50.5
      await c.assertI1();
    });

    it("after the full deploy no StakingCore, module or named account holds StToken MINTER", async () => {
      const c: Ctx = await setupAccounting();
      const {deployments: d, getNamedAccounts} = await import("hardhat");
      const st = await ethers.getContractAt("StToken", (await d.get("StToken")).address);
      const MINTER = await st.MINTER();
      const others = [(await d.get("StakingCore")).address, c.vmAddr, ...Object.values(await getNamedAccounts())];
      for (const a of others) expect(await st.hasRole(MINTER, a), a).to.eq(false);
      expect(await st.hasRole(MINTER, c.routerAddr)).to.eq(true);
    });

    it("credit follows the oracle's smaller cumulative figure, never the module's larger receipts", async () => {
      const c: Ctx = await setupAccounting();
      await c.submit(c.a, E("64"));
      await c.deposit32(2);
      await c.report(2, E("64"), 0n);
      await c.addEth(c.vmAddr, E("2")); // module really received 2 (absorbed at the next report)
      const p0 = await c.pooled();
      await c.report(2, E("64"), E("1")); // oracle attests only 1 so far
      expect(await c.pooled()).to.eq(p0 + E("1"));
      await c.report(2, E("64"), E("1")); // same cumulative figure: nothing more
      expect(await c.pooled()).to.eq(p0 + E("1"));
      await c.report(2, E("64"), E("2")); // oracle catches up: the remainder
      expect(await c.pooled()).to.eq(p0 + E("2"));
      await c.assertI1();
    });

    it("a report at the same reference time is rejected even when sent straight from the module", async () => {
      const c: Ctx = await setupAccounting();
      const routerFull = await ethers.getContractAt("StakingRouter", c.routerAddr);
      await c.submit(c.a, E("32"));
      await c.deposit32(1);
      const ts = await c.report(1, E("32"), 0n);
      const p0 = await c.pooled();
      await expect(c.vm.connect(c.oracle).reportBeacon(1, E("33"), 0n, ts)).to.be.revertedWithCustomError(
        routerFull,
        "InvalidReportRefTimestamp",
      );
      expect(await c.pooled()).to.eq(p0);
    });

    it("the queue request pause really blocks requests; GOV clearing restores them", async () => {
      const c: Ctx = await setupAccounting();
      const q: any = await ethers.getContractAt(
        ["function setPauseFlags(uint256)", "function grantRole(bytes32,address)", "function requestWithdrawals(uint256[],address) returns (uint256[])"],
        c.queueAddr,
      );
      const queueFull = await ethers.getContractAt("WithdrawalQueueV2", c.queueAddr);
      const guardian = c.stranger;
      await q.connect(c.gov).grantRole(h("GUARDIAN"), guardian.address);
      await c.submit(c.a, E("10"));

      await q.connect(guardian).setPauseFlags(1n); // PAUSE_REQUESTS
      await expect(q.connect(c.a).requestWithdrawals([E("1")], c.a.address)).to.be.revertedWithCustomError(queueFull, "Paused");
      await q.connect(c.gov).setPauseFlags(0n);
      await q.connect(c.a).requestWithdrawals([E("1")], c.a.address);
    });
  });

  describe("override direction and role separation (GOV gain vs GUARDIAN loss)", () => {
    it("a live GUARDIAN loss override does not authorise an over-cap gain and stays live", async () => {
      const c: Ctx = await setupAccounting();
      const routerFull = await ethers.getContractAt("StakingRouter", c.routerAddr);
      const guardian = c.b;
      expect(await routerFull.hasRole(h("GUARDIAN"), guardian.address)).to.eq(true);
      expect(await routerFull.hasRole(h("GOV"), guardian.address)).to.eq(false);

      await c.submit(c.a, E("64"));
      await c.deposit32(2);
      await c.report(2, E("64"), 0n);

      const tx = await routerFull.connect(guardian).setLossOverride(c.moduleId, E("32"), 86400);
      const now = (await tx.getBlock())!.timestamp;
      await expect(c.report(2, E("80"), 0n)).to.be.revertedWithCustomError(routerFull, "BeaconReportSanityFailed");
      expect(await routerFull.lossOverride(c.moduleId)).to.deep.equal([E("32"), BigInt(now + 86400)]);
    });

    it("a live GOV gain override does not authorise an over-cap loss (NetLossExceedsCap) and stays live", async () => {
      const c: Ctx = await setupAccounting();
      const routerFull = await ethers.getContractAt("StakingRouter", c.routerAddr);

      await c.submit(c.a, E("64"));
      await c.deposit32(2);
      await c.report(2, E("64"), 0n);

      const tx = await routerFull.connect(c.gov).setGainOverride(c.moduleId, E("32"), 86400);
      const now = (await tx.getBlock())!.timestamp;
      await expect(tx)
        .to.emit(routerFull, "GainOverrideSet")
        .withArgs(c.moduleId, E("32"), BigInt(now + 86400));

      await expect(c.report(2, E("32"), 0n)).to.be.revertedWithCustomError(routerFull, "NetLossExceedsCap");
      expect(await routerFull.gainOverride(c.moduleId)).to.deep.equal([E("32"), BigInt(now + 86400)]);
    });

    it("setGainOverride reverts for a GUARDIAN-only caller and for duration beyond 3 days", async () => {
      const c: Ctx = await setupAccounting();
      const routerFull = await ethers.getContractAt("StakingRouter", c.routerAddr);
      const guardian = c.b;
      expect(await routerFull.hasRole(h("GUARDIAN"), guardian.address)).to.eq(true);
      expect(await routerFull.hasRole(h("GOV"), guardian.address)).to.eq(false);

      await expect(routerFull.connect(guardian).setGainOverride(c.moduleId, E("32"), 86400)).to.be.reverted;
      await expect(routerFull.connect(c.stranger).setGainOverride(c.moduleId, E("32"), 86400)).to.be.reverted;
      await expect(routerFull.connect(c.gov).setGainOverride(c.moduleId, E("32"), 4 * 86400)).to.be.reverted;
    });

    it("GUARDIAN loss and GOV gain overrides sit in separate slots: neither overwrites the other", async () => {
      const c: Ctx = await setupAccounting();
      const routerFull = await ethers.getContractAt("StakingRouter", c.routerAddr);
      const gainTx = await routerFull.connect(c.gov).setGainOverride(c.moduleId, E("32"), 86400);
      const lossTx = await routerFull.connect(c.b).setLossOverride(c.moduleId, E("5"), 86400);
      const gainExpiry = BigInt((await gainTx.getBlock())!.timestamp + 86400);
      const lossExpiry = BigInt((await lossTx.getBlock())!.timestamp + 86400);
      expect(await routerFull.gainOverride(c.moduleId)).to.deep.equal([E("32"), gainExpiry]);
      expect(await routerFull.lossOverride(c.moduleId)).to.deep.equal([E("5"), lossExpiry]);
      await routerFull.connect(c.gov).setGainOverride(c.moduleId, E("33"), 86400);
      expect((await routerFull.lossOverride(c.moduleId)).maxAmount).to.eq(E("5"));
    });
  });
});
