import hre from "hardhat";
import type {HardhatRuntimeEnvironment} from "hardhat/types";
import {GOVERNED_DEPLOYMENTS, keeperRoleGaps, resolveHandoverParties} from "../helpers/roleHandover";
import {isEthOnlyLaunch} from "../helpers/moduleDeployment";

/**
 * Post-deployment role assertion script for SharedStake V2 mainnet readiness.
 *
 * Checks named accounts for admin-class roles and expected governance grants.
 * The most dangerous deploy window is after contracts deploy but before roles are
 * handed off to the timelock — the deployer EOA transiently has admin rights.
 *
 * Usage:
 *   npx hardhat run scripts/verify-deployment.ts --network <network>
 *
 * Also checks deployment wiring and launch configuration; role checks are not exhaustive.
 */

interface RoleCheck {
  contractName: string;
  contractAddress: string;
  role: string;
  roleHolder: string;
  isEOA: boolean;
}

const ADMIN_CLASS_ROLES = new Set(["DEFAULT_ADMIN_ROLE", "GOV", "GUARDIAN", "MINTER", "PROPOSER_ROLE"]);
const CONTRACT_ROLES: Record<string, string[]> = {
  DebtPool: ["ADMIN", "FEE_CONTROLLER"], // 015 assigns ADMIN to the timelock; 018 assigns FEE_CONTROLLER to the router.
  ReferralRegistry: ["FEE_CTRL", "ROUTER"], // 017 assigns these roles to router/core contracts.
  InstitutionalPolicyRegistry: ["POLICY_ADMIN"], // 015 assigns policy administration to the timelock.
  ReferralCodeRegistry: ["CODE_ADMIN"], // 015 assigns code administration to the timelock.
  OperatorRegistry: ["CALLER"], // 015 assigns CALLER to ValidatorModule.
};
const EXPECTED_TIMELOCK_ROLES: Record<string, string[]> = {
  DebtPool: ["ADMIN"],
  WithdrawalQueueV2: ["ORACLE"],
  InstitutionalPolicyRegistry: ["POLICY_ADMIN"],
  ReferralCodeRegistry: ["CODE_ADMIN"],
};

/** Failures for any of `signers` still holding EXECUTOR_ROLE or CANCELLER_ROLE on the timelock. */
export async function timelockSignerRoleFailures(
  hreInstance: HardhatRuntimeEnvironment,
  timelockAddress: string,
  signers: string[],
): Promise<string[]> {
  const timelock = await hreInstance.ethers.getContractAt("TimelockController", timelockAddress);
  const out: string[] = [];
  for (const roleName of ["EXECUTOR_ROLE", "CANCELLER_ROLE"]) {
    const role = await timelock[roleName]();
    for (const s of signers) {
      if (await timelock.hasRole(role, s)) out.push(`GovernanceTimelock: bootstrap signer ${s} still holds ${roleName}`);
    }
  }
  return out;
}

/** Deployments every V3 launch must have; GovernanceTimelock is also required off local networks. */
export const REQUIRED_DEPLOYMENTS = [
  "StToken",
  "StakingRouter",
  "ValidatorModule",
  "WithdrawalQueueV2",
  "OracleAdapterValidator",
  "FeeController",
];

export async function verifyDeployment(hreInstance: HardhatRuntimeEnvironment = hre): Promise<{
  checks: RoleCheck[];
  failures: RoleCheck[];
  configFailures: string[];
  governedAdminChecked: number;
  guardianChecked: number;
}> {
  const {ethers: ethersClient, deployments: deploymentsManager} = hreInstance;
  const deployments = await deploymentsManager.all();
  const failures: RoleCheck[] = [];
  const checks: RoleCheck[] = [];
  const configFailures: string[] = [];
  let governedAdminChecked = 0;
  let guardianChecked = 0;
  let guardian: string | undefined;
  let keeper: string | undefined;
  const isLocalNetwork = hreInstance.network.tags?.hardhat || hreInstance.network.name === "localhost";

  // Helper to check if address is EOA
  const isEOA = async (address: string): Promise<boolean> => {
    const code = await ethersClient.provider.getCode(address);
    return code === "0x";
  };

  // Helper to check role holders
  // Known deploy accounts (named accounts) plus V2_VERIFY_EXTRA_EOAS (comma-separated).
  const named = await hreInstance.getNamedAccounts();
  const extra = (process.env.V2_VERIFY_EXTRA_EOAS ?? "").split(",").map(a => a.trim()).filter(Boolean);
  const candidates = [...new Set([...Object.values(named), ...extra].map(a => ethersClient.getAddress(a)))];

  const checkRole = async (
    contractName: string,
    contractAddress: string,
    roleIdentifier: string | string[],
    roleName: string,
  ) => {
    try {
      const contract = await ethersClient.getContractAt("AccessControl", contractAddress);

      let roleBytes: string;
      if (typeof roleIdentifier === "string") {
        if (roleIdentifier === "DEFAULT_ADMIN_ROLE") {
          roleBytes = await contract.DEFAULT_ADMIN_ROLE();
        } else {
          roleBytes = ethersClient.keccak256(ethersClient.toUtf8Bytes(roleIdentifier));
        }
      } else {
        roleBytes = roleIdentifier[0]; // Assume pre-hashed
      }

      // V3 contracts use non-enumerable AccessControl: test each known deploy account with hasRole.
      for (const holder of candidates) {
        if (!(await contract.hasRole(roleBytes, holder))) continue;
        const holderIsEOA = await isEOA(holder);
        const check: RoleCheck = {contractName, contractAddress, role: roleName, roleHolder: holder, isEOA: holderIsEOA};
        checks.push(check);
        // Operational roles (ORACLE, NODE_OPERATOR, SUBMITTER) may be EOAs; admin-class roles may not.
        if (holderIsEOA && (ADMIN_CLASS_ROLES.has(roleName) || CONTRACT_ROLES[contractName]?.includes(roleName))) {
          failures.push(check);
        }
      }
    } catch (error) {
      configFailures.push(`${contractName}.${roleName}: role check failed: ${error}`);
    }
  };

  // Helper to check simple address roles (like VoteEscrowV2.gov)
  const checkAddressRole = async (
    contractName: string,
    contractAddress: string,
    roleName: string,
    getterName: string,
  ) => {
    try {
      const contract = await ethersClient.getContractAt("VoteEscrowV2", contractAddress);
      const holder = await contract[getterName]();
      const holderIsEOA = await isEOA(holder);

      const check: RoleCheck = {
        contractName,
        contractAddress,
        role: roleName,
        roleHolder: holder,
        isEOA: holderIsEOA,
      };
      checks.push(check);

      if (holderIsEOA) {
        failures.push(check);
      }
    } catch (error) {
      configFailures.push(`${contractName}.${roleName}: could not read holder (${error})`);
    }
  };

  // A missing core deployment must fail, not pass with nothing checked.
  const required = [...REQUIRED_DEPLOYMENTS, ...(isLocalNetwork ? [] : ["GovernanceTimelock"])];
  for (const name of required) {
    if (!deployments[name]?.address) configFailures.push(`required deployment missing: ${name}`);
  }

  const timelock = await deploymentsManager.getOrNull("GovernanceTimelock");
  if (timelock) {
    try {
      ({guardian, keeper} = await resolveHandoverParties({
        namedGuardian: named.alice, namedKeeper: named.bob, deployer: named.deployer,
        signer: named.multiSig ?? named.deployer, timelock: timelock.address,
        isLocal: !!isLocalNetwork, getCode: a => ethersClient.provider.getCode(a),
      }));
    } catch (error) {
      configFailures.push(`handover parties: ${error}`);
    }
    await checkRole("GovernanceTimelock", timelock.address, "DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE");
    await checkRole("GovernanceTimelock", timelock.address, "PROPOSER_ROLE", "PROPOSER_ROLE");
    const stTokenDeployment = await deploymentsManager.getOrNull("StToken");
    if (stTokenDeployment?.address) {
      try {
        const stToken = await ethersClient.getContractAt("AccessControl", stTokenDeployment.address);
        governedAdminChecked++;
        if (!(await stToken.hasRole(await stToken.DEFAULT_ADMIN_ROLE(), timelock.address))) {
          configFailures.push("StToken: timelock lacks DEFAULT_ADMIN_ROLE");
        }
      } catch (error) {
        configFailures.push(`StToken: governance grant check failed: ${error}`);
      }
    }
  }
  for (const name of GOVERNED_DEPLOYMENTS) {
    const deployment = await deploymentsManager.getOrNull(name);
    if (!deployment) continue;
    const hasGetter = (role: string) => deployment.abi.some((f: any) =>
      f.type === "function" && f.name === role && f.inputs?.length === 0 && f.outputs?.[0]?.type === "bytes32");
    const genericRoles = ["DEFAULT_ADMIN_ROLE", "GOV", "GUARDIAN", "ORACLE", "SUBMITTER", "NODE_OPERATOR"]
      .filter(hasGetter);
    const contractSpecificRoles = CONTRACT_ROLES[name] ?? [];
    const presentSpecificRoles: string[] = [];
    for (const role of contractSpecificRoles) {
      if (hasGetter(role)) presentSpecificRoles.push(role);
      else configFailures.push(`${name}: missing ${role} getter`);
    }
    const roles = [...new Set([...genericRoles, ...presentSpecificRoles])];
    try {
      const contract = await ethersClient.getContractAt(deployment.abi, deployment.address) as any;
      for (const role of roles) await checkRole(name, deployment.address, [await contract[role]()], role);
    } catch (error) {
      configFailures.push(`${name}: role getter failed: ${error}`);
    }
    if (!timelock) continue;
    if (!hasGetter("DEFAULT_ADMIN_ROLE")) configFailures.push(`${name}: missing DEFAULT_ADMIN_ROLE getter`);
    try {
      const contract = await ethersClient.getContractAt(deployment.abi, deployment.address) as any;
      const expectedGeneric = ["DEFAULT_ADMIN_ROLE", "GOV", "GUARDIAN"].filter(hasGetter);
      const expectedSpecific: string[] = [];
      for (const role of EXPECTED_TIMELOCK_ROLES[name] ?? []) {
        if (hasGetter(role)) {
          expectedSpecific.push(role);
        } else if (!contractSpecificRoles.includes(role)) {
          configFailures.push(`${name}: missing ${role} getter`);
        }
      }
      const expected = [...new Set([...expectedGeneric, ...expectedSpecific])];
      for (const role of expected) {
        const id = await contract[role]();
        if (!(await contract.hasRole(id, timelock.address))) configFailures.push(`${name}: timelock lacks ${role}`);
        if (role === "DEFAULT_ADMIN_ROLE") governedAdminChecked++;
        if (role === "GUARDIAN" && guardian) {
          guardianChecked++;
          if (!(await contract.hasRole(id, guardian))) configFailures.push(`${name}: guardian lacks GUARDIAN`);
        }
      }
    } catch (error) {
      configFailures.push(`${name}: governance grant check failed: ${error}`);
    }
  }

  // The keeper must hold the operational roles 015 hands it (FINALIZER, NODE_OPERATOR); an EOA keeper is expected.
  if (keeper) {
    try {
      configFailures.push(...(await keeperRoleGaps(hreInstance as any, keeper)));
    } catch (error) {
      configFailures.push(`keeper roles: check failed: ${error}`);
    }
  }

  // Check all deployed contracts
  for (const [name, deployment] of Object.entries(deployments)) {
    if (!deployment.address) continue;

    const address = deployment.address;
    if (GOVERNED_DEPLOYMENTS.includes(name)) continue;

    // StToken roles
    if (name === "StToken") {
      await checkRole(name, address, "DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE");
      await checkRole(name, address, "MINTER", "MINTER");
    }

    // VoteEscrowV2 gov address
    if (name === "VoteEscrowV2") {
      await checkAddressRole(name, address, "gov", "gov");
    }

    // OracleAdapter roles
    if (name === "OracleAdapter") {
      await checkRole(name, address, "DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE");
      await checkRole(name, address, "GOV", "GOV");
      await checkRole(name, address, "SUBMITTER", "SUBMITTER");
    }

    // DVTModule roles
    if (name === "DVTModule") {
      await checkRole(name, address, "DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE");
      await checkRole(name, address, "GOV", "GOV");
      await checkRole(name, address, "ORACLE", "ORACLE");
      await checkRole(name, address, "NODE_OPERATOR", "NODE_OPERATOR");
      await checkRole(name, address, "GUARDIAN", "GUARDIAN");
    }

  }

  const stakingRouterDeployment = deployments.StakingRouter;
  const withdrawalQueueDeployment = deployments.WithdrawalQueueV2;
  if (stakingRouterDeployment?.address && withdrawalQueueDeployment?.address) {
    const withdrawalQueue = await ethersClient.getContractAt("WithdrawalQueueV2", withdrawalQueueDeployment.address);
    const syncer = await withdrawalQueue.accountingSyncer();
    if (syncer.toLowerCase() !== stakingRouterDeployment.address.toLowerCase()) {
      configFailures.push(
        `WithdrawalQueueV2.accountingSyncer is ${syncer}; expected StakingRouter ${stakingRouterDeployment.address}`,
      );
    }
  }

  // Queue wiring: router set, module is an allowlisted funder and points at the queue.
  const vmDeployment = deployments.ValidatorModule;
  if (stakingRouterDeployment?.address && withdrawalQueueDeployment?.address && vmDeployment?.address) {
    const queue = await ethersClient.getContractAt("WithdrawalQueueV2", withdrawalQueueDeployment.address);
    if ((await queue.router()).toLowerCase() !== stakingRouterDeployment.address.toLowerCase()) {
      configFailures.push(`WithdrawalQueueV2.router is ${await queue.router()}; expected ${stakingRouterDeployment.address}`);
    }
    if (!(await queue.isFunder(vmDeployment.address))) {
      configFailures.push(`WithdrawalQueueV2.isFunder(ValidatorModule ${vmDeployment.address}) is false`);
    }
    const vm = await ethersClient.getContractAt("ValidatorModule", vmDeployment.address);
    if ((await vm.withdrawalQueue()).toLowerCase() !== withdrawalQueueDeployment.address.toLowerCase()) {
      configFailures.push(`ValidatorModule.withdrawalQueue is ${await vm.withdrawalQueue()}; expected ${withdrawalQueueDeployment.address}`);
    }
    // Bootstrap: dead shares must exist (router seeded before any pause).
    const stDeployment = deployments.StToken;
    if (stDeployment?.address) {
      const st = await ethersClient.getContractAt("StToken", stDeployment.address);
      const dead = await st.sharesOf("0x000000000000000000000000000000000000dEaD");
      if (dead < 1_000_000_000n) configFailures.push(`StToken dead shares ${dead} < 1e9; router was not seeded`);
    }
  }

  // Withdrawal credentials are derived from the module address; assert nothing else is in effect.
  for (const moduleName of ["ValidatorModule", "DVTModule"]) {
    const moduleDeployment = deployments[moduleName];
    if (!moduleDeployment?.address) continue;
    const mod = await ethersClient.getContractAt(moduleName, moduleDeployment.address);
    const expected = `0x010000000000000000000000${moduleDeployment.address.replace(/^0x/i, "").toLowerCase()}`;
    const creds: string = await mod.expectedWithdrawalCredentials();
    if (creds.toLowerCase() !== expected) {
      configFailures.push(`${moduleName}.expectedWithdrawalCredentials is ${creds}; expected derived ${expected}`);
    }
  }

  // FeeController -> DebtPool recipient wiring.
  const feeControllerDeployment = deployments.FeeController;
  const debtPoolDeployment = deployments.DebtPool;
  if (feeControllerDeployment?.address && debtPoolDeployment?.address) {
    const feeController = await ethersClient.getContractAt("FeeController", feeControllerDeployment.address);
    const wiredDebtPool: string = await feeController.debtPool();
    if (wiredDebtPool.toLowerCase() !== debtPoolDeployment.address.toLowerCase()) {
      configFailures.push(
        `FeeController.debtPool is ${wiredDebtPool}; expected DebtPool ${debtPoolDeployment.address}`,
      );
    }
  }

  // Bootstrap signer must not keep timelock EXECUTOR/CANCELLER after handover (015 renounces them on non-local
  // networks only, so this is enforced off local networks).
  if (!isLocalNetwork && deployments.GovernanceTimelock?.address) {
    const eoas: string[] = [];
    for (const a of candidates) if (await isEOA(a)) eoas.push(a);
    configFailures.push(...(await timelockSignerRoleFailures(hreInstance, deployments.GovernanceTimelock.address, eoas)));
  }

  // ETH-only launch profile: no LST module may be deployed or registered.
  if (isEthOnlyLaunch()) {
    if (deployments.LSTWrapModule?.address) {
      configFailures.push(`V2_ETH_ONLY: LSTWrapModule is deployed at ${deployments.LSTWrapModule.address}`);
    }
    if (stakingRouterDeployment?.address) {
      const router = await ethersClient.getContractAt("StakingRouter", stakingRouterDeployment.address);
      const lstId = ethersClient.keccak256(ethersClient.toUtf8Bytes("LST_WRAP_STETH"));
      const [lstAddr] = await router.modules(lstId);
      if (lstAddr !== ethersClient.ZeroAddress) {
        configFailures.push(`V2_ETH_ONLY: StakingRouter has module LST_WRAP_STETH registered at ${lstAddr}`);
      }
    }
  }

  return {checks, failures, configFailures, governedAdminChecked, guardianChecked};
}


async function main() {
  console.log("\n=== Post-Deployment Role Assertion ===\n");

  const {checks, failures, configFailures, governedAdminChecked, guardianChecked} = await verifyDeployment(hre);

  console.log(`\nChecked ${checks.length} role assignments.\n`);

  if (failures.length > 0 || configFailures.length > 0) {
    console.error("❌ FAIL: Deployment safety checks failed.\n");
    if (failures.length > 0) {
      console.error("Privileged roles held by EOAs detected:\n");
    }
    for (const failure of failures) {
      console.error(`  ${failure.contractName}.${failure.role}: ${failure.roleHolder} (EOA)`);
    }
    if (configFailures.length > 0) {
      console.error("\nConfiguration failures:\n");
      for (const failure of configFailures) {
        console.error(`  ${failure}`);
      }
    }
    console.error("\nFix role ownership and deployment wiring before mainnet use.\n");
    process.exit(1);
  } else {
    console.log(`✅ PASS: no checked named deploy account or configured extra EOA holds an admin-class role; timelock admin checked on ${governedAdminChecked} governed contracts; guardian checked on ${guardianChecked}.\n`);
    console.log(`Checked: required deployments, ${checks.length} named role holders, wiring and launch profile.\n`);
  }
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch(error => {
      console.error(error);
      process.exit(1);
    });
}
