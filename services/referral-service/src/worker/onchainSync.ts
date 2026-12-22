import { pathToFileURL } from "node:url";
import { Contract, JsonRpcProvider, getAddress } from "ethers";
import { CodeStatus, Prisma } from "@prisma/client";
import { env } from "../env.js";
import { prisma } from "../db.js";
import { runWithCleanup } from "../lib/lifecycle.js";

const CURSOR_ID = "deposit_recorded_sync";

const REFERRAL_REGISTRY_ABI = [
  "event DepositRecorded(address indexed referrer, address indexed referee, uint256 ethAmount, uint256 shares)"
];

function required(name: string, value: string | undefined): string {
  if (!value) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

export function assertExpectedChainId(expected: number, actual: bigint | number): void {
  if (Number(actual) !== expected) {
    throw new Error(
      `[sync] chain id mismatch: expected ${expected}, provider returned ${actual}`
    );
  }
}

export interface SyncProvider {
  getBlockNumber(): Promise<number>;
  getBlock(blockNumber: number): Promise<{ hash: string | null } | null>;
}

async function initialStartBlock(provider: SyncProvider): Promise<number> {
  if (env.SYNC_START_BLOCK !== undefined) {
    return Number(env.SYNC_START_BLOCK);
  }

  const latest = await provider.getBlockNumber();
  return Math.max(latest - 5000, 0);
}

async function rollbackToCanonicalAnchor(
  provider: SyncProvider,
  cursorBlock: number
): Promise<number> {
  const rows = await prisma.onchainReferralEvent.findMany({
    where: { blockNumber: { lte: BigInt(cursorBlock) } },
    select: { blockNumber: true, blockHash: true },
    orderBy: { blockNumber: "desc" }
  });

  const blocks = new Map<string, { blockNumber: bigint; blockHash: string | null }>();
  for (const row of rows) {
    const key = row.blockNumber.toString();
    const existing = blocks.get(key);
    if (!existing) {
      blocks.set(key, { blockNumber: row.blockNumber, blockHash: row.blockHash });
    } else if (existing.blockHash !== row.blockHash) {
      existing.blockHash = null;
    }
  }

  const ordered = Array.from(blocks.values()).sort((a, b) =>
    a.blockNumber > b.blockNumber ? -1 : a.blockNumber < b.blockNumber ? 1 : 0
  );

  for (const block of ordered) {
    if (!block.blockHash) break;
    const canonical = await provider.getBlock(Number(block.blockNumber));
    if (canonical && canonical.hash === block.blockHash) {
      await prisma.$transaction([
        prisma.onchainReferralEvent.deleteMany({
          where: { blockNumber: { gt: block.blockNumber } }
        }),
        prisma.syncCursor.update({
          where: { id: CURSOR_ID },
          data: {
            lastProcessedBlock: block.blockNumber,
            lastProcessedHash: block.blockHash
          }
        })
      ]);
      console.warn(`[sync][reorg] rolled back cursor to block ${Number(block.blockNumber)}`);
      return Number(block.blockNumber) + 1;
    }
  }

  await prisma.$transaction([
    prisma.onchainReferralEvent.deleteMany({}),
    prisma.syncCursor.delete({ where: { id: CURSOR_ID } })
  ]);
  console.warn("[sync][reorg] no canonical event anchor found; resetting sync cursor");
  return initialStartBlock(provider);
}

export async function getNextBlock(provider: SyncProvider): Promise<number> {
  const cursor = await prisma.syncCursor.findUnique({ where: { id: CURSOR_ID } });
  if (!cursor) return initialStartBlock(provider);

  const cursorBlock = Number(cursor.lastProcessedBlock);
  if (!cursor.lastProcessedHash) return cursorBlock + 1;

  const canonical = await provider.getBlock(cursorBlock);
  if (canonical && canonical.hash === cursor.lastProcessedHash) {
    return cursorBlock + 1;
  }

  return rollbackToCanonicalAnchor(provider, cursorBlock);
}

async function persistCursor(blockNumber: number, blockHash: string): Promise<void> {
  await prisma.syncCursor.upsert({
    where: { id: CURSOR_ID },
    update: { lastProcessedBlock: BigInt(blockNumber), lastProcessedHash: blockHash },
    create: {
      id: CURSOR_ID,
      lastProcessedBlock: BigInt(blockNumber),
      lastProcessedHash: blockHash
    }
  });
}

export async function processRange(
  contract: Contract,
  provider: SyncProvider,
  fromBlock: number,
  toBlock: number
): Promise<void> {
  if (toBlock < fromBlock) return;

  const endBlock = await provider.getBlock(toBlock);
  if (!endBlock?.hash) {
    console.warn(`[sync] block ${toBlock} unavailable; retrying range ${fromBlock}-${toBlock}`);
    return;
  }

  const events = await contract.queryFilter(contract.filters.DepositRecorded(), fromBlock, toBlock);

  for (const event of events) {
    if (
      !("args" in event) ||
      !event.args ||
      event.index == null ||
      !event.transactionHash ||
      event.blockNumber == null ||
      !event.blockHash
    ) {
      continue;
    }

    const referrerAddress = getAddress(String(event.args.referrer));
    const refereeAddress = getAddress(String(event.args.referee));
    const ethAmount = event.args.ethAmount.toString();
    const shares = event.args.shares.toString();

    try {
      await prisma.onchainReferralEvent.create({
        data: {
          txHash: event.transactionHash,
          logIndex: event.index,
          blockNumber: BigInt(event.blockNumber),
          blockHash: event.blockHash,
          referrerAddress,
          refereeAddress,
          ethAmount,
          shares
        }
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        continue;
      }
      throw error;
    }

    const activeCode = await prisma.referralCode.findFirst({
      where: { referrerAddress, status: CodeStatus.ACTIVE },
      select: { code: true }
    });

    if (!activeCode) {
      console.warn(
        `[sync][divergence] onchain referral for referrer ${referrerAddress} has no active backend code mapping (tx=${event.transactionHash})`
      );
    }
  }

  await persistCursor(toBlock, endBlock.hash);
  console.log(`[sync] processed DepositRecorded events for blocks ${fromBlock}-${toBlock} (${events.length} events)`);
}

async function run() {
  const rpcUrl = required("RPC_URL", env.RPC_URL);
  const registryAddress = getAddress(
    required("ONCHAIN_REFERRAL_REGISTRY_ADDRESS", env.ONCHAIN_REFERRAL_REGISTRY_ADDRESS)
  );

  const provider = new JsonRpcProvider(rpcUrl, env.CHAIN_ID);
  const network = await provider.getNetwork();
  assertExpectedChainId(env.CHAIN_ID, network.chainId);

  const contract = new Contract(registryAddress, REFERRAL_REGISTRY_ABI, provider);
  let announced = false;

  while (true) {
    const nextBlock = await getNextBlock(provider);
    if (!announced) {
      console.log(
        `[sync] watching ReferralRegistry=${registryAddress} from block ${nextBlock}, confirmations=${env.SYNC_CONFIRMATIONS}`
      );
      announced = true;
    }

    const latest = await provider.getBlockNumber();
    const safeTo = latest - env.SYNC_CONFIRMATIONS;

    if (safeTo >= nextBlock) {
      const toBlock = Math.min(safeTo, nextBlock + env.SYNC_MAX_BLOCK_RANGE - 1);
      await processRange(contract, provider, nextBlock, toBlock);
    }

    await new Promise(resolve => setTimeout(resolve, env.SYNC_POLL_INTERVAL_MS));
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(entry).href;
}

async function main(): Promise<void> {
  let failed = false;
  await runWithCleanup(
    run,
    () => prisma.$disconnect(),
    error => {
      failed = true;
      console.error("[sync] fatal", error);
    },
    error => {
      failed = true;
      console.error("[sync] cleanup failed", error);
    }
  );
  if (failed) process.exitCode = 1;
}

if (isMainModule()) {
  void main();
}
