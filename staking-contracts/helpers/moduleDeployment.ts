import type {HardhatRuntimeEnvironment} from "hardhat/types";
import type {SignerWithAddress} from "@nomicfoundation/hardhat-ethers/signers";
import type Ship from "../utils/ship";
import {MockBeaconDeposit__factory} from "../types";
import {isLocalNetwork} from "./governance";

// ── Governance signer helpers ──────────────────────────────────────────────────

/** Return the governance signer: multiSig if available, otherwise deployer. */
export function getGovernanceSigner(ship: Ship): SignerWithAddress {
  return ship.accounts.multiSig ?? ship.accounts.deployer;
}

/**
 * Assert that the resolved governance address matches the active governance signer.
 * Throws on mismatch to prevent partial-gov transactions on-chain.
 */
export function assertGovernanceSigner(ship: Ship, gov: string): void {
  const signer = getGovernanceSigner(ship);
  if (signer.address.toLowerCase() !== gov.toLowerCase()) {
    throw new Error(
      `Governance signer mismatch: signer=${signer.address} resolvedGov=${gov}. ` +
        "Set the governance env / config so the active signer matches the on-chain gov address.",
    );
  }
}

export async function waitForMined(txPromise: Promise<{wait: () => Promise<unknown>}>): Promise<void> {
  await (await txPromise).wait();
}

// ── Role helpers ───────────────────────────────────────────────────────────────

/** Grant NODE_OPERATOR role to nodeOperator on a ValidatorModule / DVTModule. Idempotent. */
export async function grantNodeOperatorRole(
  module: any,
  govSigner: SignerWithAddress,
  nodeOperator: string,
  name: string,
): Promise<void> {
  const NODE_OPERATOR: string = await module.NODE_OPERATOR();
  const hasRole: boolean = await module.hasRole(NODE_OPERATOR, nodeOperator);
  if (hasRole) {
    console.log(`  [${name}] NODE_OPERATOR already granted to ${nodeOperator}`);
    return;
  }
  console.log(`  [${name}] Granting NODE_OPERATOR to ${nodeOperator}...`);
  await waitForMined(module.connect(govSigner).grantRole(NODE_OPERATOR, nodeOperator));
}

// ── Mint cap ───────────────────────────────────────────────────────────────────

/**
 * Read mint cap from environment variables and convert to wei.
 * Returns 0n (unlimited) for local networks or when no env var is set.
 * Env values are in ETH (e.g. "1000" → 1 000 ETH).
 */
export function readMintCapWei(
  hre: HardhatRuntimeEnvironment,
  envKeys: string[],
  isLocal: boolean,
  label: string,
): bigint {
  if (isLocal) return 0n;
  for (const key of envKeys) {
    const val = process.env[key]?.trim();
    if (val) {
      const eth = parseFloat(val);
      if (isNaN(eth) || eth < 0) {
        throw new Error(`Invalid ${key}="${val}". Expected a non-negative number in ETH.`);
      }
      return hre.ethers.parseEther(val);
    }
  }
  console.log(`  [${label}] No mint cap configured (${envKeys.join(", ")}); using unlimited (0)`);
  return 0n;
}

export function readFirstBooleanEnv(keys: string[]): boolean | undefined {
  for (const key of keys) {
    const raw = process.env[key]?.trim().toLowerCase();
    if (!raw) continue;
    if (["1", "true", "yes", "y", "on"].includes(raw)) return true;
    if (["0", "false", "no", "n", "off"].includes(raw)) return false;
    throw new Error(`Invalid ${key}="${process.env[key]}". Expected true/false.`);
  }
  return undefined;
}

/** V2_ETH_ONLY: the launch accepts ETH only (no LST modules). Strict: an unrecognised value throws instead of failing open. */
export function isEthOnlyLaunch(): boolean {
  return readFirstBooleanEnv(["V2_ETH_ONLY"]) === true;
}

/**
 * Resolve whether a module should be paused immediately after registration.
 * Non-local deployments default to dark-launch mode; local/hardhat deployments
 * default to enabled so local integration tests keep working.
 */
export function readPauseAfterRegistration(hre: HardhatRuntimeEnvironment, envKeys: string[], label: string): boolean {
  const configured = readFirstBooleanEnv(envKeys);
  if (configured !== undefined) return configured;

  const pauseByDefault = !isLocalNetwork(hre);
  console.log(
    `  [${label}] No module pause override configured (${envKeys.join(", ")}); ` +
      `defaulting pauseAfterRegistration=${pauseByDefault}`,
  );
  return pauseByDefault;
}

// ── StakingRouter helpers ──────────────────────────────────────────────────────

/**
 * Allowlist a module's runtime code hash in StakingRouter. Idempotent.
 * Must be called before registerModule when enforceModuleCodeHashAllowlist == true.
 */
export async function allowlistModuleCodeHash(
  router: any,
  moduleType: string,
  codeHash: string,
  govSigner: SignerWithAddress,
  name: string,
): Promise<void> {
  const allowed: boolean = await router.moduleCodeHashAllowed(moduleType, codeHash);
  if (allowed) {
    console.log(`  [${name}] Code hash already allowlisted`);
    return;
  }
  console.log(`  [${name}] Allowlisting code hash ${codeHash.slice(0, 10)}...`);
  await waitForMined(router.connect(govSigner).setModuleCodeHashAllowed(moduleType, codeHash, true));
}

/**
 * Enable strict code-hash enforcement on StakingRouter. Idempotent.
 * Once enabled it cannot be disabled on-chain.
 */
export async function enableCodeHashAllowlistEnforcement(router: any, govSigner: SignerWithAddress): Promise<void> {
  const enforced: boolean = await router.enforceModuleCodeHashAllowlist();
  if (enforced) {
    console.log("  Code hash allowlist enforcement already enabled");
    return;
  }
  console.log("  Enabling code hash allowlist enforcement...");
  await waitForMined(router.connect(govSigner).enableCodeHashEnforcement());
}

const DEAD_ADDRESS = "0x000000000000000000000000000000000000dEaD";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const DEFAULT_MIN_BOOTSTRAP_WEI = 1_000_000_000_000_000n;

/**
 * Validate bootstrap seed amount against StakingRouter.MIN_BOOTSTRAP and the module's mint cap
 * before registration. Only enforced when StToken share supply is empty (first mint).
 */
export async function validateBootstrapSeed(
  router: any,
  moduleId: string,
  mintCapWei: bigint,
  seed: {amountWei: bigint; stToken: any},
  name: string,
): Promise<void> {
  const totalShares: bigint = await seed.stToken.getTotalShares();
  if (totalShares !== 0n) return;

  const minBootstrap: bigint =
    typeof router.MIN_BOOTSTRAP === "function" ? BigInt(await router.MIN_BOOTSTRAP()) : DEFAULT_MIN_BOOTSTRAP_WEI;
  if (seed.amountWei < minBootstrap) {
    throw new Error(
      `[${name}] Bootstrap seed ${seed.amountWei} wei is below StakingRouter.MIN_BOOTSTRAP (${minBootstrap} wei).`,
    );
  }

  const moduleInfo = await router.modules(moduleId);
  const existingAddr: string = moduleInfo.addr ?? moduleInfo[0];
  const existingCap: bigint = BigInt(moduleInfo.mintCapEth ?? moduleInfo[2] ?? 0n);
  const effectiveCap =
    existingAddr && existingAddr.toLowerCase() !== ZERO_ADDRESS ? existingCap : mintCapWei;

  if (effectiveCap > 0n && seed.amountWei > effectiveCap) {
    throw new Error(
      `[${name}] Bootstrap seed ${seed.amountWei} wei exceeds module mintCap (${effectiveCap} wei).`,
    );
  }
}

/**
 * Register a module with StakingRouter (or skip if already registered).
 * Optionally sets it as the default module and verifies the registration.
 */
export async function registerOrUpdateModule(
  router: any,
  govSigner: SignerWithAddress,
  moduleId: string,
  moduleAddr: string,
  mintCapWei: bigint,
  name: string,
  opts: {
    setDefault?: boolean;
    verify?: boolean;
    pauseAfterRegistration?: boolean;
    guardianSigner?: SignerWithAddress;
    /** First deposit made right after registration (before any pause); also asserted. */
    seed?: {signer: SignerWithAddress; amountWei: bigint; stToken: any};
  } = {},
): Promise<void> {
  if (opts.seed) {
    await validateBootstrapSeed(router, moduleId, mintCapWei, opts.seed, name);
  }

  // Check if already registered.
  const [existingAddr] = await router.modules(moduleId);
  if (existingAddr && existingAddr.toLowerCase() !== ZERO_ADDRESS) {
    if (existingAddr.toLowerCase() === moduleAddr.toLowerCase()) {
      console.log(`  [${name}] Already registered at ${existingAddr}`);
    } else {
      throw new Error(
        `[${name}] moduleId collision: already registered at ${existingAddr}, tried to register ${moduleAddr}`,
      );
    }
  } else {
    console.log(`  [${name}] Registering with StakingRouter...`);
    await waitForMined(router.connect(govSigner).registerModule(moduleId, moduleAddr, mintCapWei));
  }

  let seedError: unknown;
  try {
    // Check paused-and-unseeded state before mutating defaultModuleId so a rerun aborts cleanly.
    if (opts.seed) await assertNotPausedBeforeSeed(router, moduleId, opts.seed, name);
    // Everything after registration sits inside this try, so a requested pause runs even if a later step fails.
    if (opts.setDefault) {
      const currentDefault: string = await router.defaultModuleId();
      if (currentDefault !== moduleId) {
        console.log(`  [${name}] Setting as default module...`);
        await waitForMined(router.connect(govSigner).setDefaultModule(moduleId));
      } else {
        console.log(`  [${name}] Already set as default module`);
      }
    }
    // Bootstrap the share supply before any pause so the first mint cannot be front-run.
    if (opts.seed) await seedRouter(router, moduleId, opts.seed, name);
  } catch (err) {
    seedError = err;
  } finally {
    if (opts.pauseAfterRegistration) {
      try {
        await pauseModuleAfterRegistrationIfRequested(
          router,
          opts.guardianSigner ?? govSigner,
          moduleId,
          name,
          opts.pauseAfterRegistration,
        );
      } catch (pauseErr) {
        if (!seedError) throw pauseErr;
        console.error(`  [${name}] Failed to pause module after a failed post-registration step:`, pauseErr);
      }
    }
  }
  if (seedError) throw seedError;

  if (opts.verify) {
    const [verifyAddr] = await router.modules(moduleId);
    if (!verifyAddr || verifyAddr.toLowerCase() !== moduleAddr.toLowerCase()) {
      throw new Error(`[${name}] Post-registration verification failed: expected ${moduleAddr} got ${verifyAddr}`);
    }
    console.log(`  [${name}] Registration verified ✓`);
  }
}

/** Abort with manual recovery instructions if the module is paused while share supply is still empty. */
async function assertNotPausedBeforeSeed(
  router: any,
  moduleId: string,
  seed: {amountWei: bigint; stToken: any},
  name: string,
): Promise<boolean> {
  if ((await seed.stToken.getTotalShares()) !== 0n) return false;
  const info = await router.modules(moduleId);
  if (info.paused ?? info[4]) {
    // A previous run failed after registration and the dark-launch pause fired. Unpausing here would open
    // an unseeded module (first mint exposed), so stop and name the manual recovery instead.
    throw new Error(
      `[${name}] Module is paused and the router has no shares (an earlier run failed after registration). ` +
        `The script will not unpause an unseeded module. Recover by hand: GOV unpauseModule(${moduleId}) and ` +
        `submitToModule(${moduleId}, 0x0) with value: ${seed.amountWei} wei in one private bundle (or atomic batch), ` +
        `then GUARDIAN pauseModule if dark launch is wanted; then rerun. See DEPLOYMENT_GUIDE "Module Paused Before Seed".`,
    );
  }
  return true;
}

/** Makes the first deposit (if supply is empty) and asserts dead shares exist and rate is 1.0. */
export async function seedRouter(
  router: any,
  moduleId: string,
  seed: {signer: SignerWithAddress; amountWei: bigint; stToken: any},
  name: string,
): Promise<void> {
  const {signer, amountWei, stToken} = seed;
  if (await assertNotPausedBeforeSeed(router, moduleId, seed, name)) {
    console.log(`  [${name}] Seeding router with ${amountWei} wei...`);
    await waitForMined(router.connect(signer).submitToModule(moduleId, "0x0000000000000000000000000000000000000000", {value: amountWei}));
  }
  const dead: bigint = await stToken.sharesOf(DEAD_ADDRESS);
  if (dead < 1_000_000_000n) throw new Error(`[${name}] Seed check failed: dead shares ${dead} < 1e9`);
  if ((await stToken.getTotalShares()) === 0n) throw new Error(`[${name}] Seed check failed: no shares`);
  console.log(`  [${name}] Seed verified (dead shares ${dead}) ✓`);
}

export async function pauseModuleAfterRegistrationIfRequested(
  router: any,
  guardianSigner: SignerWithAddress,
  moduleId: string,
  name: string,
  shouldPause: boolean,
): Promise<void> {
  if (!shouldPause) return;

  const moduleInfo = await router.modules(moduleId);
  const paused = moduleInfo.paused ?? moduleInfo[4];
  if (paused) {
    console.log(`  [${name}] Module already paused after registration`);
    return;
  }

  const guardianRole: string = await router.GUARDIAN();
  const hasGuardian: boolean = await router.hasRole(guardianRole, guardianSigner.address);
  if (!hasGuardian) {
    throw new Error(
      `[${name}] pauseAfterRegistration requested, but signer ${guardianSigner.address} lacks StakingRouter GUARDIAN role.`,
    );
  }

  console.log(`  [${name}] Pausing module after registration for dark launch...`);
  await waitForMined(router.connect(guardianSigner).pauseModule(moduleId));
}

// ── Beacon deposit ─────────────────────────────────────────────────────────────

const MAINNET_BEACON_DEPOSIT = "0x00000000219ab540356cBB839Cbe05303d7705Fa";
const HOLESKY_BEACON_DEPOSIT = "0x4242424242424242424242424242424242424242";

/**
 * Resolve the beacon-chain deposit contract address.
 * - mainnet / hoodi → canonical 0x00000000219ab540356cBB839Cbe05303d7705Fa
 * - holesky         → 0x4242424242424242424242424242424242424242
 * - hardhat / local → deploys MockBeaconDeposit on demand
 */
export async function resolveBeaconDeposit(hre: HardhatRuntimeEnvironment, ship: Ship): Promise<string> {
  const networkName = hre.network.name;

  if (!isLocalNetwork(hre)) {
    if (networkName === "holesky") return HOLESKY_BEACON_DEPOSIT;
    // mainnet, hoodi, and any other non-local network
    return MAINNET_BEACON_DEPOSIT;
  }

  // Local: deploy or reuse MockBeaconDeposit.
  const {deploy, accounts} = ship;
  const {contract: mock} = await deploy(MockBeaconDeposit__factory, {
    from: accounts.deployer,
    log: true,
  });
  return mock.target as string;
}

// ── Withdrawal credentials ─────────────────────────────────────────────────────

/**
 * Assert a ValidatorModule / DVTModule derives its withdrawal credentials from its own address.
 * Credentials are no longer configurable: 0x01 + 11 zero bytes + module address, so exit and skim
 * proceeds always land on the module that accounts for them.
 */
export async function assertDerivedWithdrawalCredentials(module: any): Promise<void> {
  const moduleAddress = (await module.getAddress()).replace(/^0x/i, "").toLowerCase();
  const expected = `0x010000000000000000000000${moduleAddress}`;
  const current: string = await module.expectedWithdrawalCredentials();
  if (current.toLowerCase() !== expected) {
    throw new Error(`Module ${moduleAddress} withdrawal credentials ${current} != derived ${expected}`);
  }
}
