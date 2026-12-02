import {DeployFunction} from "hardhat-deploy/types";
import {keccak256, toUtf8Bytes} from "ethers";
import Ship from "../utils/ship";
import {StToken__factory} from "../types";
import {waitForMined} from "../helpers/moduleDeployment";
import {envValue, leftoverRoles, preflightEnv, resolveHandoverParties} from "../helpers/roleHandover";

const ACCESS_CONTROL_ABI = [
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function grantRole(bytes32 role, address account)",
  "function revokeRole(bytes32 role, address account)",
  "function GOV() view returns (bytes32)",
  "function GUARDIAN() view returns (bytes32)",
];

const GOVERNED_DEPLOYMENTS = [
  "FeeController",
  "StakingCore",
  "WithdrawalQueueV2",
  "OracleAdapterValidator",
  "StakingRouter",
  "ValidatorModule",
  // "DVTModule" — deferred to feat/dvt-module (PR 381)
  "LSTWrapModule",
  "QuorumOracleAdapter",
  "InstitutionalPolicyRegistry",
  "ReferralRegistry",
  "ReferralCodeRegistry",
  "DebtPool",
  "OperatorRegistry",
];

async function grantRoleIfNeeded(contract: any, role: string, holder: string, label: string) {
  if (!(await contract.hasRole(role, holder))) {
    await waitForMined(contract.grantRole(role, holder));
    console.log(`  granted ${label} -> ${holder}`);
  }
}

async function revokeRoleIfPresent(contract: any, role: string, holder: string, label: string) {
  if (await contract.hasRole(role, holder)) {
    await waitForMined(contract.revokeRole(role, holder));
    console.log(`  revoked ${label} <- ${holder}`);
  }
}

const ethers_id = (name: string) => keccak256(toUtf8Bytes(name));

async function revokeRenounce(contract: any, role: string, holder: string, label: string) {
  if (await contract.hasRole(role, holder)) {
    await waitForMined(contract.renounceRole(role, holder));
    console.log(`  renounced ${label} <- ${holder}`);
  }
}

const sameAddr = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const func: DeployFunction = async hre => {
  const ship = await Ship.init(hre);
  const {accounts, address} = ship;
  const isLocal = hre.network.tags.hardhat || hre.network.name === "localhost";

  // Preflight: all env must be valid before any transaction on non-local networks.
  if (!isLocal) preflightEnv();

  const timelockDeployment = await hre.deployments.getOrNull("GovernanceTimelock");
  if (!timelockDeployment) {
    if (isLocal) {
      console.log("  GovernanceTimelock not deployed; skipping governance handover on local network.");
      return;
    }
    throw new Error("GovernanceTimelock not deployed; refusing to skip handover on non-local network.");
  }

  const timelock = timelockDeployment.address;
  const govSigner = accounts.multiSig ?? accounts.deployer;
  const gov = govSigner.address;

  // Guardian (pause / queue finalize) and keeper (operational hot roles) must be separate from the timelock.
  // Non-local: env only. Local: named alice/bob, else env, else fixed test addresses (localhost has one key).
  const {guardian, keeper} = await resolveHandoverParties({
    namedGuardian: accounts.alice?.address,
    namedKeeper: accounts.bob?.address,
    deployer: accounts.deployer.address,
    signer: gov,
    timelock,
    isLocal: !!isLocal,
    getCode: a => hre.ethers.provider.getCode(a),
  });
  console.log(`  Governance handover target timelock: ${timelock}`);
  console.log(`  Current privileged signer: ${gov}`);

  // StToken uses transferAdmin() instead of constructor-assigned GOV role.
  // When accounts.multiSig is set, govSigner = multiSig, but the StToken DEFAULT_ADMIN_ROLE
  // was granted to the deployer at construction time. Check both addresses.
  const stTokenAddress = await address(StToken__factory);
  if (stTokenAddress) {
    const stToken = await ship.connect(StToken__factory, stTokenAddress);
    const defaultAdmin = await stToken.DEFAULT_ADMIN_ROLE();
    const deployerAddress = accounts.deployer.address;
    const signerIsAdmin = await stToken.hasRole(defaultAdmin, gov);
    const deployerIsAdmin = deployerAddress !== gov && (await stToken.hasRole(defaultAdmin, deployerAddress));
    const timelockIsAdmin = await stToken.hasRole(defaultAdmin, timelock);

    if ((signerIsAdmin || deployerIsAdmin) && !timelockIsAdmin) {
      // Use whichever account currently holds DEFAULT_ADMIN_ROLE to perform the transfer.
      const adminSigner = signerIsAdmin ? govSigner : accounts.deployer;
      console.log("  Transferring StToken admin to GovernanceTimelock...");
      await waitForMined(stToken.connect(adminSigner).transferAdmin(timelock));
      if (!(await stToken.hasRole(defaultAdmin, timelock))) {
        throw new Error("StToken admin handover failed");
      }
      console.log("  StToken admin handover verified.");
    }
  }

  // M5: Revoke bootstrap ORACLE from deployer/gov on StakingCore before DEFAULT_ADMIN is handed off.
  // The bootstrap role was granted by 004_stakingCore.ts for pre-adapter testing and must be
  // revoked before mainnet launch so gov cannot bypass OracleAdapter sanity checks.
  const stakingCoreDeployment = await hre.deployments.getOrNull("StakingCore");
  const oracleAdapterDeployment = await hre.deployments.getOrNull("OracleAdapterValidator");
  if (stakingCoreDeployment && oracleAdapterDeployment) {
    const stakingCoreAbi = [...ACCESS_CONTROL_ABI, "function ORACLE() view returns (bytes32)"];
    const stakingCoreContract = await hre.ethers.getContractAt(
      stakingCoreAbi,
      stakingCoreDeployment.address,
      govSigner,
    );
    const ORACLE = await (stakingCoreContract as any).ORACLE();
    await revokeRoleIfPresent(stakingCoreContract, ORACLE, gov, "StakingCore.ORACLE (bootstrap)");
    if (accounts.deployer.address !== gov) {
      await revokeRoleIfPresent(
        stakingCoreContract,
        ORACLE,
        accounts.deployer.address,
        "StakingCore.ORACLE (bootstrap deployer)",
      );
    }
  }

  // Admin-type and operational roles that the main loop does not cover. These are role-specific
  // (not DEFAULT_ADMIN) so they are migrated first, while the signer still holds DEFAULT_ADMIN.
  const roleMoves: {name: string; role: string; to: string}[] = [
    {name: "WithdrawalQueueV2", role: "ORACLE", to: timelock},
    {name: "WithdrawalQueueV2", role: "FINALIZER", to: keeper},
    {name: "InstitutionalPolicyRegistry", role: "POLICY_ADMIN", to: timelock},
    {name: "ReferralCodeRegistry", role: "CODE_ADMIN", to: timelock},
    {name: "ValidatorModule", role: "NODE_OPERATOR", to: keeper},
    {name: "StakingCore", role: "NODE_OPERATOR", to: keeper},
    {name: "OperatorRegistry", role: "CALLER", to: ""},
  ];
  for (const m of roleMoves) {
    const d = await hre.deployments.getOrNull(m.name);
    if (!d) continue;
    const c = await hre.ethers.getContractAt(
      [...ACCESS_CONTROL_ABI, `function ${m.role}() view returns (bytes32)`],
      d.address,
      govSigner,
    );
    const role = await (c as any)[m.role]();
    if (m.to) await grantRoleIfNeeded(c, role, m.to, `${m.name}.${m.role}`);
    if (!sameAddr(gov, m.to)) await revokeRoleIfPresent(c, role, gov, `${m.name}.${m.role}`);
  }
  // OperatorRegistry.CALLER belongs to ValidatorModule (grantCaller in 020); make sure it holds it.
  const opReg = await hre.deployments.getOrNull("OperatorRegistry");
  const valMod = await hre.deployments.getOrNull("ValidatorModule");
  if (opReg && valMod) {
    const c = await hre.ethers.getContractAt(
      [...ACCESS_CONTROL_ABI, "function CALLER() view returns (bytes32)"],
      opReg.address,
      govSigner,
    );
    await grantRoleIfNeeded(c, await (c as any).CALLER(), valMod.address, "OperatorRegistry.CALLER");
  }

  // Deployer should not keep single-submitter oracle roles beyond the configured submitter set.
  if (!isLocal) {
    const configured = (envValue(["V2_ORACLE_SUBMITTER_ADDRESSES", "ORACLE_SUBMITTER_ADDRESSES"]) ?? "")
      .split(",")
      .map(a => a.trim().toLowerCase())
      .filter(Boolean);
    if (!configured.includes(accounts.deployer.address.toLowerCase())) {
      for (const name of ["OracleAdapterValidator", "QuorumOracleAdapter"]) {
        const d = await hre.deployments.getOrNull(name);
        if (!d) continue;
        const c = await hre.ethers.getContractAt(
          [...ACCESS_CONTROL_ABI, "function SUBMITTER() view returns (bytes32)"],
          d.address,
          govSigner,
        );
        await revokeRoleIfPresent(c, await (c as any).SUBMITTER(), accounts.deployer.address, `${name}.SUBMITTER`);
      }
    }
  }

  const skippedLocal = new Set<string>();
  for (const deploymentName of GOVERNED_DEPLOYMENTS) {
    const deployment = await hre.deployments.getOrNull(deploymentName);
    if (!deployment) continue;

    const contract = await hre.ethers.getContractAt(ACCESS_CONTROL_ABI, deployment.address, govSigner);
    const defaultAdminRole = await contract.DEFAULT_ADMIN_ROLE();
    const signerIsDefaultAdmin = await contract.hasRole(defaultAdminRole, gov);

    if (!signerIsDefaultAdmin) {
      if (await contract.hasRole(defaultAdminRole, timelock)) {
        console.log(`  ${deploymentName}: already handed over to timelock; skipping (idempotent re-run).`);
        continue;
      }
      if (isLocal) {
        console.log(
          `  ${deploymentName}: signer lacks DEFAULT_ADMIN_ROLE; skipping immediate migration on local network.`,
        );
        skippedLocal.add(deploymentName);
        continue;
      }
      throw new Error(
        `${deploymentName}: signer lacks DEFAULT_ADMIN_ROLE; refusing partial handover on non-local network.`,
      );
    }

    console.log(`  ${deploymentName}: migrating roles to timelock...`);
    await grantRoleIfNeeded(contract, defaultAdminRole, timelock, "DEFAULT_ADMIN_ROLE");

    // Decide from the deployed ABI which roles exist; a failing read then throws instead of skipping.
    const abiHas = (fn: string) =>
      (deployment.abi as any[]).some(
        f => f.type === "function" && f.name === fn && f.inputs.length === 0 && f.outputs?.[0]?.type === "bytes32",
      );

    if (abiHas("GOV")) {
      const govRole = await contract.GOV();
      await grantRoleIfNeeded(contract, govRole, timelock, "GOV");
      if (!sameAddr(gov, timelock)) await revokeRoleIfPresent(contract, govRole, gov, "GOV");
    }

    if (abiHas("GUARDIAN")) {
      const guardianRole = await contract.GUARDIAN();
      await grantRoleIfNeeded(contract, guardianRole, timelock, "GUARDIAN");
      await grantRoleIfNeeded(contract, guardianRole, guardian, "GUARDIAN (guardian multisig)");
      if (!sameAddr(gov, timelock)) await revokeRoleIfPresent(contract, guardianRole, gov, "GUARDIAN");
    }

    if (deploymentName === "DebtPool") {
      const adminRole = await (
        await hre.ethers.getContractAt(["function ADMIN() view returns (bytes32)"], deployment.address)
      ).ADMIN();
      await grantRoleIfNeeded(contract, adminRole, timelock, "DebtPool.ADMIN");
      if (!sameAddr(gov, timelock)) await revokeRoleIfPresent(contract, adminRole, gov, "DebtPool.ADMIN");
    }

    if (gov.toLowerCase() !== timelock.toLowerCase()) {
      await revokeRoleIfPresent(contract, defaultAdminRole, gov, "DEFAULT_ADMIN_ROLE");
    }
  }

  // Non-local: the signer keeps no privileged role. 014 granted it timelock EXECUTOR/CANCELLER only so it could
  // act until now; the Governor (EXECUTOR) and guardian (CANCELLER) hold them. Local fixtures keep them for tests.
  const timelockContract = await hre.ethers.getContractAt(
    [...ACCESS_CONTROL_ABI, "function renounceRole(bytes32 role, address account)"],
    timelock,
    govSigner,
  );
  const EXECUTOR = ethers_id("EXECUTOR_ROLE");
  const CANCELLER = ethers_id("CANCELLER_ROLE");
  if (!isLocal) {
    await revokeRenounce(timelockContract, EXECUTOR, gov, "Timelock.EXECUTOR");
    await revokeRenounce(timelockContract, CANCELLER, gov, "Timelock.CANCELLER");
  }

  // Post-condition: throw unless the end state is what the guide promises.
  const problems: string[] = [];
  const submitters = (envValue(["V2_ORACLE_SUBMITTER_ADDRESSES", "ORACLE_SUBMITTER_ADDRESSES"]) ?? "")
    .split(",")
    .map(a => a.trim().toLowerCase())
    .filter(Boolean);
  const holders: [string, string][] = [
    ["signer", gov],
    ["deployer", accounts.deployer.address],
  ];
  for (const [who, addr] of holders) {
    const allow = new Set<string>();
    const isDeployer = sameAddr(addr, accounts.deployer.address);
    const isSigner = sameAddr(addr, gov);
    // Oracle adapters refuse removing their last submitter; allowed locally or when env lists the deployer.
    if (isDeployer && (isLocal || submitters.includes(addr.toLowerCase()))) {
      allow.add("OracleAdapterValidator.SUBMITTER");
      allow.add("QuorumOracleAdapter.SUBMITTER");
    }
    if (isLocal && isSigner) {
      allow.add("GovernanceTimelock.EXECUTOR_ROLE");
      allow.add("GovernanceTimelock.CANCELLER_ROLE");
    }
    for (const left of await leftoverRoles(hre as any, addr)) {
      if (!allow.has(left)) problems.push(`${who} ${addr} still holds ${left}`);
    }
  }
  const guardianRoleNames = new Map<string, string>();
  for (const name of GOVERNED_DEPLOYMENTS) {
    const d = await hre.deployments.getOrNull(name);
    if (!d || skippedLocal.has(name)) continue;
    const c = await hre.ethers.getContractAt(ACCESS_CONTROL_ABI, d.address);
    if (!(await c.hasRole(await c.DEFAULT_ADMIN_ROLE(), timelock)))
      problems.push(`timelock lacks DEFAULT_ADMIN on ${name}`);
    if ((d.abi as any[]).some(f => f.name === "GUARDIAN" && f.inputs?.length === 0)) {
      guardianRoleNames.set(name, await c.GUARDIAN());
      if (!(await c.hasRole(guardianRoleNames.get(name)!, guardian)))
        problems.push(`guardian lacks GUARDIAN on ${name}`);
    }
  }
  if (stTokenAddress) {
    const st = await hre.ethers.getContractAt(ACCESS_CONTROL_ABI, stTokenAddress);
    if (!(await st.hasRole(await st.DEFAULT_ADMIN_ROLE(), timelock)))
      problems.push("timelock lacks DEFAULT_ADMIN on StToken");
  }
  if (!(await timelockContract.hasRole(CANCELLER, guardian))) problems.push("guardian lacks timelock CANCELLER");
  if (problems.length) throw new Error(`Governance handover post-condition failed:\n  ${problems.join("\n  ")}`);
  console.log(
    "  Post-condition verified: signer/deployer hold only allowlisted roles; guardian and timelock in place.",
  );

  console.log("  Governance handover pass complete.");
};

export default func;
func.tags = ["modular-staking", "governance-handover"];
func.dependencies = [
  "stToken",
  "feeController",
  "stakingCore",
  "withdrawalQueueV2",
  "oracle-validator",
  "staking-router",
  "validator-module",
  "dvt-module",
  "lst-wrap",
  "quorum-oracle",
  "referral-code-registry",
  "referral-code-wiring",
  "referralRegistry",
  "debtPool",
  "institutionalPolicyRegistry",
  "operator-registry",
  "migration",
  "governance",
];
