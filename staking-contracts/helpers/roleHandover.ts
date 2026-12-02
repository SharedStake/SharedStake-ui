import {getAddress, isAddress, ZeroAddress} from "ethers";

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
  isLocal: boolean;
  getCode: (addr: string) => Promise<string>;
}): Promise<string> {
  const {guardian, deployer, timelock, keeper, isLocal, getCode} = opts;
  if (!isAddress(guardian)) throw new Error(`Guardian is not a valid address: ${guardian}`);
  const g = getAddress(guardian);
  if (g === ZeroAddress) throw new Error("Guardian must not be the zero address");
  if (g === getAddress(deployer)) throw new Error("Guardian must not be the deployer");
  if (g === getAddress(timelock)) throw new Error("Guardian must not be the timelock");
  if (g === getAddress(keeper)) throw new Error("Guardian must not be the keeper address");
  if (!isLocal) {
    const code = await getCode(g);
    if (!code || code === "0x") throw new Error(`Guardian ${g} has no code; expected a multisig contract`);
  }
  return g;
}

/** Fail early, before any transaction, if non-local env is incomplete. */
export function preflightEnv(env: Env = process.env): {guardian: string; keeper: string} {
  return {
    guardian: requiredEnvAddress(["GUARDIAN_MULTISIG", "V2_GUARDIAN_ADDRESS"], "Guardian address", env),
    keeper: requiredEnvAddress(
      ["V2_NODE_OPERATOR_ADDRESS", "NODE_OPERATOR_ADDRESS"],
      "Node operator keeper address",
      env,
    ),
  };
}
