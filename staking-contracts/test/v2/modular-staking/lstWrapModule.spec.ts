/**
 * Standalone unit tests for LSTWrapModule.
 *
 * Deploys the full modular-staking stack from scratch (StToken + StakingRouter +
 * LSTWrapModule + MockERC20 + MockLSTPriceOracle) so the tests are independent
 * of the validator-module fixtures used in `stakingRouter.spec.ts`.
 *
 * Coverage:
 *   1. wrapLST: pulls LST, mints stToken 1:1 against the oracle, tracks custody.
 *   2. unwrapLST: burns stToken, returns LST, drops custody back to zero.
 *   3. Mint cap: a tightly-capped module rejects an over-cap wrap.
 *   4. Stale oracle: a price-oracle that hasn't ticked in > maxOracleAgeSecs
 *      makes wrapLST revert with `StaleOracle` (security regression guard).
 */
import {ethers, upgrades} from "hardhat";
import {expect} from "chai";
import {parseEther} from "ethers";
import {SignerWithAddress} from "@nomicfoundation/hardhat-ethers/signers";
import {routerFactory, ROUTER_UNSAFE} from "./helpers/routerFactory";

const LST_MOD = ethers.keccak256(ethers.toUtf8Bytes("LST_WRAP_STANDALONE"));

describe("LSTWrapModule (standalone)", () => {
  let deployer: SignerWithAddress, gov: SignerWithAddress, alice: SignerWithAddress;
  let stToken: any, router: any, lstToken: any, oracle: any, lstModule: any;

  async function deployFresh(mintCapEth: bigint = parseEther("10")) {
    [deployer, gov, alice] = await ethers.getSigners();

    const StToken = await ethers.getContractFactory("StToken");
    stToken = await StToken.deploy();

    const StakingRouter = await routerFactory();
    router = await upgrades.deployProxy(StakingRouter, [stToken.target, gov.address], {...ROUTER_UNSAFE, kind: "uups", initializer: "initialize"});
    await router.waitForDeployment();

    // Router is the sole MINTER on stToken.
    await stToken.addMinter(router.target);

    // Vanilla ERC20 + 1:1 oracle.
    const MockERC20 = await ethers.getContractFactory("MockERC20");
    lstToken = await MockERC20.deploy("Mock LST", "mLST");

    const MockLSTPriceOracle = await ethers.getContractFactory("MockLSTPriceOracle");
    oracle = await MockLSTPriceOracle.deploy(parseEther("1"));

    const LSTWrapModule = await ethers.getContractFactory("LSTWrapModule");
    lstModule = await upgrades.deployProxy(LSTWrapModule, [router.target, LST_MOD, lstToken.target, gov.address], {kind: "uups", initializer: "initialize"});
    await lstModule.waitForDeployment();

    await router.connect(gov).registerModule(LST_MOD, lstModule.target, mintCapEth);
    await lstModule.connect(gov).setPriceOracle(oracle.target);

    // Fund Alice with LST and pre-approve the module.
    await lstToken.mint(alice.address, parseEther("100"));
    await lstToken.connect(alice).approve(lstModule.target, parseEther("100"));
  }

  beforeEach(async () => {
    await deployFresh();
  });

  it("wrapLST: pulls LST, mints stToken, reports live LST custody", async () => {
    const sharesBefore = await stToken.sharesOf(alice.address);
    const totalPooledBefore = await stToken.totalPooledEther();

    await lstModule.connect(alice).wrapLST(parseEther("1"), alice.address);

    const sharesAfter = await stToken.sharesOf(alice.address);
    expect(sharesAfter - sharesBefore).to.be.gt(0n);
    // 1:1 oracle, fresh module → 1e18 shares minted, 1e9 of them carved out to the dead address.
    expect(sharesAfter - sharesBefore).to.equal(parseEther("1") - 1_000_000_000n);

    expect(await lstModule.lstHeld()).to.equal(parseEther("1"));
    expect(await lstToken.balanceOf(lstModule.target)).to.equal(parseEther("1"));
    expect(await stToken.totalPooledEther()).to.equal(totalPooledBefore + parseEther("1"));
  });

  it("unwrapLST: stToken balance decreases, user gets LST back, custody is drained", async () => {
    await lstModule.connect(alice).wrapLST(parseEther("1"), alice.address);
    expect(await lstModule.lstHeld()).to.equal(parseEther("1"));

    const stBalanceBefore = await stToken.balanceOf(alice.address);
    const lstBalanceBefore = await lstToken.balanceOf(alice.address);
    const sharesBefore = await stToken.sharesOf(alice.address);

    await stToken.connect(alice).approve(lstModule.target, stBalanceBefore);
    await lstModule.connect(alice).unwrapLST(stBalanceBefore, alice.address);

    // Shares burned.
    expect(await stToken.sharesOf(alice.address)).to.be.lt(sharesBefore);
    // Module fully drained of LST.
    // Module keeps the LST backing the 1e9 dead shares.
    expect(await lstModule.lstHeld()).to.equal(1_000_000_000n);
    expect(await lstToken.balanceOf(lstModule.target)).to.equal(1_000_000_000n);
    // Alice received her LST back (minus the dead-share carve-out).
    expect(await lstToken.balanceOf(alice.address)).to.equal(lstBalanceBefore + parseEther("1") - 1_000_000_000n);
  });

  it("unwrapLST requires stToken approval before the module can burn shares", async () => {
    await lstModule.connect(alice).wrapLST(parseEther("1"), alice.address);
    const stBalance = await stToken.balanceOf(alice.address);

    await expect(lstModule.connect(alice).unwrapLST(stBalance, alice.address)).to.be.reverted;
    expect(await stToken.balanceOf(alice.address)).to.equal(stBalance);
    expect(await lstToken.balanceOf(lstModule.target)).to.equal(parseEther("1"));
  });

  it("mint cap exceeded: 0.5 ETH cap rejects 1 LST wrap with MintCapExceeded", async () => {
    // Fresh deployment with a tight 0.5 ETH cap.
    await deployFresh(parseEther("0.5"));

    await expect(lstModule.connect(alice).wrapLST(parseEther("1"), alice.address)).to.be.revertedWithCustomError(
      router,
      "MintCapExceeded",
    );
  });

  it("stale oracle: lastUpdated() = block.timestamp - 7200 makes wrapLST revert with StaleOracle", async () => {
    // Default maxOracleAgeSecs is 3600 (1 hour). Pin lastUpdated 2 hours in the
    // past so the staleness check trips. We use the live block timestamp from
    // hardhat to avoid underflow on a freshly-mined chain.
    const block = await ethers.provider.getBlock("latest");
    if (!block) throw new Error("no block");
    const stalePoint = BigInt(block.timestamp) - 7200n;
    await oracle.setLastUpdated(stalePoint);

    await expect(lstModule.connect(alice).wrapLST(parseEther("1"), alice.address)).to.be.revertedWithCustomError(
      lstModule,
      "StaleOracle",
    );
  });
});
