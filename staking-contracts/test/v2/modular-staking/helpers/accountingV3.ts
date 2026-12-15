/**
 * Shared setup for the V3 accounting acceptance specs (spec-accounting-v2). Frozen before the fix.
 * Contracts are bound through human-readable ABI fragments so the specs type-check and run
 * independently of typechain output (the new functions do not exist in it yet).
 *
 * Assumptions (see the report): refTimestamp == block.timestamp of the report is accepted; a
 * cumulativeReceived that counts ALL ETH sent to the module (exits, skims, donations) is "truthful";
 * the keeper role used for finalize is the GUARDIAN-holding timelock (spec: FINALIZER or GUARDIAN).
 */
import {deployments, ethers, network} from "hardhat";
import {parseEther as E, ZeroAddress} from "ethers";

export const h = (s: string) => ethers.keccak256(ethers.toUtf8Bytes(s));

export const VM_ABI = [
  "function MODULE_ID() view returns (bytes32)",
  "function bufferedEther() view returns (uint256)",
  "function beaconBalance() view returns (uint256)",
  "function beaconValidators() view returns (uint256)",
  "function depositedValidatorCount() view returns (uint256)",
  "function totalEth() view returns (uint256)",
  "function approvePubkey(bytes)",
  "function depositToBeaconChain(bytes,bytes,bytes,bytes32)",
  "function setOperatorRegistry(address)",
  "function grantRole(bytes32,address)",
  "function absorb() returns (uint256)",
  "function reportBeacon(uint256,uint256,uint256,uint256)",
  "function fundWithdrawals(uint256) returns (uint256)",
  "function setWithdrawalQueue(address)",
  "function writeOffMissingDeposits(uint256)",
];
export const ROUTER_ABI = [
  "function submit(address) payable returns (uint256)",
  "function moduleBeaconBalance(bytes32) view returns (uint256)",
  "function setMaxDeltaBps(uint256)",
  "function setLossOverride(bytes32 moduleId,uint256 maxLoss,uint256 duration)",
  "function setGainOverride(bytes32 moduleId,uint256 maxGain,uint256 duration)",
  "function minValidatorReportRefTime() view returns (uint256)",
  "function setFeeController(address)",
];
export const QUEUE_ABI = [
  "function requestWithdrawals(uint256[],address) returns (uint256[])",
  "function finalize(uint256)",
  "function claimWithdrawal(uint256,address)",
  "function receiveFunding() payable",
  "function setFunder(address,bool)",
  "function setAccountingSyncer(address)",
  "function recoverEth(address,uint256)",
  "function fundedEther() view returns (uint256)",
  "function lockedEther() view returns (uint256)",
  "function unfundedPending() view returns (uint256)",
  "function lastFinalizedRequestId() view returns (uint256)",
  "function nextRequestId() view returns (uint256)",
  "function getRequestStatus(uint256) view returns (bool,bool,uint256)",
];
export const ST_ABI = [
  "function totalPooledEther() view returns (uint256)",
  "function getTotalShares() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function sharesOf(address) view returns (uint256)",
];

export const DEAD = "0x000000000000000000000000000000000000dEaD";
export const TOL = 10n; // wei, rounding allowance in the pool's favour

export interface Ctx {
  router: any; st: any; vm: any; queue: any; fee: any; tl: any;
  gov: any; a: any; b: any; oracle: any; op: any; recipient: any; donor: any; stranger: any;
  moduleId: string; creds: string; vmAddr: string; queueAddr: string; routerAddr: string;
  seedPooled: bigint; // pooled ETH right after setup (seed deposit)
  submit(user: any, eth: bigint, ref?: string): Promise<void>;
  deposit32(n: number, creds?: string): Promise<void>;
  addEth(addr: string, amt: bigint): Promise<void>;
  report(appeared: number | bigint, cl: bigint, cum: bigint): Promise<bigint>;
  pooled(): Promise<bigint>;
  assertI1(): Promise<void>;
  nextTs(): Promise<number>;
  at(name: string, abi: any, addr: string): any;
}

export async function setupAccounting(): Promise<Ctx> {
  await deployments.fixture(["modular-staking"]);
  const signers = await ethers.getSigners();
  const [, , a, b, oracle, op, seeder, recipient, donor, stranger] = signers;
  const get = async (n: string) => (await deployments.get(n)).address;
  const routerAddr = await get("StakingRouter");
  const vmAddr = await get("ValidatorModule");
  const queueAddr = await get("WithdrawalQueueV2");
  const tlAddr = await get("GovernanceTimelock");
  const router: any = await ethers.getContractAt(ROUTER_ABI, routerAddr);
  const vm: any = await ethers.getContractAt(VM_ABI, vmAddr);
  const queue: any = await ethers.getContractAt(QUEUE_ABI, queueAddr);
  const st: any = await ethers.getContractAt(ST_ABI, await get("StToken"));
  const fee: any = await ethers.getContractAt(
    ["function setFee(uint16,uint16,uint16,uint16)", "function setReferralRegistry(address)", "function referralRegistry() view returns (address)"],
    await get("FeeController"),
  );

  await network.provider.send("hardhat_impersonateAccount", [tlAddr]);
  await network.provider.send("hardhat_setBalance", [tlAddr, "0x3635C9ADC5DEA00000"]);
  const gov = await ethers.getSigner(tlAddr);

  await vm.connect(gov).grantRole(h("ORACLE"), oracle.address);
  await vm.connect(gov).grantRole(h("NODE_OPERATOR"), op.address);
  await vm.connect(gov).setOperatorRegistry(ZeroAddress); // test-only: skip SGT bond setup
  await router.connect(gov).setMaxDeltaBps(1000);
  // Stage 3.3 wiring, done here so the specs do not depend on deploy scripts. Idempotent.
  await queue.connect(gov).setAccountingSyncer(routerAddr);
  try {
    // spec leaves open whether the queue reads the router from `setRouter` or from the syncer
    const q2: any = await ethers.getContractAt(["function setRouter(address)"], queueAddr);
    await q2.connect(gov).setRouter(routerAddr);
  } catch (_) { /* syncer-only variant */ }
  await queue.connect(gov).setFunder(vmAddr, true);
  await vm.connect(gov).setWithdrawalQueue(queueAddr);

  const moduleId = await vm.MODULE_ID();
  const creds = "0x01" + "00".repeat(11) + vmAddr.slice(2).toLowerCase(); // derived WC (spec 1.1)

  const ctx: Ctx = {
    router, st, vm, queue, fee, tl: tlAddr, gov, a, b, oracle, op, recipient, donor, stranger,
    moduleId, creds, vmAddr, queueAddr, routerAddr, seedPooled: 0n,
    at: (_n, abi, addr) => new ethers.Contract(addr, abi, ethers.provider),
    async submit(user, eth, ref = ZeroAddress) {
      await router.connect(user).submit(ref, {value: eth});
    },
    async deposit32(n, c = creds) {
      for (let i = 0; i < n; i++) {
        const pk = ethers.hexlify(ethers.randomBytes(48));
        await vm.connect(gov).approvePubkey(pk);
        await vm.connect(op).depositToBeaconChain(pk, c, ethers.hexlify(ethers.randomBytes(96)), ethers.hexlify(ethers.randomBytes(32)));
      }
    },
    async addEth(addr, amt) {
      const bal = await ethers.provider.getBalance(addr);
      await network.provider.send("hardhat_setBalance", [addr, "0x" + (bal + amt).toString(16)]);
    },
    async nextTs() {
      const blk = await ethers.provider.getBlock("latest");
      return blk!.timestamp + 10;
    },
    /** Oracle report at a fresh timestamp used as the reference slot. Returns that timestamp. */
    async report(appeared, cl, cum) {
      const ts = await ctx.nextTs();
      await network.provider.send("evm_setNextBlockTimestamp", [ts]);
      await vm.connect(oracle).reportBeacon(appeared, cl, cum, ts);
      return BigInt(ts);
    },
    pooled: () => st.totalPooledEther(),
    async assertI1() {
      const {expect} = await import("chai");
      const lhs = await st.totalPooledEther();
      const rhs = (await vm.bufferedEther()) + (await router.moduleBeaconBalance(moduleId)) + (await queue.fundedEther());
      const d = lhs > rhs ? lhs - rhs : rhs - lhs;
      expect(d <= TOL, `I1: pooled ${lhs} vs buffered+baseline+funded ${rhs}`).to.eq(true);
    },
  };
  // seed the router so exact 1:1 maths hold before and after stage 3 (dead shares); skip if already seeded
  if ((await st.getTotalShares()) === 0n) await router.connect(seeder).submit(ZeroAddress, {value: E("1")});
  ctx.seedPooled = await st.totalPooledEther();
  return ctx;
}
