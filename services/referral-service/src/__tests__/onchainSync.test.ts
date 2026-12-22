import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { assertExpectedChainId, getNextBlock, processRange } from '../worker/onchainSync.js';

vi.mock('../db.js', () => ({
  prisma: {
    $transaction: vi.fn(async (ops: unknown[]) => Promise.all(ops)),
    $disconnect: vi.fn(),
    onchainReferralEvent: {
      findMany: vi.fn(),
      create: vi.fn(),
      deleteMany: vi.fn(),
    },
    syncCursor: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    referralCode: {
      findFirst: vi.fn(),
    },
  },
}));

vi.mock('../env.js', () => ({
  env: {
    NODE_ENV: 'test',
    HOST: '0.0.0.0',
    PORT: 8787,
    DATABASE_URL: 'file::memory:',
    API_KEYS: 'test-api-key',
    RATE_LIMIT_WINDOW_MS: 60000,
    RATE_LIMIT_MAX: 120,
    RATE_LIMIT_WRITE_MAX: 20,
    CHAIN_ID: 1,
    RPC_URL: undefined,
    ONCHAIN_REFERRAL_REGISTRY_ADDRESS: undefined,
    SYNC_POLL_INTERVAL_MS: 30000,
    SYNC_CONFIRMATIONS: 3,
    SYNC_MAX_BLOCK_RANGE: 2000,
    SYNC_START_BLOCK: 10n,
    apiKeys: new Set(['test-api-key']),
  },
}));

const prismaMock = prisma as unknown as {
  onchainReferralEvent: {
    findMany: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
  syncCursor: {
    findUnique: ReturnType<typeof vi.fn>;
    upsert: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
  referralCode: { findFirst: ReturnType<typeof vi.fn> };
};

describe('onchain sync chain validation', () => {
  it('accepts the configured chain id', () => {
    expect(() => assertExpectedChainId(1, 1n)).not.toThrow();
    expect(() => assertExpectedChainId(42161, 42161)).not.toThrow();
  });

  it('fails closed when the RPC chain id does not match', () => {
    expect(() => assertExpectedChainId(1, 5n)).toThrow(/chain id mismatch/);
  });
});

describe('onchain sync cursor and reorg handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.onchainReferralEvent.deleteMany.mockResolvedValue(undefined);
    prismaMock.syncCursor.update.mockResolvedValue(undefined);
    prismaMock.syncCursor.delete.mockResolvedValue(undefined);
    prismaMock.syncCursor.upsert.mockResolvedValue(undefined);
    prismaMock.onchainReferralEvent.create.mockResolvedValue(undefined);
  });

  it('continues from the next block when the cursor block hash matches', async () => {
    prismaMock.syncCursor.findUnique.mockResolvedValueOnce({
      lastProcessedBlock: 105n,
      lastProcessedHash: '0xcanonical105',
    });
    const provider = {
      getBlockNumber: vi.fn(),
      getBlock: vi.fn().mockResolvedValue({ hash: '0xcanonical105' }),
    };

    await expect(getNextBlock(provider)).resolves.toBe(106);
    expect(prismaMock.onchainReferralEvent.findMany).not.toHaveBeenCalled();
  });

  it('rolls back orphaned events to the newest canonical event anchor on reorg', async () => {
    prismaMock.syncCursor.findUnique.mockResolvedValueOnce({
      lastProcessedBlock: 105n,
      lastProcessedHash: '0xold105',
    });
    prismaMock.onchainReferralEvent.findMany.mockResolvedValueOnce([
      { blockNumber: 105n, blockHash: '0xold105' },
      { blockNumber: 100n, blockHash: '0xold100' },
      { blockNumber: 90n, blockHash: '0xgood90' },
    ]);
    const hashes: Record<number, string> = {
      105: '0xnew105',
      100: '0xnew100',
      90: '0xgood90',
    };
    const provider = {
      getBlockNumber: vi.fn().mockResolvedValue(110),
      getBlock: vi.fn(async (blockNumber: number) => ({ hash: hashes[blockNumber] ?? null })),
    };

    await expect(getNextBlock(provider)).resolves.toBe(91);
    expect(prismaMock.onchainReferralEvent.deleteMany).toHaveBeenCalledWith({
      where: { blockNumber: { gt: 90n } },
    });
    expect(prismaMock.syncCursor.update).toHaveBeenCalledWith({
      where: { id: 'deposit_recorded_sync' },
      data: { lastProcessedBlock: 90n, lastProcessedHash: '0xgood90' },
    });
  });

  it('resets events and cursor when no canonical event anchor remains', async () => {
    prismaMock.syncCursor.findUnique.mockResolvedValueOnce({
      lastProcessedBlock: 105n,
      lastProcessedHash: '0xold105',
    });
    prismaMock.onchainReferralEvent.findMany.mockResolvedValueOnce([
      { blockNumber: 100n, blockHash: '0xold100' },
    ]);
    const provider = {
      getBlockNumber: vi.fn().mockResolvedValue(50),
      getBlock: vi.fn().mockResolvedValue({ hash: '0xdifferent' }),
    };

    await expect(getNextBlock(provider)).resolves.toBe(10);
    expect(prismaMock.onchainReferralEvent.deleteMany).toHaveBeenCalledWith({});
    expect(prismaMock.syncCursor.delete).toHaveBeenCalledWith({
      where: { id: 'deposit_recorded_sync' },
    });
    expect(provider.getBlockNumber).not.toHaveBeenCalled();
  });

  it('does not fail on duplicate events after restart and records block hash', async () => {
    const prismaError = new Prisma.PrismaClientKnownRequestError('duplicate event', {
      code: 'P2002',
      clientVersion: '6.19.3',
    });
    prismaMock.onchainReferralEvent.create.mockRejectedValueOnce(prismaError);
    const contract = {
      filters: { DepositRecorded: vi.fn().mockReturnValue({}) },
      queryFilter: vi.fn().mockResolvedValue([
        {
          args: {
            referrer: '0x000000000000000000000000000000000000dead',
            referee: '0x0000000000000000000000000000000000000001',
            ethAmount: 1n,
            shares: 2n,
          },
          index: 0,
          transactionHash: '0xtx',
          blockNumber: 20,
          blockHash: '0xblock20',
        },
      ]),
    };
    const provider = {
      getBlockNumber: vi.fn(),
      getBlock: vi.fn().mockResolvedValue({ hash: '0xblock20' }),
    };

    await expect(
      processRange(contract as never, provider, 20, 20)
    ).resolves.toBeUndefined();
    expect(prismaMock.onchainReferralEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        txHash: '0xtx',
        blockNumber: 20n,
        blockHash: '0xblock20',
        referrerAddress: '0x000000000000000000000000000000000000dEaD',
      }),
    });
    expect(prismaMock.referralCode.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.syncCursor.upsert).toHaveBeenCalledWith({
      where: { id: 'deposit_recorded_sync' },
      update: { lastProcessedBlock: 20n, lastProcessedHash: '0xblock20' },
      create: {
        id: 'deposit_recorded_sync',
        lastProcessedBlock: 20n,
        lastProcessedHash: '0xblock20',
      },
    });
  });
});
