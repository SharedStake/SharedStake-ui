import hre, {ethers} from "hardhat";
import {expect} from "chai";
import {parseEther} from "ethers";
import {SignerWithAddress} from "@nomicfoundation/hardhat-ethers/signers";
import {existsSync, readFileSync} from "fs";
import {join} from "path";
import Ship from "../../../utils/ship";
import deployQueue from "../../../deploy/023_oldVeth2WithdrawalQueue";
import handover from "../../../deploy/015_governanceHandover";

describe("OldVeth2WithdrawalQueue", () => {
  let deployer: SignerWithAddress,
    gov: SignerWithAddress,
    guardian: SignerWithAddress,
    alice: SignerWithAddress,
    bob: SignerWithAddress;

  let vEth2: any, queue: any;

  const REDEMPTION_RATE = parseEther("1.1");
  const GUARDIAN_ROLE = ethers.keccak256(ethers.toUtf8Bytes("GUARDIAN"));
  const FINALIZER_ROLE = ethers.keccak256(ethers.toUtf8Bytes("FINALIZER"));
  const SINK = "0x000000000000000000000000000000000000dEaD";

  async function deployFresh() {
    [deployer, gov, guardian, alice, bob] = await ethers.getSigners();

    const MockERC20 = await ethers.getContractFactory("MockERC20");
    vEth2 = await MockERC20.deploy("Mock old vEth2", "mvETH2");

    const OldVeth2WithdrawalQueue = await ethers.getContractFactory("OldVeth2WithdrawalQueue");
    queue = await OldVeth2WithdrawalQueue.deploy(vEth2.target, REDEMPTION_RATE, gov.address);
    await queue.connect(gov).grantRole(GUARDIAN_ROLE, guardian.address);
    if (await queue.paused(await queue.PAUSE_REQUESTS())) {
      await queue.connect(gov).setPaused(await queue.PAUSE_REQUESTS(), false);
    }

    await vEth2.mint(alice.address, parseEther("20"));
    await vEth2.mint(bob.address, parseEther("20"));
    await vEth2.connect(alice).approve(queue.target, parseEther("20"));
    await vEth2.connect(bob).approve(queue.target, parseEther("20"));
  }

  beforeEach(deployFresh);

  describe("review regressions", () => {
    async function withEnv(values: Record<string, string>, run: () => Promise<void>) {
      const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
      Object.assign(process.env, values);
      try {
        await run();
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    }

    it("Q3 aborts non-local deployment unless the token minter verifiably reports paused", async () => {
      await withEnv({
        V2_GOV_ADDRESS: gov.address,
        V2_OLD_VETH2_ADDRESS: String(vEth2.target),
        V2_OLD_VETH2_REDEMPTION_RATE: String(REDEMPTION_RATE),
      }, async () => {
        const originalInit = Ship.init;
        try {
          for (const state of ["active", "zero-minter", "unreadable", "paused"]) {
            let deployed = false;
            const reads: string[] = [];
            Ship.init = async () => ({accounts: {deployer}, deploy: async () => { deployed = true; }} as any);
            const fakeHre: any = {
              network: {name: "mainnet", tags: {}},
              ethers: {
                getContractAt: async (_abi: unknown, address: string) => {
                  reads.push(address);
                  return address === String(vEth2.target)
                    ? {minter: async () => state === "zero-minter" ? ethers.ZeroAddress : guardian.address}
                    : {paused: async () => {
                      if (state === "unreadable") throw new Error("cannot read paused");
                      return state === "paused";
                    }};
                },
              },
            };
            let error: any;
            try { await deployQueue(fakeHre); } catch (caught) { error = caught; }
            if (state === "paused") {
              expect(error).to.equal(undefined);
              expect(deployed).to.equal(true);
              expect(reads).to.deep.equal([String(vEth2.target), guardian.address]);
            } else {
              expect(error?.message ?? "").to.include("vEth2 minter");
              expect(deployed).to.equal(false);
            }
          }
        } finally { Ship.init = originalInit; }
      });
    });

    it("Q4 deploys only under its standalone tag at 023 and is optional in handover", async () => {
      expect(deployQueue.tags).to.deep.equal(["oldVeth2WithdrawalQueue"]);
      expect(handover.dependencies).not.to.include("oldVeth2WithdrawalQueue");
      expect(existsSync(join(__dirname, "../../../deploy/023_oldVeth2WithdrawalQueue.ts"))).to.equal(true);
    });

    it("Q2 hands FINALIZER to the keeper and GUARDIAN to the guardian multisig, keeping the last guardian", async () => {
      // 023 runs after 015 in a full deploy; re-running 015 alone then hands the queue over (idempotent for the rest).
      await hre.deployments.fixture(["modular-staking", "oldVeth2WithdrawalQueue"]);
      const {verifyDeployment} = await import("../../../scripts/verify-deployment");
      const late = await verifyDeployment(hre);
      expect(late.configFailures).to.include("OldVeth2WithdrawalQueue: timelock lacks DEFAULT_ADMIN_ROLE");
      expect(late.failures.some((f: any) => f.contractName === "OldVeth2WithdrawalQueue" && f.isEOA)).to.equal(true);
      await handover(hre as any);
      const after = await verifyDeployment(hre);
      expect(after.configFailures.filter((f: string) => f.startsWith("OldVeth2WithdrawalQueue"))).to.deep.equal([]);
      // Locally the guardian multisig is the EOA alice, which verify flags on every contract; nothing else may remain.
      const queueFailures = after.failures.filter((f: any) => f.contractName === "OldVeth2WithdrawalQueue");
      expect(queueFailures.map((f: any) => [f.role, f.roleHolder])).to.deep.equal([["GUARDIAN", alice.address]]);
      expect(after.checks.some((f: any) => f.contractName === "OldVeth2WithdrawalQueue" && f.role === "GUARDIAN"))
        .to.equal(true);
      const q = await ethers.getContractAt(
        "OldVeth2WithdrawalQueue",
        (await hre.deployments.get("OldVeth2WithdrawalQueue")).address,
      );
      const timelock = (await hre.deployments.get("GovernanceTimelock")).address;
      // Hardhat named accounts: multiSig (signer) = gov, alice = guardian multisig, bob = keeper.
      expect(await q.hasRole(FINALIZER_ROLE, bob.address)).to.equal(true);
      expect(await q.hasRole(GUARDIAN_ROLE, alice.address)).to.equal(true);
      expect(await q.hasRole(GUARDIAN_ROLE, timelock)).to.equal(true);
      expect(await q.hasRole(await q.DEFAULT_ADMIN_ROLE(), timelock)).to.equal(true);
      for (const who of [gov.address, deployer.address]) {
        expect(await q.hasRole(GUARDIAN_ROLE, who)).to.equal(false);
        expect(await q.hasRole(await q.GOV(), who)).to.equal(false);
        expect(await q.hasRole(await q.DEFAULT_ADMIN_ROLE(), who)).to.equal(false);
      }
      await hre.network.provider.request({method: "hardhat_impersonateAccount", params: [timelock]});
      await hre.network.provider.send("hardhat_setBalance", [timelock, "0xDE0B6B3A7640000"]);
      const tl = await ethers.getSigner(timelock);
      expect(after.configFailures.filter((f: string) => f.includes("keeper lacks"))).to.deep.equal([]);
      await q.connect(tl).revokeRole(FINALIZER_ROLE, bob.address);
      expect((await verifyDeployment(hre)).configFailures).to.include("OldVeth2WithdrawalQueue: keeper lacks FINALIZER");
      await q.connect(tl).grantRole(FINALIZER_ROLE, bob.address);
      await expect(q.connect(tl).revokeRole(GUARDIAN_ROLE, alice.address)).not.to.be.reverted;
      await expect(q.connect(tl).revokeRole(GUARDIAN_ROLE, timelock))
        .to.be.revertedWithCustomError(q, "CannotRemoveLastGuardian");
      await hre.network.provider.request({method: "hardhat_stopImpersonatingAccount", params: [timelock]});
    });

    it("Q1 pays the lower finalize quote, emits it, and retains the request cap on rate increases", async () => {
      await queue.connect(alice).requestWithdrawal(parseEther("1"));
      await queue.connect(gov).setRedemptionRate(parseEther("0.9"));
      await expect(queue.connect(guardian).finalize(1, {value: parseEther("1.1")}))
        .to.emit(queue, "BatchFinalized").withArgs(1, 1, parseEther("0.9"));
      expect((await queue.getRequest(1)).ethAmount).to.equal(parseEther("0.9"));
      expect(await queue.lockedEther()).to.equal(parseEther("0.9"));
      expect(await queue.totalFinalizedEth()).to.equal(parseEther("0.9"));
      expect(await queue.pendingRefunds(guardian.address)).to.equal(parseEther("0.2"));
      await expect(queue.connect(alice).claimWithdrawal(1)).to.changeEtherBalance(alice, parseEther("0.9"));

      await queue.connect(alice).requestWithdrawal(parseEther("1"));
      await queue.connect(gov).setRedemptionRate(parseEther("1.4"));
      await expect(queue.connect(guardian).finalize(2, {value: parseEther("0.9")}))
        .to.emit(queue, "BatchFinalized").withArgs(2, 2, parseEther("0.9"));
      expect((await queue.getRequest(2)).ethAmount).to.equal(parseEther("0.9"));
    });

    it("finalize refuses a request that would pay 0 ETH and records each repriced request", async () => {
      await queue.connect(gov).grantRole(FINALIZER_ROLE, bob.address);
      await queue.connect(alice).requestWithdrawal(parseEther("1"));
      await queue.connect(alice).requestWithdrawal(parseEther("0.5"));
      await queue.connect(gov).setRedemptionRate(parseEther("1"));
      await expect(queue.connect(bob).finalize(1, {value: parseEther("1")}))
        .to.emit(queue, "RequestRepriced")
        .withArgs(1, parseEther("1.1"), parseEther("1"));
      // Rate floor of 1 wei: 0.5 vEth2 quotes to 0 ETH. Finalizing would burn the claim for nothing.
      await queue.connect(gov).setRedemptionRate(1n);
      await expect(queue.connect(bob).finalize(2, {value: 0n}))
        .to.be.revertedWithCustomError(queue, "ZeroFinalizeAmount")
        .withArgs(2);
      expect(await queue.lastFinalizedRequestId()).to.eq(1n);
    });

    it("Q2 gives FINALIZER only finalization and lets GUARDIAN pause requests but only GOV unpause", async () => {
      await queue.connect(gov).grantRole(FINALIZER_ROLE, bob.address);
      await queue.connect(alice).requestWithdrawal(parseEther("1"));
      await expect(queue.connect(bob).finalize(1, {value: parseEther("1.1")})).to.emit(queue, "BatchFinalized");
      const pauseRequests = await queue.PAUSE_REQUESTS();
      await expect(queue.connect(bob).setPaused(pauseRequests, true)).to.be.reverted;
      await queue.connect(guardian).setPaused(pauseRequests, true);
      await expect(queue.connect(alice).requestWithdrawal(parseEther("1"))).to.be.revertedWithCustomError(queue, "IsPaused");
      await expect(queue.connect(guardian).setPaused(pauseRequests, false)).to.be.reverted;
      await expect(queue.connect(guardian).setPaused(await queue.PAUSE_FINALIZE(), true)).to.be.reverted;
      // A GOV pause queued before the GUARDIAN pause landed must not flip the state back (the old toggle did).
      await queue.connect(gov).setPaused(pauseRequests, true);
      expect(await queue.paused(pauseRequests)).to.eq(true);
      await queue.connect(gov).setPaused(pauseRequests, false);
      await expect(queue.connect(alice).requestWithdrawal(parseEther("1"))).to.emit(queue, "WithdrawalRequested");
      await expect(queue.connect(bob).setRedemptionRate(parseEther("1"))).to.be.reverted;
    });

    it("Q4 starts requests paused and bounds constructor and setter rates to (0, 1.5e18]", async () => {
      const factory = await ethers.getContractFactory("OldVeth2WithdrawalQueue");
      const fresh = await factory.deploy(vEth2.target, parseEther("1.5"), gov.address);
      expect(await fresh.paused(await fresh.PAUSE_REQUESTS())).to.equal(true);
      await expect(fresh.connect(alice).requestWithdrawal(parseEther("1"))).to.be.revertedWithCustomError(fresh, "IsPaused");
      for (const rate of [0n, parseEther("1.5") + 1n]) {
        await expect(factory.deploy(vEth2.target, rate, gov.address)).to.be.revertedWithCustomError(queue, "InvalidAmount");
        await expect(queue.connect(gov).setRedemptionRate(rate)).to.be.revertedWithCustomError(queue, "InvalidAmount");
      }
      await queue.connect(gov).setRedemptionRate(1n);
      await queue.connect(gov).setRedemptionRate(parseEther("1.5"));
      expect(await queue.redemptionRate()).to.equal(parseEther("1.5"));
    });

    it("Q5 sends finalized vEth2 only to the fixed dead sink and preserves pending escrow", async () => {
      await queue.connect(alice).requestWithdrawals([parseEther("1"), parseEther("2")]);
      await queue.connect(guardian).finalize(1, {value: parseEther("1.1")});
      await expect(queue.connect(alice)["recoverRedeemedVeth2(uint256)"](parseEther("1"))).to.be.reverted;
      await expect(queue.connect(gov)["recoverRedeemedVeth2(uint256)"](parseEther("1")))
        .to.emit(queue, "RedeemedVeth2Recovered").withArgs(SINK, parseEther("1"));
      expect(await vEth2.balanceOf(SINK)).to.equal(parseEther("1"));
      expect(await vEth2.balanceOf(queue.target)).to.equal(parseEther("2"));
      await expect(queue.connect(gov)["recoverRedeemedVeth2(uint256)"](1)).to.be.revertedWithCustomError(queue, "InsufficientBalance");
      await queue.connect(alice).cancelWithdrawal(2);
      expect(await vEth2.balanceOf(alice.address)).to.equal(parseEther("19"));
    });

    it("Q6 permits only the owner to claim to a nonzero recipient and preserves single claims", async () => {
      await queue.connect(alice).requestWithdrawal(parseEther("1"));
      await queue.connect(guardian).finalize(1, {value: parseEther("1.1")});
      await expect(queue.connect(bob).claimWithdrawalTo(1, bob.address))
        .to.be.revertedWithCustomError(queue, "NotRequestOwner");
      await expect(queue.connect(alice).claimWithdrawalTo(1, ethers.ZeroAddress))
        .to.be.revertedWithCustomError(queue, "ZeroAddress");
      await expect(queue.connect(alice).claimWithdrawalTo(1, vEth2.target)).to.be.reverted;
      expect((await queue.getRequest(1)).claimed).to.equal(false);
      expect(await queue.lockedEther()).to.equal(parseEther("1.1"));
      const tx = queue.connect(alice).claimWithdrawalTo(1, bob.address);
      await expect(tx).to.changeEtherBalance(bob, parseEther("1.1"));
      await expect(tx).to.emit(queue, "WithdrawalClaimed").withArgs(alice.address, bob.address, 1, parseEther("1.1"));
      expect(await queue.lockedEther()).to.equal(0n);
      expect(await queue.totalClaimedEth()).to.equal(parseEther("1.1"));
      await expect(queue.connect(alice).claimWithdrawal(1)).to.be.revertedWithCustomError(queue, "RequestAlreadyClaimed");
    });

    it("Q7 documents the gas cost of skipping cancelled IDs", async () => {
      const source = readFileSync(join(__dirname, "../../../contracts/v2/modular-staking/OldVeth2WithdrawalQueue.sol"), "utf8");
      expect(source).to.match(/\/\/\/.*[Cc]ancel[l]?ed IDs.*gas cost/);
    });
  });

  describe("requestWithdrawals()", () => {
    it("escrows vEth2, quotes ETH at the current redemption rate, and assigns FIFO IDs", async () => {
      const tx = await queue.connect(alice).requestWithdrawal(parseEther("1"));

      await expect(tx)
        .to.emit(queue, "WithdrawalRequested")
        .withArgs(alice.address, alice.address, 1, parseEther("1"), parseEther("1.1"));

      const req = await queue.getRequest(1);
      expect(req.owner).to.equal(alice.address);
      expect(req.vEth2Amount).to.equal(parseEther("1"));
      expect(req.ethAmount).to.equal(parseEther("1.1"));
      expect(await queue.nextRequestId()).to.equal(2n);
      expect(await queue.pendingVeth2()).to.equal(parseEther("1"));
      expect(await vEth2.balanceOf(queue.target)).to.equal(parseEther("1"));
    });

    it("supports batch requests with sequential IDs", async () => {
      const ids = await queue.connect(alice).requestWithdrawals.staticCall([parseEther("1"), parseEther("2")]);
      expect(ids).to.deep.equal([1n, 2n]);

      await queue.connect(alice).requestWithdrawals([parseEther("1"), parseEther("2")]);
      expect(await queue.nextRequestId()).to.equal(3n);
      expect(await queue.pendingVeth2()).to.equal(parseEther("3"));
    });

    it("reverts for empty batches and out-of-bounds amounts", async () => {
      await expect(queue.connect(alice).requestWithdrawals([])).to.be.revertedWithCustomError(queue, "InvalidAmount");

      await expect(queue.connect(alice).requestWithdrawal(parseEther("0.001")))
        .to.be.revertedWithCustomError(queue, "AmountOutOfBounds")
        .withArgs(parseEther("0.001"));
    });

    it("stores each request-time price cap even if governance updates the rate later", async () => {
      await queue.connect(alice).requestWithdrawal(parseEther("1"));
      await expect(queue.connect(gov).setRedemptionRate(parseEther("0.9")))
        .to.emit(queue, "RedemptionRateUpdated")
        .withArgs(parseEther("1.1"), parseEther("0.9"));
      await queue.connect(alice).requestWithdrawal(parseEther("1"));

      expect((await queue.getRequest(1)).ethAmount).to.equal(parseEther("1.1"));
      expect((await queue.getRequest(2)).ethAmount).to.equal(parseEther("0.9"));
    });
  });

  describe("finalize()", () => {
    beforeEach(async () => {
      await queue.connect(alice).requestWithdrawal(parseEther("1"));
      await queue.connect(bob).requestWithdrawal(parseEther("2"));
    });

    it("allows GUARDIAN finalization strictly from the FIFO head", async () => {
      await expect(queue.connect(alice).finalize(1, {value: parseEther("1.1")})).to.be.reverted;

      await expect(queue.connect(guardian).finalize(2, {value: parseEther("3.3")}))
        .to.emit(queue, "BatchFinalized")
        .withArgs(1, 2, parseEther("3.3"));

      expect(await queue.lastFinalizedRequestId()).to.equal(2n);
      expect(await queue.lockedEther()).to.equal(parseEther("3.3"));
      expect(await queue.pendingVeth2()).to.equal(0n);
      expect((await queue.getRequest(1)).finalized).to.equal(true);
      expect((await queue.getRequest(2)).finalized).to.equal(true);
    });

    it("reverts for invalid ranges, oversized batches, young requests, and insufficient ETH", async () => {
      await expect(queue.connect(guardian).finalize(3, {value: parseEther("3.3")})).to.be.revertedWithCustomError(
        queue,
        "InvalidRequestRange",
      );

      await queue.connect(gov).setFinalizeLimits(1, 0);
      await expect(queue.connect(guardian).finalize(2, {value: parseEther("3.3")}))
        .to.be.revertedWithCustomError(queue, "FinalizeBatchTooLarge")
        .withArgs(2, 1);

      await queue.connect(gov).setFinalizeLimits(128, 1_000);
      await expect(queue.connect(guardian).finalize(1, {value: parseEther("1.1")})).to.be.revertedWithCustomError(
        queue,
        "RequestTooYoung",
      );

      await queue.connect(gov).setFinalizeLimits(128, 0);
      await expect(queue.connect(guardian).finalize(1, {value: parseEther("1")})).to.be.revertedWithCustomError(
        queue,
        "InsufficientFinalizeEth",
      );
    });

    it("records excess finalize ETH as a pull refund", async () => {
      await queue.connect(guardian).finalize(1, {value: parseEther("2")});
      expect(await queue.pendingRefunds(guardian.address)).to.equal(parseEther("0.9"));
      expect(await queue.totalPendingRefunds()).to.equal(parseEther("0.9"));

      await expect(queue.connect(gov).recoverEth(gov.address, parseEther("0.1"))).to.be.revertedWithCustomError(
        queue,
        "InsufficientBalance",
      );

      const before = await ethers.provider.getBalance(queue.target);
      await queue.connect(guardian).withdrawRefund();
      expect(await ethers.provider.getBalance(queue.target)).to.equal(before - parseEther("0.9"));
      expect(await queue.pendingRefunds(guardian.address)).to.equal(0n);
      expect(await queue.totalPendingRefunds()).to.equal(0n);
    });
  });

  describe("cancelWithdrawal()", () => {
    it("lets the request owner cancel before finalization and allows finalization to advance over canceled IDs", async () => {
      await queue.connect(alice).requestWithdrawal(parseEther("1"));

      await expect(queue.connect(bob).cancelWithdrawal(1))
        .to.be.revertedWithCustomError(queue, "NotRequestOwner")
        .withArgs(1, bob.address);

      await expect(queue.connect(alice).cancelWithdrawal(1))
        .to.emit(queue, "WithdrawalCanceled")
        .withArgs(alice.address, alice.address, 1, parseEther("1"));

      expect(await queue.pendingVeth2()).to.equal(0n);
      expect(await vEth2.balanceOf(alice.address)).to.equal(parseEther("20"));

      await expect(queue.connect(guardian).finalize(1, {value: 0}))
        .to.emit(queue, "BatchFinalized")
        .withArgs(1, 1, 0);

      await expect(queue.connect(alice).claimWithdrawal(1)).to.be.revertedWithCustomError(queue, "RequestCanceled");
    });

    it("does not allow canceling finalized requests", async () => {
      await queue.connect(alice).requestWithdrawal(parseEther("1"));
      await queue.connect(guardian).finalize(1, {value: parseEther("1.1")});

      await expect(queue.connect(alice).cancelWithdrawal(1)).to.be.revertedWithCustomError(
        queue,
        "RequestAlreadyFinalized",
      );
    });
  });

  describe("claimWithdrawal()", () => {
    beforeEach(async () => {
      await queue.connect(alice).requestWithdrawal(parseEther("1"));
      await queue.connect(guardian).finalize(1, {value: parseEther("1.1")});
    });

    it("the frontend ABI accepts claimWithdrawal(id, overrides), as WithdrawFromDeprecated.vue calls it", async () => {
      // An overload claimWithdrawal(uint256,address) made this call ambiguous in ethers v6 and broke the UI claim button.
      const abi = JSON.parse(
        readFileSync(join(__dirname, "../../../../src/contracts/abis/oldVeth2WithdrawalQueue.json"), "utf8"),
      );
      const uiQueue = new ethers.Contract(await queue.getAddress(), abi, alice);
      await expect(uiQueue.claimWithdrawal(1, {gasLimit: 500_000})).to.changeEtherBalance(alice, parseEther("1.1"));
    });

    it("claims finalized ETH only to the request owner and prevents double-claims", async () => {
      await expect(queue.connect(alice).claimWithdrawal(1))
        .to.emit(queue, "WithdrawalClaimed")
        .withArgs(alice.address, alice.address, 1, parseEther("1.1"));

      expect(await queue.lockedEther()).to.equal(0n);
      expect((await queue.getRequest(1)).claimed).to.equal(true);

      await expect(queue.connect(alice).claimWithdrawal(1)).to.be.revertedWithCustomError(
        queue,
        "RequestAlreadyClaimed",
      );
    });

    it("reverts for non-owner claims and claims before finalization", async () => {
      await expect(queue.connect(bob).claimWithdrawal(1))
        .to.be.revertedWithCustomError(queue, "NotRequestOwner")
        .withArgs(1, bob.address);

      await queue.connect(alice).requestWithdrawal(parseEther("1"));
      await expect(queue.connect(alice).claimWithdrawal(2)).to.be.revertedWithCustomError(queue, "RequestNotFinalized");
    });

    it("batch-claims atomically and reverts duplicate request IDs", async () => {
      await queue.connect(alice).requestWithdrawal(parseEther("1"));
      await queue.connect(guardian).finalize(2, {value: parseEther("1.1")});

      await expect(queue.connect(alice).claimWithdrawals([1, 1])).to.be.revertedWithCustomError(
        queue,
        "RequestAlreadyClaimed",
      );

      await queue.connect(alice).claimWithdrawals([1, 2]);
      expect(await queue.lockedEther()).to.equal(0n);
    });
  });

  describe("guardian role guard (last-GUARDIAN protection)", () => {
    it("guardianCount is 1 right after construction and 2 after a second grant", async () => {
      const OldVeth2WithdrawalQueue = await ethers.getContractFactory("OldVeth2WithdrawalQueue");
      const freshQueue = await OldVeth2WithdrawalQueue.deploy(vEth2.target, REDEMPTION_RATE, gov.address);
      expect(await freshQueue.guardianCount()).to.equal(1n);

      await freshQueue.connect(gov).grantRole(GUARDIAN_ROLE, guardian.address);
      expect(await freshQueue.guardianCount()).to.equal(2n);
    });

    it("re-granting GUARDIAN to an existing holder does not double-increment guardianCount", async () => {
      // deployFresh grants GUARDIAN to both gov (constructor) and guardian, so count == 2
      expect(await queue.guardianCount()).to.equal(2n);
      await queue.connect(gov).grantRole(GUARDIAN_ROLE, guardian.address);
      expect(await queue.guardianCount()).to.equal(2n);
    });

    it("revokeRole on the last GUARDIAN reverts with CannotRemoveLastGuardian", async () => {
      // Bring count down to 1
      await queue.connect(gov).revokeRole(GUARDIAN_ROLE, guardian.address);
      expect(await queue.guardianCount()).to.equal(1n);

      await expect(queue.connect(gov).revokeRole(GUARDIAN_ROLE, gov.address)).to.be.revertedWithCustomError(
        queue,
        "CannotRemoveLastGuardian",
      );
    });

    it("renounceRole on the last GUARDIAN reverts with CannotRemoveLastGuardian", async () => {
      await queue.connect(gov).revokeRole(GUARDIAN_ROLE, guardian.address);
      expect(await queue.guardianCount()).to.equal(1n);

      await expect(queue.connect(gov).renounceRole(GUARDIAN_ROLE, gov.address)).to.be.revertedWithCustomError(
        queue,
        "CannotRemoveLastGuardian",
      );
    });

    it("allows revoking one of two guardians but blocks removing the last", async () => {
      await queue.connect(gov).revokeRole(GUARDIAN_ROLE, guardian.address);
      expect(await queue.guardianCount()).to.equal(1n);
      expect(await queue.hasRole(GUARDIAN_ROLE, guardian.address)).to.equal(false);
      expect(await queue.hasRole(GUARDIAN_ROLE, gov.address)).to.equal(true);

      await expect(queue.connect(gov).revokeRole(GUARDIAN_ROLE, gov.address)).to.be.revertedWithCustomError(
        queue,
        "CannotRemoveLastGuardian",
      );
    });

    it("allows revoking a non-GUARDIAN role even with guardianCount == 1", async () => {
      const GOV_ROLE = ethers.keccak256(ethers.toUtf8Bytes("GOV"));
      await queue.connect(gov).revokeRole(GUARDIAN_ROLE, guardian.address);
      // GOV revoke should succeed regardless of guardian count
      await expect(queue.connect(gov).revokeRole(GOV_ROLE, gov.address)).to.not.be.reverted;
    });

    it("guardianCount stays accurate across a full grant-revoke cycle", async () => {
      expect(await queue.guardianCount()).to.equal(2n);
      await queue.connect(gov).revokeRole(GUARDIAN_ROLE, guardian.address);
      expect(await queue.guardianCount()).to.equal(1n);
      await queue.connect(gov).grantRole(GUARDIAN_ROLE, alice.address);
      expect(await queue.guardianCount()).to.equal(2n);
      await queue.connect(gov).revokeRole(GUARDIAN_ROLE, alice.address);
      expect(await queue.guardianCount()).to.equal(1n);
    });
  });

  describe("governance controls and recoveries", () => {
    it("gates settings behind GOV and lets GOV pause requests", async () => {
      await expect(queue.connect(alice).setRequestLimits(parseEther("1"), parseEther("2"))).to.be.reverted;

      await expect(queue.connect(gov).setRequestLimits(parseEther("1"), parseEther("5")))
        .to.emit(queue, "RequestLimitsUpdated")
        .withArgs(parseEther("1"), parseEther("5"));

      const pauseRequests = await queue.PAUSE_REQUESTS();
      await queue.connect(gov).setPaused(pauseRequests, true);
      await expect(queue.connect(alice).requestWithdrawal(parseEther("1"))).to.be.revertedWithCustomError(
        queue,
        "IsPaused",
      );
    });

    it("protects locked ETH and unfinalized vEth2 from recovery", async () => {
      await queue.connect(alice).requestWithdrawal(parseEther("1"));

      await expect(queue.connect(gov).recoverRedeemedVeth2(parseEther("1"))).to.be.revertedWithCustomError(
        queue,
        "InsufficientBalance",
      );

      await queue.connect(guardian).finalize(1, {value: parseEther("1.1")});

      await expect(queue.connect(gov).recoverEth(gov.address, parseEther("0.1"))).to.be.revertedWithCustomError(
        queue,
        "InsufficientBalance",
      );

      await queue.connect(gov).recoverRedeemedVeth2(parseEther("1"));
      expect(await vEth2.balanceOf(SINK)).to.equal(parseEther("1"));

      await deployer.sendTransaction({to: queue.target, value: parseEther("0.2")});
      await queue.connect(gov).recoverEth(gov.address, parseEther("0.2"));
      expect(await queue.availableEther()).to.equal(0n);
    });
  });
});
