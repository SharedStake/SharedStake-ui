/**
 * Post-handover role state after the full local hardhat-deploy fixture (no RPC, no keys).
 * Asserts the deployer holds no DEFAULT_ADMIN/GOV/GUARDIAN on governed V3 contracts and the
 * GovernanceTimelock holds them. Any other role the deployer still holds is printed, not asserted.
 */
import {deployments, ethers, getNamedAccounts} from "hardhat";
import {expect} from "chai";
import hre from "hardhat";
import {leftoverRoles} from "../../../helpers/roleHandover";

const GOVERNED = [
  "FeeController", "StakingCore", "WithdrawalQueueV2", "OracleAdapterValidator", "StakingRouter",
  "ValidatorModule", "LSTWrapModule", "QuorumOracleAdapter", "InstitutionalPolicyRegistry",
  "ReferralRegistry", "ReferralCodeRegistry", "DebtPool", "OperatorRegistry",
];
const ABI = [
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function hasRole(bytes32,address) view returns (bool)",
];
const NAMED_ROLES = [
  "GOV", "GUARDIAN", "ORACLE", "SUBMITTER", "NODE_OPERATOR", "CALLER", "ADMIN", "FEE_CTRL",
  "FEE_CONTROLLER", "ROUTER", "CODE_ADMIN", "POLICY_ADMIN",
];

describe("post-handover role state (full local deploy fixture)", function () {
  this.timeout(600_000);
  const found: {name: string; address: string}[] = [];
  let deployer: string;
  let timelock: string;

  before(async () => {
    await deployments.fixture(["modular-staking"]);
    deployer = (await getNamedAccounts()).deployer;
    timelock = (await deployments.get("GovernanceTimelock")).address;
    for (const name of GOVERNED) {
      const d = await deployments.getOrNull(name);
      if (d) found.push({name, address: d.address});
    }
  });

  it("deploys the governed contracts", () => {
    // Guard against a vacuous pass: the fixture must actually have produced the core contracts.
    const names = found.map(f => f.name);
    for (const n of ["StakingRouter", "ValidatorModule", "StakingCore", "FeeController"]) expect(names).to.include(n);
    console.log(`    governed contracts found: ${names.join(", ")}`);
    console.log(`    missing from fixture: ${GOVERNED.filter(g => !names.includes(g)).join(", ") || "none"}`);
  });

  it("deployer holds no DEFAULT_ADMIN/GOV/GUARDIAN; timelock holds them", async () => {
    for (const {name, address} of found) {
      const c = new ethers.Contract(address, [
        ...ABI, "function GOV() view returns (bytes32)", "function GUARDIAN() view returns (bytes32)",
      ], ethers.provider);
      const roles: Record<string, string> = {DEFAULT_ADMIN_ROLE: await c.DEFAULT_ADMIN_ROLE()};
      for (const r of ["GOV", "GUARDIAN"]) {
        try { roles[r] = await c[r](); } catch { /* contract has no such role */ }
      }
      for (const [label, role] of Object.entries(roles)) {
        expect(await c.hasRole(role, deployer), `${name}: deployer still has ${label}`).to.equal(false);
        expect(await c.hasRole(role, timelock), `${name}: timelock lacks ${label}`).to.equal(true);
      }
    }
  });

  it("prints other roles the deployer and the pre-handover gov signer still hold (informational)", async () => {
    const multiSig = (await getNamedAccounts()).multiSig;
    for (const [label, who] of [["deployer", deployer], ["multiSig (handover signer)", multiSig]]) {
      const left: string[] = [];
      for (const {name, address} of found) {
        for (const r of NAMED_ROLES) {
          const c = new ethers.Contract(address, [...ABI, `function ${r}() view returns (bytes32)`], ethers.provider);
          try {
            const role = await c[r]();
            if (await c.hasRole(role, who)) left.push(`${name}.${r}`);
          } catch { /* role not defined on this contract */ }
        }
      }
      console.log(`    ${label} ${who} still holds: ${left.length ? left.join(", ") : "none"}`);
    }
  });
  it("015's leftover scan sees the signer's timelock EXECUTOR/CANCELLER (so its non-local postcondition fails if renounce is skipped)", async () => {
    // Locally the fixture keeps these two roles on the gov signer on purpose; off local networks 015 renounces them and
    // its postcondition rejects any leftover that is not allow-listed. This pins the detection half of that guard (N8).
    const named = await getNamedAccounts();
    const signer = named.multiSig ?? named.deployer;
    const left = await leftoverRoles(hre as any, signer);
    expect(left).to.include("GovernanceTimelock.EXECUTOR_ROLE");
    expect(left).to.include("GovernanceTimelock.CANCELLER_ROLE");
  });
});
