import hre, {ethers, deployments, getNamedAccounts} from "hardhat";
import {spawnSync} from "child_process";
import {leftoverRoles} from "../../../helpers/roleHandover";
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

  // Explicit allowlists. Local fixture exceptions: the deployer is the sole oracle submitter and the adapters refuse
  // removing the last one (CannotRemoveLastSubmitter); the local signer keeps timelock EXECUTOR/CANCELLER for tests.
  // Non-local networks have no exceptions beyond env-listed submitters (see the 015 post-condition).
  it("sweep: deployer holds only allowlisted leftovers", async () => {
    const allow = ["OracleAdapterValidator.SUBMITTER", "QuorumOracleAdapter.SUBMITTER"];
    expect(await leftoverRoles(hre, named.deployer)).to.deep.eq(allow.slice().sort());
  });

  it("sweep: signer (multiSig) holds only allowlisted leftovers, including getter-only contracts", async () => {
    const allow = ["GovernanceTimelock.CANCELLER_ROLE", "GovernanceTimelock.EXECUTOR_ROLE"];
    const left = await leftoverRoles(hre, named.multiSig);
    expect(left).to.deep.eq(allow);
    // MigrationHelper GOV() and VoteEscrowV2 gov() are read through their own getters.
    const mh = await ethers.getContractAt(
      ["function GOV() view returns (address)"],
      (await deployments.get("MigrationHelper")).address,
    );
    expect(await mh.GOV()).to.eq(timelock);
    const ve = await ethers.getContractAt(
      ["function gov() view returns (address)"],
      (await deployments.get("VoteEscrowV2")).address,
    );
    expect(await ve.gov()).to.eq(timelock);
  });

  it("guardian holds timelock CANCELLER", async () => {
    const tl = await ethers.getContractAt(ABI, timelock);
    expect(await tl.hasRole(id("CANCELLER_ROLE"), named.alice)).to.eq(true);
  });

  it("single-key topology (localhost-like): fixture deploys, falls back to fixed guardian/keeper", function () {
    this.timeout(600000);
    const r = spawnSync("npx", ["hardhat", "deploy", "--network", "hardhat", "--tags", "modular-staking"], {
      env: {...process.env, DEPLOY_SINGLE_KEY: "1"},
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    const out = `${r.stdout}\n${r.stderr}`;
    expect(r.status, out.slice(-3000)).to.eq(0);
    expect(out).to.match(/Post-condition verified/);
  });
});
