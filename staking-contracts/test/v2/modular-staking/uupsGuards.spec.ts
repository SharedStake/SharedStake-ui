/**
 * UUPS guards for the four upgradeable V3 contracts: upgradeToAndCall is GOV-only, the bare
 * implementation has initializers disabled, a proxy cannot be re-initialized, and the
 * OpenZeppelin upgrade-safety validator accepts each implementation.
 */
import {ethers, upgrades} from "hardhat";
import {expect} from "chai";
import {SignerWithAddress} from "@nomicfoundation/hardhat-ethers/signers";
import {routerFactory, ROUTER_UNSAFE} from "./helpers/routerFactory";

const GOV = ethers.keccak256(ethers.toUtf8Bytes("GOV"));
const MOD_ID = ethers.keccak256(ethers.toUtf8Bytes("UUPS_GUARDS_MODULE"));

describe("UUPS guards (StakingRouter, ValidatorModule, LSTWrapModule, OperatorRegistry)", () => {
  let gov: SignerWithAddress, outsider: SignerWithAddress;
  before(async () => {
    [, gov, outsider] = await ethers.getSigners();
  });

  type Case = {name: string; args: () => Promise<any[]>};
  const cases: Case[] = [
    {
      name: "StakingRouter",
      args: async () => [(await (await ethers.getContractFactory("StToken")).deploy()).target, gov.address],
    },
    {
      name: "ValidatorModule",
      args: async () => [
        outsider.address,
        MOD_ID,
        gov.address,
        (await (await ethers.getContractFactory("MockBeaconDeposit")).deploy()).target,
      ],
    },
    {
      name: "LSTWrapModule",
      args: async () => [
        outsider.address,
        MOD_ID,
        (await (await ethers.getContractFactory("MockERC20")).deploy("L", "L")).target,
        gov.address,
      ],
    },
    {
      name: "OperatorRegistry",
      args: async () => [(await (await ethers.getContractFactory("MockERC20")).deploy("S", "S")).target, gov.address],
    },
  ];

  for (const c of cases) {
    describe(c.name, () => {
      let factory: any, proxy: any, args: any[];
      // StakingRouter links the StakingRouterFees library.
      const opts = c.name === "StakingRouter" ? {...ROUTER_UNSAFE, kind: "uups" as const} : {kind: "uups" as const};
      beforeEach(async () => {
        factory = c.name === "StakingRouter" ? await routerFactory() : await ethers.getContractFactory(c.name);
        args = await c.args();
        proxy = await upgrades.deployProxy(factory, args, opts);
      });

      it("upgradeToAndCall by non-GOV reverts with the role error (and upgradeTo too)", async () => {
        const impl = await factory.deploy();
        const err = `AccessControl: account ${outsider.address.toLowerCase()} is missing role ${GOV}`;
        await expect(proxy.connect(outsider).upgradeToAndCall(impl.target, "0x")).to.be.revertedWith(err);
        await expect(proxy.connect(outsider).upgradeTo(impl.target)).to.be.revertedWith(err);
      });

      it("initialize() on the bare implementation reverts (initializers disabled)", async () => {
        const implAddr = await upgrades.erc1967.getImplementationAddress(await proxy.getAddress());
        const impl = factory.attach(implAddr);
        await expect(impl.initialize(...args)).to.be.revertedWith("Initializable: contract is already initialized");
      });

      it("initialize() a second time on the proxy reverts", async () => {
        await expect(proxy.initialize(...args)).to.be.revertedWith("Initializable: contract is already initialized");
      });

      it("OpenZeppelin validateImplementation accepts the implementation (storage/upgrade safety)", async () => {
        await upgrades.validateImplementation(factory, opts);
      });

      it("storage layout is compatible with itself (validateUpgrade)", async () => {
        await upgrades.validateUpgrade(factory, factory, opts);
      });
    });
  }
});
