import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';

vi.mock('../db.js', () => ({
  prisma: {
    $queryRaw: vi.fn(),
    referralCode: {
      findUnique: vi.fn(),
      create: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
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
    RATE_LIMIT_MAX: 3,
    RATE_LIMIT_WRITE_MAX: 20,
    CHAIN_ID: 1,
    RPC_URL: undefined,
    ONCHAIN_REFERRAL_REGISTRY_ADDRESS: undefined,
    SYNC_POLL_INTERVAL_MS: 30000,
    SYNC_CONFIRMATIONS: 3,
    SYNC_MAX_BLOCK_RANGE: 2000,
    SYNC_START_BLOCK: undefined,
    apiKeys: new Set(['test-api-key']),
  },
}));

describe('Rate limiting', () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

  beforeAll(() => {
    consoleError.mockImplementation(() => {});
  });

  afterAll(() => {
    consoleError.mockRestore();
  });

  it('counts unparseable JSON and cannot be bypassed with X-Forwarded-For', async () => {
    const { createApp } = await import('../app.js');
    const app = createApp();

    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const response = await request(app)
        .post('/v1/codes')
        .set('content-type', 'application/json')
        .set('x-forwarded-for', `203.0.113.${i + 1}`)
        .set('x-api-key', 'test-api-key')
        .send('{not-json');
      statuses.push(response.status);
    }

    expect(statuses).toEqual([400, 400, 400, 429]);
  });
});
