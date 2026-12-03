import hre, {deployments, ethers} from "hardhat";
import {expect} from "chai";
import {parseEther} from "ethers";
import Ship from "../../../utils/ship";
import {
  MockBeaconDeposit__factory,
  StakingRouter__factory,
  StToken__factory,
  ValidatorModule__factory,
} from "../../../types";
import {registerOrUpdateModule} from "../../../helpers/moduleDeployment";

// Fable review A-3: after a failed post-registration step, the dark-launch pause leaves the module paused with
// no router shares. A rerun must stop with the manual recovery message, not a bare ModulePaused revert.
describe("module deploy rerun after a failed seed (paused, unseeded)", () => {
  beforeEach(async () => {
    await deployments.fixture(["staking-router", "withdrawalQueueV2"]);
  });

  it("refuses to unpause and names the manual recovery", async () => {
    const ship = await Ship.init(hre);
    const router = await ship.connect(StakingRouter__factory);
    const stToken = await ship.connect(StToken__factory);
    const govSigner = ship.accounts.multiSig ?? ship.accounts.deployer;
    const {contract: beaconDeposit} = await ship.deploy(MockBeaconDeposit__factory, {
      from: ship.accounts.deployer,
      log: false,
    });
    const moduleId = ethers.keccak256(ethers.toUtf8Bytes("TEST_SEED_RERUN_MODULE"));
    const Factory = await ethers.getContractFactory("ValidatorModule", ship.accounts.deployer);
    const proxy = await hre.upgrades.deployProxy(
      Factory,
      [router.target, moduleId, govSigner.address, beaconDeposit.target],
      {
        kind: "uups",
        initializer: "initialize",
      },
    );
    await proxy.waitForDeployment();
    const moduleAddr = await proxy.getAddress();
    const vm = ValidatorModule__factory.connect(moduleAddr, ship.accounts.deployer);
    await router
      .connect(govSigner)
      .setModuleCodeHashAllowed(await vm.moduleType(), await vm.implementationCodeHash(), true);

    // State a failed first run leaves behind: registered, paused, no shares.
    await registerOrUpdateModule(router, govSigner, moduleId, moduleAddr, 0n, "ValidatorModule", {
      pauseAfterRegistration: true,
      guardianSigner: govSigner,
    });
    expect((await router.modules(moduleId)).paused).to.eq(true);
    expect(await stToken.getTotalShares()).to.eq(0n);

    await expect(
      registerOrUpdateModule(router, govSigner, moduleId, moduleAddr, 0n, "ValidatorModule", {
        pauseAfterRegistration: true,
        guardianSigner: govSigner,
        seed: {signer: ship.accounts.deployer, amountWei: parseEther("0.01"), stToken},
      }),
    ).to.be.rejectedWith(/paused and the router has no shares/);
    expect((await router.modules(moduleId)).paused).to.eq(true);
  });

  it("checks paused-and-unseeded state before mutating defaultModuleId when setDefault is true", async () => {
    const ship = await Ship.init(hre);
    const router = await ship.connect(StakingRouter__factory);
    const stToken = await ship.connect(StToken__factory);
    const govSigner = ship.accounts.multiSig ?? ship.accounts.deployer;
    const {contract: beaconDeposit} = await ship.deploy(MockBeaconDeposit__factory, {
      from: ship.accounts.deployer,
      log: false,
    });
    const moduleId = ethers.keccak256(ethers.toUtf8Bytes("TEST_SEED_RERUN_DEFAULT_MODULE"));
    const Factory = await ethers.getContractFactory("ValidatorModule", ship.accounts.deployer);
    const proxy = await hre.upgrades.deployProxy(
      Factory,
      [router.target, moduleId, govSigner.address, beaconDeposit.target],
      {
        kind: "uups",
        initializer: "initialize",
      },
    );
    await proxy.waitForDeployment();
    const moduleAddr = await proxy.getAddress();
    const vm = ValidatorModule__factory.connect(moduleAddr, ship.accounts.deployer);
    await router
      .connect(govSigner)
      .setModuleCodeHashAllowed(await vm.moduleType(), await vm.implementationCodeHash(), true);

    // Simulate a previous run that registered and paused the module before setDefaultModule succeeded.
    await registerOrUpdateModule(router, govSigner, moduleId, moduleAddr, 0n, "ValidatorModule", {
      pauseAfterRegistration: true,
      guardianSigner: govSigner,
    });
    expect(await router.defaultModuleId()).to.eq(ethers.ZeroHash);
    expect((await router.modules(moduleId)).paused).to.eq(true);
    expect(await stToken.getTotalShares()).to.eq(0n);

    const seedWei = parseEther("0.01");
    await expect(
      registerOrUpdateModule(router, govSigner, moduleId, moduleAddr, 0n, "ValidatorModule", {
        setDefault: true,
        pauseAfterRegistration: true,
        guardianSigner: govSigner,
        seed: {signer: ship.accounts.deployer, amountWei: seedWei, stToken},
      }),
    ).to.be.rejectedWith(new RegExp(`paused and the router has no shares.*value: ${seedWei} wei in one private bundle \\(or atomic batch\\)`));

    expect(await router.defaultModuleId()).to.eq(ethers.ZeroHash);
    expect((await router.modules(moduleId)).paused).to.eq(true);
  });
});
