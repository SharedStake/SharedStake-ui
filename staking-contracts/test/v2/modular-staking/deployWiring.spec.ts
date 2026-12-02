import {ethers, deployments, getNamedAccounts} from "hardhat";
import {expect} from "chai";

const id = (s: string) => ethers.keccak256(ethers.toUtf8Bytes(s));
const ABI = ["function hasRole(bytes32,address) view returns (bool)"];

describe("modular-staking deploy wiring", () => {
  let addr: Record<string, string>;
  let named: Record<string, string>;
  let timelock: string;

  const has = async (name: string, role: string, who: string) => {
    const c = await ethers.getContractAt(ABI, addr[name]);
    return c.hasRole(role === "DEFAULT_ADMIN" ? ethers.ZeroHash : id(role), who);
  };

  before(async () => {
    await deployments.fixture(["modular-staking"]);
    named = await getNamedAccounts();
    const names = [
      "StakingRouter",
      "StakingCore",
      "ValidatorModule",

      "WithdrawalQueueV2",
      "DebtPool",
      "ReferralRegistry",
      "OperatorRegistry",
      "InstitutionalPolicyRegistry",
      "ReferralCodeRegistry",
      "FeeController",
      "GovernanceTimelock",
    ];
    addr = {};
    for (const n of names) addr[n] = (await deployments.get(n)).address;
    timelock = addr.GovernanceTimelock;
  });

  it("router holds fee roles after deploy", async () => {
    expect(await has("ReferralRegistry", "FEE_CTRL", addr.StakingRouter)).to.eq(true);
    expect(await has("DebtPool", "FEE_CONTROLLER", addr.StakingRouter)).to.eq(true);
    expect(await has("ReferralRegistry", "FEE_CTRL", addr.FeeController)).to.eq(false);
    expect(await has("DebtPool", "FEE_CONTROLLER", addr.FeeController)).to.eq(false);
  });

  it("timelock holds DebtPool admin and the signer does not", async () => {
    expect(await has("DebtPool", "ADMIN", timelock)).to.eq(true);
    expect(await has("DebtPool", "ADMIN", named.multiSig)).to.eq(false);
  });

  it("guardian account holds GUARDIAN on router, modules and queue", async () => {
    for (const n of ["StakingRouter", "ValidatorModule", "WithdrawalQueueV2"]) {
      expect(await has(n, "GUARDIAN", named.alice), n).to.eq(true);
      expect(await has(n, "GUARDIAN", timelock), n).to.eq(true);
      expect(await has(n, "GUARDIAN", named.multiSig), n).to.eq(false);
    }
  });

  it("admin-type roles sit with the timelock", async () => {
    expect(await has("WithdrawalQueueV2", "ORACLE", timelock)).to.eq(true);
    expect(await has("InstitutionalPolicyRegistry", "POLICY_ADMIN", timelock)).to.eq(true);
    expect(await has("ReferralCodeRegistry", "CODE_ADMIN", timelock)).to.eq(true);
  });

  it("signer holds none of the moved roles", async () => {
    const moved: [string, string][] = [
      ["WithdrawalQueueV2", "ORACLE"],
      ["ValidatorModule", "NODE_OPERATOR"],
      ["StakingCore", "NODE_OPERATOR"],
      ["OperatorRegistry", "CALLER"],
      ["InstitutionalPolicyRegistry", "POLICY_ADMIN"],
      ["ReferralCodeRegistry", "CODE_ADMIN"],
    ];
    for (const [n, r] of moved) expect(await has(n, r, named.multiSig), `${n}.${r}`).to.eq(false);
  });

  it("keeper holds node operator roles and the module holds CALLER", async () => {
    expect(await has("ValidatorModule", "NODE_OPERATOR", named.bob)).to.eq(true);
    expect(await has("StakingCore", "NODE_OPERATOR", named.bob)).to.eq(true);
    expect(await has("OperatorRegistry", "CALLER", addr.ValidatorModule)).to.eq(true);
  });

  it("deployer holds no privileged role on the timelock", async () => {
    const tl = await ethers.getContractAt(
      [
        "function hasRole(bytes32,address) view returns (bool)",
        "function TIMELOCK_ADMIN_ROLE() view returns (bytes32)",
        "function PROPOSER_ROLE() view returns (bytes32)",
        "function EXECUTOR_ROLE() view returns (bytes32)",
        "function CANCELLER_ROLE() view returns (bytes32)",
      ],
      timelock,
    );
    for (const r of ["TIMELOCK_ADMIN_ROLE", "PROPOSER_ROLE", "EXECUTOR_ROLE", "CANCELLER_ROLE"]) {
      expect(await tl.hasRole(await (tl as any)[r](), named.deployer), r).to.eq(false);
    }
    expect(await tl.hasRole(ethers.ZeroHash, named.deployer)).to.eq(false);
    expect(await tl.hasRole(await tl.TIMELOCK_ADMIN_ROLE(), timelock)).to.eq(true);
  });

  it("deployer holds no role on any deployed AccessControl contract", async () => {
    const all = await deployments.all();
    let checked = 0;
    for (const [name, d] of Object.entries(all)) {
      const fns = (d.abi as any[]).filter(
        f =>
          f.type === "function" &&
          f.stateMutability === "view" &&
          f.inputs.length === 0 &&
          f.outputs?.length === 1 &&
          f.outputs[0].type === "bytes32" &&
          /^[A-Z][A-Z0-9_]*$/.test(f.name),
      );
      if (!(d.abi as any[]).some(f => f.name === "hasRole")) continue;
      const c = await ethers.getContractAt(d.abi as any, d.address);
      expect(await c.hasRole(ethers.ZeroHash, named.deployer), `${name}.DEFAULT_ADMIN`).to.eq(false);
      for (const f of fns) {
        // Local fixture: deployer is the sole oracle submitter and the contract refuses removing the last one.
        if (f.name === "SUBMITTER" && /Oracle/.test(name)) continue;
        expect(await c.hasRole(await (c as any)[f.name](), named.deployer), `${name}.${f.name}`).to.eq(false);
      }
      checked++;
    }
    expect(checked).to.be.greaterThan(8);
  });
});
