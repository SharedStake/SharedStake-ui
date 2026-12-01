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
});
