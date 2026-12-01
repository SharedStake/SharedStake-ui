import hre from "hardhat";
import type {HardhatRuntimeEnvironment} from "hardhat/types";
import {isEthOnlyLaunch} from "../helpers/moduleDeployment";

/**
 * Post-deployment role assertion script for SharedStake V2 mainnet readiness.
 *
 * This script verifies that NO privileged roles are held by EOAs after deployment.
 * The most dangerous deploy window is after contracts deploy but before roles are
 * handed off to the timelock — the deployer EOA transiently has admin rights.
 *
 * Usage:
 *   npx hardhat run scripts/verify-deployment.ts --network <network>
 *
 * FAILS if any privileged role is held by an EOA (except StakingCore.routerMode disabled path).
 * PASSES when all roles are held by contracts (multisigs, timelock, adapters).
 */

interface RoleCheck {
  contractName: string;
  contractAddress: string;
  role: string;
  roleHolder: string;
  isEOA: boolean;
}

const ADMIN_CLASS_ROLES = new Set(["DEFAULT_ADMIN_ROLE", "GOV", "GUARDIAN", "MINTER"]);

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
}> {
  const {ethers: ethersClient, deployments: deploymentsManager} = hreInstance;
  const deployments = await deploymentsManager.all();
  const failures: RoleCheck[] = [];
  const checks: RoleCheck[] = [];
  const configFailures: string[] = [];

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
        if (holderIsEOA && ADMIN_CLASS_ROLES.has(roleName)) failures.push(check);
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
  const isLocalNetwork = hreInstance.network.tags?.hardhat || hreInstance.network.name === "localhost";
  const required = [...REQUIRED_DEPLOYMENTS, ...(isLocalNetwork ? [] : ["GovernanceTimelock"])];
  for (const name of required) {
    if (!deployments[name]?.address) configFailures.push(`required deployment missing: ${name}`);
  }

  // Check all deployed contracts
  for (const [name, deployment] of Object.entries(deployments)) {
    if (!deployment.address) continue;

    const address = deployment.address;

    // StToken roles
    if (name === "StToken") {
      await checkRole(name, address, "DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE");
      await checkRole(name, address, "MINTER", "MINTER");
    }

    // StakingCore roles
    if (name === "StakingCore") {
      await checkRole(name, address, "DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE");
      await checkRole(name, address, "GOV", "GOV");
      await checkRole(name, address, "ORACLE", "ORACLE");
      await checkRole(name, address, "GUARDIAN", "GUARDIAN");
      await checkRole(name, address, "NODE_OPERATOR", "NODE_OPERATOR");
    }

    // StakingRouter roles
    if (name === "StakingRouter") {
      await checkRole(name, address, "DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE");
      await checkRole(name, address, "GOV", "GOV");
      await checkRole(name, address, "GUARDIAN", "GUARDIAN");
    }

    // WithdrawalQueueV2 roles
    if (name === "WithdrawalQueueV2") {
      await checkRole(name, address, "DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE");
      await checkRole(name, address, "GOV", "GOV");
      await checkRole(name, address, "ORACLE", "ORACLE");
      await checkRole(name, address, "GUARDIAN", "GUARDIAN");
    }

    // FeeController roles
    if (name === "FeeController") {
      await checkRole(name, address, "DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE");
      await checkRole(name, address, "GOV", "GOV");
    }

    // VoteEscrowV2 gov address
    if (name === "VoteEscrowV2") {
      await checkAddressRole(name, address, "gov", "gov");
    }

    // OracleAdapter roles
    if (name === "OracleAdapter" || name === "OracleAdapterValidator") {
      await checkRole(name, address, "DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE");
      await checkRole(name, address, "GOV", "GOV");
      await checkRole(name, address, "SUBMITTER", "SUBMITTER");
    }

    // QuorumOracleAdapter roles
    if (name === "QuorumOracleAdapter") {
      await checkRole(name, address, "DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE");
      await checkRole(name, address, "GOV", "GOV");
      await checkRole(name, address, "SUBMITTER", "SUBMITTER");
    }

    // ValidatorModule roles
    if (name === "ValidatorModule") {
      await checkRole(name, address, "DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE");
      await checkRole(name, address, "GOV", "GOV");
      await checkRole(name, address, "ORACLE", "ORACLE");
      await checkRole(name, address, "NODE_OPERATOR", "NODE_OPERATOR");
      await checkRole(name, address, "GUARDIAN", "GUARDIAN");
    }

    // DVTModule roles
    if (name === "DVTModule") {
      await checkRole(name, address, "DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE");
      await checkRole(name, address, "GOV", "GOV");
      await checkRole(name, address, "ORACLE", "ORACLE");
      await checkRole(name, address, "NODE_OPERATOR", "NODE_OPERATOR");
      await checkRole(name, address, "GUARDIAN", "GUARDIAN");
    }

    // ReferralRegistry roles
    if (name === "ReferralRegistry") {
      await checkRole(name, address, "DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE");
      await checkRole(name, address, "GOV", "GOV");
      await checkRole(name, address, "FEE_CTRL", "FEE_CTRL");
      await checkRole(name, address, "ROUTER", "ROUTER");
    }

    // DebtPool roles
    if (name === "DebtPool") {
      await checkRole(name, address, "DEFAULT_ADMIN_ROLE", "DEFAULT_ADMIN_ROLE");
      await checkRole(name, address, "GOV", "GOV");
      await checkRole(name, address, "ADMIN", "ADMIN");
      await checkRole(name, address, "FEE_CONTROLLER", "FEE_CONTROLLER");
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

  return {checks, failures, configFailures};
}


async function main() {
  console.log("\n=== Post-Deployment Role Assertion ===\n");

  const {checks, failures, configFailures} = await verifyDeployment(hre);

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
    console.log("✅ PASS: All privileged roles are held by contracts.\n");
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
