import {getAddress, isAddress, ZeroAddress} from "ethers";

export const GOVERNED_DEPLOYMENTS = [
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
  "OldVeth2WithdrawalQueue",
  "SgEthV1Claim",
];

/** Operational roles 015 hands to the keeper; the 015 post-condition and verify-deployment both check them. */
export const KEEPER_ROLES: [string, string][] = [
  ["WithdrawalQueueV2", "FINALIZER"],
  ["OldVeth2WithdrawalQueue", "FINALIZER"],
  ["ValidatorModule", "NODE_OPERATOR"],
  ["StakingCore", "NODE_OPERATOR"],
];

/** "<Contract>: keeper lacks <ROLE>" for each deployed contract in KEEPER_ROLES where the keeper lacks the role. */
export async function keeperRoleGaps(
  hre: {deployments: {getOrNull(name: string): Promise<{abi: any[]; address: string} | null | undefined>}; ethers: any},
  keeper: string,
): Promise<string[]> {
  const out: string[] = [];
  for (const [name, role] of KEEPER_ROLES) {
    const d = await hre.deployments.getOrNull(name);
    if (!d || !d.abi.some(f => f.type === "function" && f.name === role && f.inputs?.length === 0)) continue;
    const c = await hre.ethers.getContractAt(d.abi, d.address);
    if (!(await c.hasRole(await c[role](), keeper))) out.push(`${name}: keeper lacks ${role}`);
  }
  return out;
}

type Env = Record<string, string | undefined>;

/** First non-blank (trimmed) value among the env keys, else undefined. */
export function envValue(keys: string[], env: Env = process.env): string | undefined {
  for (const k of keys) {
    const v = env[k]?.trim();
    if (v) return v;
  }
  return undefined;
}

/** Required, checksummed address from env. Blank or whitespace counts as missing. */
export function requiredEnvAddress(keys: string[], what: string, env: Env = process.env): string {
  const v = envValue(keys, env);
  if (!v) throw new Error(`${what} required on non-local networks. Set one of: ${keys.join(", ")}`);
  if (!isAddress(v)) throw new Error(`${what} is not a valid address (from ${keys.join(" / ")}): ${v}`);
  return getAddress(v);
}

/**
 * Guardian must be a distinct multisig: not zero, deployer, timelock or keeper.
 * On non-local networks it must also have code (a contract wallet, not an EOA).
 */
export async function validateGuardian(opts: {
  guardian: string;
  deployer: string;
  timelock: string;
  keeper: string;
  /** Account that signs governance transactions (== deployer when only one key is configured). */
  signer?: string;
  isLocal: boolean;
  getCode: (addr: string) => Promise<string>;
}): Promise<string> {
  const {guardian, deployer, timelock, keeper, signer, isLocal, getCode} = opts;
  if (!isAddress(guardian)) throw new Error(`Guardian is not a valid address: ${guardian}`);
  const g = getAddress(guardian);
  if (g === ZeroAddress) throw new Error("Guardian must not be the zero address");
  if (g === getAddress(deployer)) throw new Error("Guardian must not be the deployer");
  if (signer && g === getAddress(signer)) throw new Error("Guardian must not be the governance signer");
  if (g === getAddress(timelock)) throw new Error("Guardian must not be the timelock");
  if (g === getAddress(keeper)) throw new Error("Guardian must not be the keeper address");
  if (!isLocal) {
    const code = await getCode(g);
    if (!code || code === "0x") throw new Error(`Guardian ${g} has no code; expected a multisig contract`);
  }
  return g;
}

/**
 * Keeper (hot operational key) must be non-zero and distinct from the timelock and guardian. On non-local
 * networks it must also differ from the deployer and signer, which end the handover with no role.
 */
export function validateKeeper(opts: {
  keeper: string;
  deployer: string;
  signer?: string;
  timelock: string;
  guardian: string;
  isLocal: boolean;
}): string {
  const {keeper, deployer, signer, timelock, guardian, isLocal} = opts;
  if (!isAddress(keeper)) throw new Error(`Keeper is not a valid address: ${keeper}`);
  const k = getAddress(keeper);
  if (k === ZeroAddress) throw new Error("Keeper must not be the zero address");
  if (k === getAddress(timelock)) throw new Error("Keeper must not be the timelock");
  if (k === getAddress(guardian)) throw new Error("Keeper must not be the guardian");
  if (!isLocal) {
    if (k === getAddress(deployer)) throw new Error("Keeper must not be the deployer on non-local networks");
    if (signer && k === getAddress(signer)) throw new Error("Keeper must not be the governance signer");
  }
  return k;
}

/** Fixed addresses for chains where named accounts alice/bob are not configured (e.g. localhost, one key). */
export const LOCAL_FALLBACK = {
  guardian: getAddress("0x00000000000000000000000000000000000a11ce"),
  keeper: getAddress("0x0000000000000000000000000000000000000b0b"),
};

/**
 * Resolve and validate guardian and keeper. Non-local: env only. Local: named accounts alice/bob when
 * present, else env, else fixed test addresses.
 */
export async function resolveHandoverParties(opts: {
  namedGuardian?: string;
  namedKeeper?: string;
  deployer: string;
  signer: string;
  timelock: string;
  isLocal: boolean;
  getCode: (addr: string) => Promise<string>;
}): Promise<{guardian: string; keeper: string}> {
  const {namedGuardian, namedKeeper, deployer, signer, timelock, isLocal, getCode} = opts;
  let guardian: string;
  let keeper: string;
  if (isLocal) {
    const env = {
      guardian: envValue(["GUARDIAN_MULTISIG", "V2_GUARDIAN_ADDRESS"]),
      keeper: envValue(["V2_NODE_OPERATOR_ADDRESS", "NODE_OPERATOR_ADDRESS"]),
    };
    guardian = namedGuardian ?? env.guardian ?? LOCAL_FALLBACK.guardian;
    keeper = namedKeeper ?? env.keeper ?? LOCAL_FALLBACK.keeper;
  } else {
    ({guardian, keeper} = preflightEnv());
  }
  keeper = validateKeeper({keeper, deployer, signer, timelock, guardian, isLocal});
  guardian = await validateGuardian({guardian, deployer, signer, timelock, keeper, isLocal, getCode});
  return {guardian, keeper};
}

/** Fail early, before any transaction, if non-local env is incomplete. */
export function preflightEnv(env: Env = process.env): {guardian: string; keeper: string} {
  const out = {
    guardian: requiredEnvAddress(["GUARDIAN_MULTISIG", "V2_GUARDIAN_ADDRESS"], "Guardian address", env),
    keeper: requiredEnvAddress(
      ["V2_NODE_OPERATOR_ADDRESS", "NODE_OPERATOR_ADDRESS"],
      "Node operator keeper address",
      env,
    ),
  };
  if (out.guardian === out.keeper) throw new Error("Guardian and keeper env addresses must differ");
  return out;
}

type AbiItem = {type: string; name?: string; stateMutability?: string; inputs?: unknown[]; outputs?: {type: string}[]};

/**
 * List every role (or gov-style address getter) that `holder` still has on any deployed contract.
 * Contracts with hasRole: every no-arg bytes32 getter named like a role, plus DEFAULT_ADMIN_ROLE.
 * Contracts without hasRole: no-arg address getters named gov/GOV/owner/admin, via their own getter.
 * Returns "Contract.ROLE" labels; the caller compares them with an explicit allowlist.
 */
export async function leftoverRoles(
  hre: {deployments: {all(): Promise<Record<string, {abi: any[]; address: string}>>}; ethers: any},
  holder: string,
): Promise<string[]> {
  const out: string[] = [];
  const me = getAddress(holder);
  for (const [name, d] of Object.entries(await hre.deployments.all())) {
    const abi = d.abi as AbiItem[];
    const getters = abi.filter(f => f.type === "function" && f.stateMutability === "view" && f.inputs?.length === 0);
    const c = await hre.ethers.getContractAt(d.abi, d.address);
    if (abi.some(f => f.name === "hasRole")) {
      for (const f of getters.filter(f => f.outputs?.length === 1 && f.outputs[0].type === "bytes32")) {
        if (!/^[A-Z][A-Z0-9_]*$/.test(f.name!)) continue;
        const role = await c[f.name!]();
        if (await c.hasRole(role, me)) out.push(`${name}.${f.name}`);
      }
    } else {
      for (const f of getters.filter(f => f.outputs?.length === 1 && f.outputs[0].type === "address")) {
        if (!/^(gov|GOV|owner|admin)$/.test(f.name!)) continue;
        if (getAddress(await c[f.name!]()) === me) out.push(`${name}.${f.name}`);
      }
    }
  }
  return out.sort();
}
