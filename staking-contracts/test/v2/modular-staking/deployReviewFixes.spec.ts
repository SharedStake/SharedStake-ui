import hre, {deployments, ethers, getNamedAccounts} from "hardhat";
import {expect} from "chai";
import {spawnSync} from "child_process";
import * as fs from "fs";
import * as path from "path";
import {parseEther, Wallet, ZeroAddress} from "ethers";
import Ship from "../../../utils/ship";
import {
  FeeController__factory,
  GovernanceTimelock__factory,
  MockBeaconDeposit__factory,
  MockERC20__factory,
  SharedStakeGovernor__factory,
  StakingRouter__factory,
  StToken__factory,
  ValidatorModule__factory,
  VoteEscrowV2__factory,
} from "../../../types";
import deploy008 from "../../../deploy/008_validatorModule";
import deploy014 from "../../../deploy/014_governance";
import deploy018 from "../../../deploy/018_debtPool";
import deploy010, {isEthOnlyLaunch} from "../../../deploy/010_lstWrapModule";
import {registerOrUpdateModule} from "../../../helpers/moduleDeployment";

const ENV_KEYS = [
  "V2_GOV_ADDRESS",
  "V2_SGT_ADDRESS",
  "GUARDIAN_MULTISIG",
  "V2_GUARDIAN_ADDRESS",
  "V2_NODE_OPERATOR_ADDRESS",
  "NODE_OPERATOR_ADDRESS",
  "V2_BOOTSTRAP_SEED_ETH",
  "V2_VALIDATOR_MINT_CAP_ETH",
  "V2_VALIDATOR_MODULE_PAUSED",
  "V2_MODULES_DARK_LAUNCH",
] as const;

describe("deploy review fixes (D-01 .. D-04)", function () {
  this.timeout(600_000);

  let savedEnv: Record<string, string | undefined>;

  beforeEach(async () => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  function makeNonLocalHre() {
    return Object.assign(Object.create(Object.getPrototypeOf(hre)), hre, {
      network: {
        ...hre.network,
        name: "sepolia",
        tags: {},
      },
    });
  }

  it("018 rejects a post-wiring FeeController debtPool mismatch", async () => {
    await deployments.fixture(["modular-staking"]);
    const ship = await Ship.init(hre);
    const originalInit = Ship.init;
    const originalConnect = ship.connect;
    ship.connect = (async (factory: any, ...args: any[]) => {
      const contract = await (originalConnect as any)(factory, ...args);
      if (factory !== FeeController__factory) return contract;
      let reads = 0;
      return new Proxy(contract, {
        get(target, property) {
          if (property === "debtPool") return async () => ++reads === 1 ? target.debtPool() : ZeroAddress;
          const value = (target as any)[property];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }) as typeof ship.connect;
    Ship.init = async () => ship;
    try {
      await expect(deploy018(hre)).to.be.rejectedWith(/FeeController\.debtPool\(\) assertion failed/);
    } finally {
      Ship.init = originalInit;
    }
  });

  it("018 waits for the setRecipients transaction to be mined before asserting the wiring", async () => {
    // Deploy DebtPool and its dependencies without handing off FeeController's GOV role.
    await deployments.fixture(["debtPool"]);
    const ship = await Ship.init(hre);
    const govSigner = ship.accounts.multiSig ?? ship.accounts.deployer;
    const feeController = await ship.connect(FeeController__factory);
    const {address: debtPool} = await deployments.get("DebtPool");
    const [treasury, operator] = await feeController.getRecipients();
    const referralRegistry = await feeController.referralRegistry();
    await (await feeController.connect(govSigner).setRecipients(treasury, operator, referralRegistry, ZeroAddress)).wait();
    const wiringCall = feeController.interface.encodeFunctionData("setRecipients", [
      treasury, operator, referralRegistry, debtPool,
    ]);

    const provider = hre.network.provider;
    await provider.send("evm_setAutomine", [false]);
    const deployment = deploy018(hre);
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    void deployment.then(markSettled, markSettled);
    try {
      let pending = false;
      const deadline = Date.now() + 10_000;
      while (!pending && !settled && Date.now() < deadline) {
        const block = await provider.send("eth_getBlockByNumber", ["pending", true]);
        pending = block.transactions.some((tx: {to: string | null; input: string}) =>
          tx.to?.toLowerCase() === feeController.target.toString().toLowerCase() && tx.input === wiringCall,
        );
        await new Promise<void>(resolve => setTimeout(resolve, 10));
      }
      expect(pending, "setRecipients transaction was not queued").to.eq(true);
      expect(await feeController.debtPool()).to.eq(ZeroAddress);
      if (settled) await deployment; // Surface an early read-back failure before mining.
      expect(settled, "018 settled before setRecipients was mined").to.eq(false);

      await provider.send("evm_mine", []);
      await deployment;
      expect(await feeController.debtPool()).to.eq(debtPool);
    } finally {
      await provider.send("evm_setAutomine", [true]);
      if (!settled) {
        await provider.send("evm_mine", []); // drain a queued tx so it cannot land in a later test
        await deployment.catch(() => undefined);
      }
    }
  });

  describe("D-01: 014_governance SGT validation on non-local networks", () => {
    beforeEach(async () => {
      await deployments.fixture(["stToken"]);
    });

    it("rejects a codeless V2_SGT_ADDRESS before deploying VoteEscrowV2 or renouncing timelock admin", async () => {
      const ship = await Ship.init(hre);
      const {multiSig, bob, deployer} = ship.accounts;
      const {contract: guardianContract} = await ship.deploy(MockBeaconDeposit__factory, {
        from: deployer,
        log: false,
      });

      process.env.V2_GOV_ADDRESS = multiSig.address;
      process.env.GUARDIAN_MULTISIG = guardianContract.target as string;
      process.env.V2_NODE_OPERATOR_ADDRESS = bob.address;
      process.env.V2_SGT_ADDRESS = Wallet.createRandom().address;

      const nonLocalHre = makeNonLocalHre();
      await expect(deploy014(nonLocalHre)).to.be.rejectedWith(/no.*code|contract code|SGT/i);
      expect(await deployments.getOrNull("VoteEscrowV2")).to.eq(undefined);
      expect(await deployments.getOrNull("GovernanceTimelock")).to.eq(undefined);
    });

    it("rejects a non-ERC20 contract V2_SGT_ADDRESS before deploying VoteEscrowV2", async () => {
      const ship = await Ship.init(hre);
      const {multiSig, bob, deployer} = ship.accounts;
      const {contract: nonErc20} = await ship.deploy(MockBeaconDeposit__factory, {
        from: deployer,
        log: false,
      });

      process.env.V2_GOV_ADDRESS = multiSig.address;
      process.env.GUARDIAN_MULTISIG = nonErc20.target as string;
      process.env.V2_NODE_OPERATOR_ADDRESS = bob.address;
      process.env.V2_SGT_ADDRESS = nonErc20.target as string;

      const nonLocalHre = makeNonLocalHre();
      await expect(deploy014(nonLocalHre)).to.be.rejectedWith(/ERC-?20|decimals|totalSupply|SGT/i);
      expect(await deployments.getOrNull("VoteEscrowV2")).to.eq(undefined);
    });

    it("accepts a valid ERC20 V2_SGT_ADDRESS on non-local networks", async () => {
      const ship = await Ship.init(hre);
      const {multiSig, bob, deployer} = ship.accounts;
      const {contract: guardianContract} = await ship.deploy(MockBeaconDeposit__factory, {
        from: deployer,
        log: false,
      });
      const {contract: validSgt} = await ship.deploy(MockERC20__factory, {
        aliasName: "ValidExternalSGT",
        from: deployer,
        args: ["SharedStake Governance Token", "SGT"],
        log: false,
      });

      process.env.V2_GOV_ADDRESS = multiSig.address;
      process.env.GUARDIAN_MULTISIG = guardianContract.target as string;
      process.env.V2_NODE_OPERATOR_ADDRESS = bob.address;
      process.env.V2_SGT_ADDRESS = validSgt.target as string;

      const nonLocalHre = makeNonLocalHre();
      await deploy014(nonLocalHre);

      const veDeployment = await deployments.get("VoteEscrowV2");
      const ve = VoteEscrowV2__factory.connect(veDeployment.address, deployer);
      expect(await ve.SGT()).to.eq(validSgt.target);
    });
  });

  describe("D-02: bootstrap seed pre-validation and dark-launch pause on seed failure", () => {
    beforeEach(async () => {
      await deployments.fixture(["staking-router", "withdrawalQueueV2"]);
    });

    it("rejects a seed below MIN_BOOTSTRAP before registering the module on StakingRouter", async () => {
      const ship = await Ship.init(hre);
      const router = await ship.connect(StakingRouter__factory);
      const stToken = await ship.connect(StToken__factory);
      const govSigner = ship.accounts.multiSig ?? ship.accounts.deployer;
      const {contract: beaconDeposit} = await ship.deploy(MockBeaconDeposit__factory, {
        from: ship.accounts.deployer,
        log: false,
      });

      const moduleId = ethers.keccak256(ethers.toUtf8Bytes("TEST_MIN_SEED_MODULE"));
      const Factory = await ethers.getContractFactory("ValidatorModule", ship.accounts.deployer);
      const proxy = await hre.upgrades.deployProxy(
        Factory,
        [router.target, moduleId, govSigner.address, beaconDeposit.target],
        {kind: "uups", initializer: "initialize"},
      );
      await proxy.waitForDeployment();
      const moduleAddr = await proxy.getAddress();
      const validatorModule = ValidatorModule__factory.connect(moduleAddr, ship.accounts.deployer);

      await router
        .connect(govSigner)
        .setModuleCodeHashAllowed(await validatorModule.moduleType(), await validatorModule.implementationCodeHash(), true);
      await router.connect(govSigner).enableCodeHashEnforcement();

      await expect(
        registerOrUpdateModule(router, govSigner, moduleId, moduleAddr, 0n, "ValidatorModule", {
          pauseAfterRegistration: true,
          guardianSigner: govSigner,
          seed: {signer: ship.accounts.deployer, amountWei: 10n ** 14n, stToken},
        }),
      ).to.be.rejectedWith(/MIN_BOOTSTRAP|below/i);

      const [registeredAddr] = await router.modules(moduleId);
      expect(registeredAddr).to.eq(ZeroAddress);
    });

    it("rejects a seed above mintCap before registering the module on StakingRouter", async () => {
      const ship = await Ship.init(hre);
      const router = await ship.connect(StakingRouter__factory);
      const stToken = await ship.connect(StToken__factory);
      const govSigner = ship.accounts.multiSig ?? ship.accounts.deployer;
      const {contract: beaconDeposit} = await ship.deploy(MockBeaconDeposit__factory, {
        from: ship.accounts.deployer,
        log: false,
      });

      const moduleId = ethers.keccak256(ethers.toUtf8Bytes("TEST_CAP_SEED_MODULE"));
      const Factory = await ethers.getContractFactory("ValidatorModule", ship.accounts.deployer);
      const proxy = await hre.upgrades.deployProxy(
        Factory,
        [router.target, moduleId, govSigner.address, beaconDeposit.target],
        {kind: "uups", initializer: "initialize"},
      );
      await proxy.waitForDeployment();
      const moduleAddr = await proxy.getAddress();
      const validatorModule = ValidatorModule__factory.connect(moduleAddr, ship.accounts.deployer);

      await router
        .connect(govSigner)
        .setModuleCodeHashAllowed(await validatorModule.moduleType(), await validatorModule.implementationCodeHash(), true);
      await router.connect(govSigner).enableCodeHashEnforcement();

      await expect(
        registerOrUpdateModule(router, govSigner, moduleId, moduleAddr, parseEther("0.005"), "ValidatorModule", {
          pauseAfterRegistration: true,
          guardianSigner: govSigner,
          seed: {signer: ship.accounts.deployer, amountWei: parseEther("0.01"), stToken},
        }),
      ).to.be.rejectedWith(/mintCap|exceeds/i);

      const [registeredAddr] = await router.modules(moduleId);
      expect(registeredAddr).to.eq(ZeroAddress);
    });

    it("008_validatorModule fails before registering when V2_BOOTSTRAP_SEED_ETH is below MIN_BOOTSTRAP", async () => {
      const ship = await Ship.init(hre);
      const router = await ship.connect(StakingRouter__factory);
      const moduleId = ethers.keccak256(ethers.toUtf8Bytes("SOLO_VALIDATOR_1"));

      process.env.V2_BOOTSTRAP_SEED_ETH = "0.0001";
      expect(await deployments.getOrNull("ValidatorModule")).to.not.exist;
      await expect(deploy008(hre)).to.be.rejectedWith(/MIN_BOOTSTRAP|below/i);

      const [registeredAddr] = await router.modules(moduleId);
      expect(registeredAddr).to.eq(ZeroAddress);
      // The seed is validated before the proxy is deployed: a rejected run leaves no ValidatorModule behind.
      expect(await deployments.getOrNull("ValidatorModule")).to.not.exist;
    });

    it("pauses the module via try/finally when dark-launch pause is requested and seed reverts", async () => {
      const ship = await Ship.init(hre);
      const router = await ship.connect(StakingRouter__factory);
      const stToken = await ship.connect(StToken__factory);
      const govSigner = ship.accounts.multiSig ?? ship.accounts.deployer;
      const {contract: beaconDeposit} = await ship.deploy(MockBeaconDeposit__factory, {
        from: ship.accounts.deployer,
        log: false,
      });

      const moduleId = ethers.keccak256(ethers.toUtf8Bytes("TEST_FINALLY_PAUSE_MODULE"));
      const Factory = await ethers.getContractFactory("ValidatorModule", ship.accounts.deployer);
      const proxy = await hre.upgrades.deployProxy(
        Factory,
        [router.target, moduleId, govSigner.address, beaconDeposit.target],
        {kind: "uups", initializer: "initialize"},
      );
      await proxy.waitForDeployment();
      const moduleAddr = await proxy.getAddress();
      const validatorModule = ValidatorModule__factory.connect(moduleAddr, ship.accounts.deployer);

      await router
        .connect(govSigner)
        .setModuleCodeHashAllowed(await validatorModule.moduleType(), await validatorModule.implementationCodeHash(), true);
      await router.connect(govSigner).enableCodeHashEnforcement();

      // Cause submitToModule to revert at runtime after passing MIN_BOOTSTRAP/mintCap pre-checks.
      await router.connect(govSigner).setMaxTotalPooledEther(parseEther("0.005"));

      await expect(
        registerOrUpdateModule(router, govSigner, moduleId, moduleAddr, 0n, "ValidatorModule", {
          pauseAfterRegistration: true,
          guardianSigner: govSigner,
          seed: {signer: ship.accounts.deployer, amountWei: parseEther("0.01"), stToken},
        }),
      ).to.be.rejected;

      const modInfo = await router.modules(moduleId);
      expect(modInfo.addr).to.eq(moduleAddr);
      expect(modInfo.paused).to.eq(true);
    });

    it("pauses the module when a post-registration step other than the seed fails (setDefaultModule)", async () => {
      const ship = await Ship.init(hre);
      const router = await ship.connect(StakingRouter__factory);
      const govSigner = ship.accounts.multiSig ?? ship.accounts.deployer;
      const {contract: beaconDeposit} = await ship.deploy(MockBeaconDeposit__factory, {
        from: ship.accounts.deployer,
        log: false,
      });
      const moduleId = ethers.keccak256(ethers.toUtf8Bytes("TEST_DEFAULT_FAIL_PAUSE_MODULE"));
      const Factory = await ethers.getContractFactory("ValidatorModule", ship.accounts.deployer);
      const proxy = await hre.upgrades.deployProxy(
        Factory,
        [router.target, moduleId, govSigner.address, beaconDeposit.target],
        {kind: "uups", initializer: "initialize"},
      );
      await proxy.waitForDeployment();
      const moduleAddr = await proxy.getAddress();
      const validatorModule = ValidatorModule__factory.connect(moduleAddr, ship.accounts.deployer);
      await router
        .connect(govSigner)
        .setModuleCodeHashAllowed(await validatorModule.moduleType(), await validatorModule.implementationCodeHash(), true);

      // Router whose setDefaultModule fails after registration has been mined (e.g. the signer runs out of gas money).
      const passThrough = (target: any, override: (p: PropertyKey) => any) =>
        new Proxy(target, {
          get(t, p) {
            const o = override(p);
            if (o !== undefined) return o;
            const v = t[p];
            return typeof v === "function" ? v.bind(t) : v;
          },
        });
      const faultyRouter = passThrough(router, p =>
        p === "connect"
          ? (signer: any) =>
              passThrough(router.connect(signer), q =>
                q === "setDefaultModule"
                  ? async () => {
                      throw new Error("simulated setDefaultModule failure");
                    }
                  : undefined,
              )
          : undefined,
      );

      await expect(
        registerOrUpdateModule(faultyRouter, govSigner, moduleId, moduleAddr, 0n, "ValidatorModule", {
          setDefault: true,
          pauseAfterRegistration: true,
          guardianSigner: govSigner,
        }),
      ).to.be.rejectedWith(/simulated setDefaultModule failure/);

      const modInfo = await router.modules(moduleId);
      expect(modInfo.addr).to.eq(moduleAddr);
      expect(modInfo.paused).to.eq(true);
    });
  });

  describe("D-03: 014_governance idempotency after timelock admin renunciation", () => {
    beforeEach(async () => {
      await deployments.fixture(["stToken"]);
    });

    it("resumes cleanly when interrupted after timelock admin renunciation and before VoteEscrowV2.transferGov", async () => {
      const ship = await Ship.init(hre);
      const {accounts, deploy} = ship;
      const govSigner = accounts.multiSig ?? accounts.deployer;
      const gov = govSigner.address;

      // Run 014 steps up to renunciation, stopping right before voteEscrow.transferGov.
      const {contract: mockSGT} = await deploy(MockERC20__factory, {
        aliasName: "SGTV2",
        from: accounts.deployer,
        args: ["SharedStake Governance Token", "SGT"],
        log: false,
      });
      const minLocked = ethers.parseEther("1");
      const {contract: voteEscrow} = await deploy(VoteEscrowV2__factory, {
        from: accounts.deployer,
        args: ["Vote Escrowed SGT", "veSGT", mockSGT.target as string, minLocked, gov],
        log: false,
      });
      const {contract: timelock} = await deploy(GovernanceTimelock__factory, {
        from: accounts.deployer,
        args: [1n, [], [], accounts.deployer.address],
        log: false,
      });
      const {contract: governor} = await deploy(SharedStakeGovernor__factory, {
        from: accounts.deployer,
        args: [voteEscrow.target as string, timelock.target as string],
        log: false,
      });

      const PROPOSER_ROLE = await timelock.PROPOSER_ROLE();
      const EXECUTOR_ROLE = await timelock.EXECUTOR_ROLE();
      const CANCELLER_ROLE = await timelock.CANCELLER_ROLE();
      const TIMELOCK_ADMIN_ROLE = await timelock.TIMELOCK_ADMIN_ROLE();

      await (await timelock.connect(accounts.deployer).grantRole(PROPOSER_ROLE, governor.target as string)).wait();
      await (await timelock.connect(accounts.deployer).grantRole(EXECUTOR_ROLE, governor.target as string)).wait();
      await (await timelock.connect(accounts.deployer).grantRole(EXECUTOR_ROLE, gov)).wait();
      await (await timelock.connect(accounts.deployer).grantRole(CANCELLER_ROLE, gov)).wait();
      await (await timelock.connect(accounts.deployer).grantRole(CANCELLER_ROLE, accounts.alice.address)).wait();
      await (await timelock.connect(accounts.deployer).renounceRole(TIMELOCK_ADMIN_ROLE, accounts.deployer.address)).wait();

      expect(await timelock.hasRole(TIMELOCK_ADMIN_ROLE, accounts.deployer.address)).to.eq(false);
      expect(await voteEscrow.gov()).to.eq(gov);

      // Re-run 014 after simulated interruption.
      await deploy014(hre);
      expect(await voteEscrow.gov()).to.eq(timelock.target);

      // Re-running a completed 014 should also be a clean no-op.
      await deploy014(hre);
      expect(await voteEscrow.gov()).to.eq(timelock.target);
    });
  });

  describe("D-04: 018_debtPool wiring and verify-deployment assertion", () => {
    it("018_debtPool does not swallow FeeController.setRecipients failures", async () => {
      await deployments.fixture(["feeController", "stToken", "wstToken", "referralRegistry", "staking-router"]);
      const ship = await Ship.init(hre);
      const govSigner = ship.accounts.multiSig ?? ship.accounts.deployer;
      const feeController = await ship.connect(FeeController__factory);

      // Revoke GOV from govSigner so FeeController.setRecipients reverts.
      const GOV = await feeController.GOV();
      await (await feeController.connect(govSigner).renounceRole(GOV, govSigner.address)).wait();

      await expect(deploy018(hre)).to.be.rejected;
    });

    it("018_debtPool awaits setRecipients and verifies feeController.debtPool() equals DebtPool", async () => {
      await deployments.fixture(["feeController", "stToken", "wstToken", "referralRegistry", "staking-router"]);
      await deploy018(hre);

      const feeController = FeeController__factory.connect((await deployments.get("FeeController")).address, ethers.provider);
      const debtPoolDeployment = await deployments.get("DebtPool");
      expect(await feeController.debtPool()).to.eq(debtPoolDeployment.address);

      // Idempotent re-run succeeds.
      await deploy018(hre);
      expect(await feeController.debtPool()).to.eq(debtPoolDeployment.address);
    });

    it("scripts/verify-deployment.ts checks FeeController.debtPool() == DebtPool", async () => {
      await deployments.fixture(["modular-staking"]);

      const scriptPath = path.resolve(__dirname, "../../../scripts/verify-deployment.ts");
      const content = fs.readFileSync(scriptPath, "utf8");
      expect(content).to.include("verifyDeployment");

      const mod = await import("../../../scripts/verify-deployment");
      const ok = await mod.verifyDeployment(hre);
      expect(ok.configFailures).to.deep.eq([]);

      // 009 saves the adapter under the alias OracleAdapterValidator; a named EOA holding its GOV must be caught.
      {
        const tl = (await deployments.get("GovernanceTimelock")).address;
        const adapter = await ethers.getContractAt("AccessControl", (await deployments.get("OracleAdapterValidator")).address);
        const {deployer} = await hre.getNamedAccounts();
        const GOV = ethers.keccak256(ethers.toUtf8Bytes("GOV"));
        await hre.network.provider.request({method: "hardhat_impersonateAccount", params: [tl]});
        try {
          await hre.network.provider.request({method: "hardhat_setBalance", params: [tl, "0xDE0B6B3A7640000"]});
          const tlSigner = await ethers.getSigner(tl);
          await (await adapter.connect(tlSigner).grantRole(GOV, deployer)).wait();
          const leaked = await mod.verifyDeployment(hre);
          expect(leaked.failures.some((f: any) => f.contractName === "OracleAdapterValidator" && f.role === "GOV")).to.eq(true);
          await (await adapter.connect(tlSigner).revokeRole(GOV, deployer)).wait();
        } finally {
          await hre.network.provider.request({method: "hardhat_stopImpersonatingAccount", params: [tl]});
        }
      }

      // Clear FeeController.debtPool via timelock impersonation and verify failure is detected.
      const timelockAddr = (await deployments.get("GovernanceTimelock")).address;
      const feeControllerAddr = (await deployments.get("FeeController")).address;
      await hre.network.provider.request({method: "hardhat_impersonateAccount", params: [timelockAddr]});
      try {
        await hre.network.provider.send("hardhat_setBalance", [timelockAddr, "0x1000000000000000000"]);
        const timelockSigner = await ethers.getSigner(timelockAddr);
        const feeController = FeeController__factory.connect(feeControllerAddr, timelockSigner);
        const [treasury, operator] = await feeController.getRecipients();
        const referralRegistry = await feeController.referralRegistry();
        await (await feeController.setRecipients(treasury, operator, referralRegistry, ZeroAddress)).wait();
      } finally {
        await hre.network.provider.request({method: "hardhat_stopImpersonatingAccount", params: [timelockAddr]});
      }

      const broken = await mod.verifyDeployment(hre);
      expect(broken.configFailures.some((f: string) => /FeeController\.debtPool/.test(f))).to.eq(true);

      // CLI on a fresh network (no deployments) runs without crashing and FAILS: an empty manifest is not a safe deployment.
      const cli = spawnSync("npx", ["hardhat", "run", "scripts/verify-deployment.ts"], {
        cwd: path.resolve(__dirname, "../../.."),
        encoding: "utf8",
        env: {...process.env, REPORT_GAS: "false"},
      });
      expect(cli.status, `${cli.stdout}\n${cli.stderr}`).to.eq(1);
      expect(cli.stderr).to.include("required deployment missing: StakingRouter");
      expect(`${cli.stdout}${cli.stderr}`).to.not.include("getDeployments");
    });
  });

  describe("ETH-only launch profile (V2_ETH_ONLY)", () => {
    const saved = {...process.env};
    afterEach(() => {
      for (const k of ["V2_ETH_ONLY", "STETH_ADDRESS", "STETH_CHAINLINK_FEED"]) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });

    it("parses the flag", () => {
      delete process.env.V2_ETH_ONLY;
      expect(isEthOnlyLaunch()).to.eq(false);
      process.env.V2_ETH_ONLY = " TRUE ";
      expect(isEthOnlyLaunch()).to.eq(true);
      process.env.V2_ETH_ONLY = "0";
      expect(isEthOnlyLaunch()).to.eq(false);
      process.env.V2_ETH_ONLY = "on";
      expect(isEthOnlyLaunch()).to.eq(true);
      // A typo must not fail open into deploying the stETH module.
      process.env.V2_ETH_ONLY = "ture";
      expect(() => isEthOnlyLaunch()).to.throw(/Invalid V2_ETH_ONLY/);
    });

    it("010 deploys nothing under V2_ETH_ONLY even when stETH and feed are configured", async () => {
      await deployments.fixture(["modular-staking"]);
      expect(await deployments.getOrNull("LSTWrapModule")).to.eq(undefined);
      process.env.STETH_ADDRESS = Wallet.createRandom().address;
      process.env.STETH_CHAINLINK_FEED = Wallet.createRandom().address;
      process.env.V2_ETH_ONLY = "true";
      await deploy010(hre);
      expect(await deployments.getOrNull("LSTWrapModule")).to.eq(undefined);
    });

    it("verify-deployment fails under V2_ETH_ONLY when an LST module deployment exists", async () => {
      await deployments.fixture(["modular-staking"]);
      process.env.V2_ETH_ONLY = "true";
      const mod = await import("../../../scripts/verify-deployment");
      const clean = await mod.verifyDeployment(hre);
      expect(clean.configFailures.filter((f: string) => /V2_ETH_ONLY/.test(f))).to.deep.eq([]);

      await deployments.save("LSTWrapModule", {address: Wallet.createRandom().address, abi: []});
      const dirty = await mod.verifyDeployment(hre);
      expect(dirty.configFailures.some((f: string) => /V2_ETH_ONLY: LSTWrapModule is deployed/.test(f))).to.eq(true);
    });
  });

  describe("timelock signer roles after handover (mutation N8 guard)", () => {
    it("timelockSignerRoleFailures flags a signer that kept EXECUTOR/CANCELLER", async () => {
      await deployments.fixture(["modular-staking"]);
      const mod = await import("../../../scripts/verify-deployment");
      const timelock = (await deployments.get("GovernanceTimelock")).address;
      const named = await getNamedAccounts();
      const signer = named.multiSig ?? named.deployer;
      // Local runs skip the renounce in 015, so the local governance signer still holds both roles.
      const kept = await mod.timelockSignerRoleFailures(hre, timelock, [signer]);
      expect(kept.some((f: string) => /EXECUTOR_ROLE/.test(f))).to.eq(true);
      expect(kept.some((f: string) => /CANCELLER_ROLE/.test(f))).to.eq(true);
      expect(await mod.timelockSignerRoleFailures(hre, timelock, [Wallet.createRandom().address])).to.deep.eq([]);
    });
  });

  describe("positive governance verification", () => {
    it("detects missing timelock and guardian grants and an EOA on a newly checked contract", async () => {
      await deployments.fixture(["modular-staking"]);
      const mod = await import("../../../scripts/verify-deployment");
      const tl = (await deployments.get("GovernanceTimelock")).address;
      const named = await hre.getNamedAccounts();
      await hre.network.provider.request({method: "hardhat_impersonateAccount", params: [tl]});
      try {
        await hre.network.provider.send("hardhat_setBalance", [tl, "0x1000000000000000000"]);
        const signer = await ethers.getSigner(tl);
        const router = await ethers.getContractAt("StakingRouter", (await deployments.get("StakingRouter")).address, signer);
        const registry = await ethers.getContractAt("InstitutionalPolicyRegistry", (await deployments.get("InstitutionalPolicyRegistry")).address, signer);
        const admin = await router.DEFAULT_ADMIN_ROLE();
        const guardian = await router.GUARDIAN();
        const expectedGrants: [string, string][] = [
          ["StakingRouter", "GOV"], ["StakingRouter", "GUARDIAN"],
          ["WithdrawalQueueV2", "ORACLE"], ["InstitutionalPolicyRegistry", "POLICY_ADMIN"],
          ["ReferralCodeRegistry", "CODE_ADMIN"], ["DebtPool", "ADMIN"],
        ];
        for (const [name, role] of expectedGrants) {
          const deployment = await deployments.get(name);
          const contract = await ethers.getContractAt(deployment.abi, deployment.address, signer) as any;
          await (await contract.revokeRole(await contract[role](), tl)).wait();
        }
        await (await router.revokeRole(guardian, named.alice)).wait();
        await (await router.revokeRole(admin, tl)).wait();
        await (await registry.grantRole(await registry.DEFAULT_ADMIN_ROLE(), named.deployer)).wait();
        const contractRoles: [string, string][] = [
          ["DebtPool", "ADMIN"], ["DebtPool", "FEE_CONTROLLER"],
          ["ReferralRegistry", "FEE_CTRL"], ["ReferralRegistry", "ROUTER"],
          ["InstitutionalPolicyRegistry", "POLICY_ADMIN"], ["ReferralCodeRegistry", "CODE_ADMIN"],
          ["OperatorRegistry", "CALLER"],
        ];
        for (const [name, role] of contractRoles) {
          const deployment = await deployments.get(name);
          const contract = await ethers.getContractAt(deployment.abi, deployment.address, signer) as any;
          await (await contract.grantRole(await contract[role](), named.deployer)).wait();
        }
        const result = await mod.verifyDeployment(hre);
        expect(result.configFailures).to.include("StakingRouter: timelock lacks DEFAULT_ADMIN_ROLE");
        expect(result.configFailures).to.include("StakingRouter: guardian lacks GUARDIAN");
        for (const [name, role] of expectedGrants) expect(result.configFailures).to.include(`${name}: timelock lacks ${role}`);
        expect(result.failures.some((f: any) => f.contractName === "InstitutionalPolicyRegistry" && f.role === "DEFAULT_ADMIN_ROLE")).to.eq(true);
        for (const [name, role] of contractRoles) expect(result.failures.some((f: any) => f.contractName === name && f.role === role)).to.eq(true);
      } finally {
        await hre.network.provider.request({method: "hardhat_stopImpersonatingAccount", params: [tl]});
      }
    });

    it("verifies StToken timelock DEFAULT_ADMIN_ROLE and flags EOA DEFAULT_ADMIN_ROLE / PROPOSER_ROLE on GovernanceTimelock", async () => {
      await deployments.fixture(["modular-staking"]);
      const mod = await import("../../../scripts/verify-deployment");
      const tlDeployment = await deployments.get("GovernanceTimelock");
      const tl = tlDeployment.address;
      const named = await hre.getNamedAccounts();

      await hre.network.provider.request({method: "hardhat_impersonateAccount", params: [tl]});
      try {
        await hre.network.provider.send("hardhat_setBalance", [tl, "0x1000000000000000000"]);
        const signer = await ethers.getSigner(tl);
        const stToken = await ethers.getContractAt("StToken", (await deployments.get("StToken")).address, signer);
        const timelock = await ethers.getContractAt("GovernanceTimelock", tl, signer);

        await (await stToken.transferAdmin(named.alice)).wait();
        await (await timelock.grantRole(await timelock.PROPOSER_ROLE(), named.deployer)).wait();

        const result = await mod.verifyDeployment(hre);
        expect(result.configFailures).to.include("StToken: timelock lacks DEFAULT_ADMIN_ROLE");
        expect(
          result.failures.some((f: any) => f.contractName === "GovernanceTimelock" && f.role === "PROPOSER_ROLE" && f.isEOA),
        ).to.eq(true);
      } finally {
        await hre.network.provider.request({method: "hardhat_stopImpersonatingAccount", params: [tl]});
      }

      // Also verify GovernanceTimelock.DEFAULT_ADMIN_ROLE EOA detection using an AccessControl deployment where deployer holds DEFAULT_ADMIN_ROLE.
      const freshAdmin = await (await ethers.getContractFactory("StToken")).deploy();
      await freshAdmin.waitForDeployment();
      await deployments.save("GovernanceTimelock", {
        address: await freshAdmin.getAddress(),
        abi: tlDeployment.abi,
      });
      const adminResult = await mod.verifyDeployment(hre);
      expect(
        adminResult.failures.some(
          (f: any) => f.contractName === "GovernanceTimelock" && f.role === "DEFAULT_ADMIN_ROLE" && f.isEOA,
        ),
      ).to.eq(true);
    });

    it("fails closed when a role explicitly keyed in CONTRACT_ROLES or expected grants is missing from its ABI", async () => {
      await deployments.fixture(["modular-staking"]);
      const mod = await import("../../../scripts/verify-deployment");

      const debtPool = await deployments.get("DebtPool");
      await deployments.save("DebtPool", {
        ...debtPool,
        abi: (debtPool.abi as any[]).filter((f: any) => f.name !== "FEE_CONTROLLER"),
      });

      const queue = await deployments.get("WithdrawalQueueV2");
      await deployments.save("WithdrawalQueueV2", {
        ...queue,
        abi: (queue.abi as any[]).filter((f: any) => f.name !== "ORACLE"),
      });

      const result = await mod.verifyDeployment(hre);
      expect(result.configFailures).to.include("DebtPool: missing FEE_CONTROLLER getter");
      expect(result.configFailures).to.include("WithdrawalQueueV2: missing ORACLE getter");
    });
  });

  describe("verify-deployment role check actually runs (non-enumerable AccessControl)", () => {
    it("reports role holders via hasRole and fails admin-class roles held by an EOA", async () => {
      await deployments.fixture(["modular-staking"]);
      const mod = await import("../../../scripts/verify-deployment");
      const r = await mod.verifyDeployment(hre);
      expect(r.configFailures.filter((f: string) => /role check failed/.test(f))).to.deep.eq([]);
      expect(r.checks.length).to.be.greaterThan(0);
      // Locally the guardian is an EOA named account, so admin-class EOA holders are reported.
      expect(r.failures.some((f: any) => f.role === "GUARDIAN" && f.isEOA)).to.eq(true);
      expect(r.failures.every((f: any) => ["DEFAULT_ADMIN_ROLE", "GOV", "GUARDIAN", "MINTER", "ADMIN", "FEE_CONTROLLER", "FEE_CTRL", "ROUTER", "POLICY_ADMIN", "CODE_ADMIN", "CALLER"].includes(f.role))).to.eq(true);
    });
  });
});
