import { describe, expect, test } from 'bun:test';
import {
  createBlueskyClient,
  DEFAULT_BLUESKY_SERVICE,
} from '../src/clients/bluesky/index.ts';
import type {
  BlueskyAgent,
  BlueskyAgentFactoryOptions,
  BlueskyLoginData,
  BlueskyPostRecord,
  BlueskyProfile,
  BlueskySessionData,
} from '../src/clients/bluesky/index.ts';
import { SocialMediumError } from '../src/types.ts';
import type { Credentials, Session } from '../src/types.ts';

const ACCOUNT_DID = 'did:plc:alice';
const HANDLE = 'alice.test';
const POST_URI = 'at://did:plc:alice/app.bsky.feed.post/3jtest';

function testJwt(expiresInSeconds: number): string {
  const encode = (value: Record<string, unknown>): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({
    sub: ACCOUNT_DID,
    exp: Math.floor(Date.now() / 1000) + expiresInSeconds,
  })}.test-signature`;
}

class FakeAgent implements BlueskyAgent {
  readonly loginCalls: Array<{ identifier: string; password: string }> = [];
  readonly resumeCalls: BlueskySessionData[] = [];
  readonly profileCalls: string[] = [];
  readonly postCalls: BlueskyPostRecord[] = [];

  loginData: BlueskyLoginData = {
    accessJwt: testJwt(3600),
    refreshJwt: testJwt(7200),
    handle: HANDLE,
    did: ACCOUNT_DID,
    active: true,
  };
  loginError: unknown;
  profile: BlueskyProfile = {
    did: ACCOUNT_DID,
    handle: HANDLE,
    displayName: 'Alice',
  };
  profileError: unknown;
  postResult: { uri: string; cid: string } = { uri: POST_URI, cid: 'bafy-test-cid' };
  postError: unknown;

  async login(options: { identifier: string; password: string }): Promise<{
    data: BlueskyLoginData;
  }> {
    this.loginCalls.push({ identifier: options.identifier, password: options.password });
    if (this.loginError !== undefined) throw this.loginError;
    return { data: this.loginData };
  }

  async resumeSession(session: BlueskySessionData): Promise<unknown> {
    this.resumeCalls.push(session);
    return undefined;
  }

  async getProfile(params: { actor: string }): Promise<{ data: BlueskyProfile }> {
    this.profileCalls.push(params.actor);
    if (this.profileError !== undefined) throw this.profileError;
    return { data: this.profile };
  }

  async post(record: BlueskyPostRecord): Promise<{ uri: string; cid: string }> {
    this.postCalls.push(record);
    if (this.postError !== undefined) throw this.postError;
    return this.postResult;
  }
}

interface Harness {
  readonly client: ReturnType<typeof createBlueskyClient>;
  readonly agent: FakeAgent;
  readonly factoryCalls: BlueskyAgentFactoryOptions[];
}

function harness(overrides: { service?: string } = {}): Harness {
  const agent = new FakeAgent();
  const factoryCalls: BlueskyAgentFactoryOptions[] = [];
  const client = createBlueskyClient({
    ...overrides,
    agentFactory: (options) => {
      factoryCalls.push(options);
      return agent;
    },
  });
  return { client, agent, factoryCalls };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    platform: 'bluesky',
    accountId: ACCOUNT_DID,
    material: {
      accessJwt: testJwt(3600),
      refreshJwt: testJwt(7200),
      service: 'https://pds.test',
    },
    meta: { handle: HANDLE },
    ...overrides,
  };
}

const CREDENTIALS: Credentials = {
  identifier: HANDLE,
  password: 'app-password',
};

describe('bluesky client', () => {
  test('exposes the bluesky platform and typed capabilities', () => {
    const { client } = harness();
    expect(client.platform).toBe('bluesky');
    expect(client.capabilities).toEqual(['login', 'verify', 'post']);
    expect(typeof client.login).toBe('function');
    expect(typeof client.verify).toBe('function');
    expect(typeof client.post).toBe('function');
  });

  test('login creates an agent for the configured service and returns a session', async () => {
    const { client, agent, factoryCalls } = harness({ service: 'https://pds.test' });
    const session = await client.login(CREDENTIALS);

    expect(factoryCalls).toEqual([{ service: 'https://pds.test' }]);
    expect(agent.loginCalls).toEqual([{ identifier: HANDLE, password: 'app-password' }]);
    expect(session.platform).toBe('bluesky');
    expect(session.accountId).toBe(ACCOUNT_DID);
    expect(session.meta).toEqual({ handle: HANDLE });
    expect(session.material.accessJwt).toBe(agent.loginData.accessJwt);
    expect(session.material.refreshJwt).toBe(agent.loginData.refreshJwt);
    expect(session.material.service).toBe('https://pds.test');
    expect(session.material.password).toBeUndefined();
    expect(session.expiresAt).toBeDefined();
    expect(Number.isNaN(Date.parse(session.expiresAt ?? ''))).toBe(false);
  });

  test('login defaults to the public Bluesky service', async () => {
    const { client, factoryCalls } = harness();
    await client.login(CREDENTIALS);
    expect(factoryCalls).toEqual([{ service: DEFAULT_BLUESKY_SERVICE }]);
  });

  test('login honors a per-login service override', async () => {
    const { client, factoryCalls } = harness({ service: 'https://pds.test' });
    const session = await client.login({ ...CREDENTIALS, service: 'https://other.test' });
    expect(factoryCalls).toEqual([{ service: 'https://other.test' }]);
    expect(session.material.service).toBe('https://other.test');
  });

  test('login rejects missing credentials without calling the agent', async () => {
    const { client, factoryCalls } = harness();
    await expect(client.login({ identifier: HANDLE })).rejects.toMatchObject({
      name: 'SocialMediumError',
      kind: 'auth',
      platform: 'bluesky',
    });
    expect(factoryCalls).toHaveLength(0);
  });

  test('login maps agent auth failures to SocialMediumError(auth) without echoing the password', async () => {
    const { client, agent } = harness();
    agent.loginError = { status: 401, message: 'Invalid identifier or password' };

    let caught: unknown;
    try {
      await client.login(CREDENTIALS);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SocialMediumError);
    const error = caught as SocialMediumError;
    expect(error.kind).toBe('auth');
    expect(error.platform).toBe('bluesky');
    expect(error.message).not.toContain(CREDENTIALS.password);
  });

  test('login treats an inactive account as an auth failure', async () => {
    const { client, agent } = harness();
    agent.loginData = { ...agent.loginData, active: false };
    await expect(client.login(CREDENTIALS)).rejects.toMatchObject({ kind: 'auth' });
  });

  test('login rejects an incomplete agent response', async () => {
    const { client, agent } = harness();
    agent.loginData = { ...agent.loginData, accessJwt: '' };
    await expect(client.login(CREDENTIALS)).rejects.toMatchObject({ kind: 'verification' });
  });

  test('verify resumes the saved session and returns the profile as an account', async () => {
    const { client, agent } = harness({ service: 'https://fallback.test' });
    const session = makeSession();
    const account = await client.verify(session);

    expect(agent.resumeCalls).toHaveLength(1);
    expect(agent.resumeCalls[0]).toMatchObject({
      did: ACCOUNT_DID,
      handle: HANDLE,
      accessJwt: session.material.accessJwt,
      refreshJwt: session.material.refreshJwt,
      active: true,
    });
    expect(agent.profileCalls).toEqual([ACCOUNT_DID]);
    expect(account).toEqual({
      accountId: ACCOUNT_DID,
      handle: HANDLE,
      displayName: 'Alice',
    });
  });

  test('verify maps rate limiting to SocialMediumError(rate-limit)', async () => {
    const { client, agent } = harness();
    agent.profileError = { status: 429, message: 'Rate Limit Exceeded' };
    await expect(client.verify(makeSession())).rejects.toMatchObject({
      kind: 'rate-limit',
      platform: 'bluesky',
    });
  });

  test('verify rejects a session for another platform', async () => {
    const { client } = harness();
    const session = makeSession({ platform: 'x' });
    await expect(client.verify(session)).rejects.toMatchObject({ kind: 'unsupported' });
  });

  test('verify fails with auth when the session has no access token', async () => {
    const { client, factoryCalls } = harness();
    const session = makeSession({ material: { refreshJwt: testJwt(7200) } });
    await expect(client.verify(session)).rejects.toMatchObject({ kind: 'auth' });
    expect(factoryCalls).toHaveLength(0);
  });

  test('post publishes text through the agent and returns a receipt', async () => {
    const { client, agent } = harness();
    const receipt = await client.post(makeSession(), { text: 'Hello from the adapter' });

    expect(agent.postCalls).toHaveLength(1);
    expect(agent.postCalls[0]?.text).toBe('Hello from the adapter');
    expect(Number.isNaN(Date.parse(agent.postCalls[0]?.createdAt ?? ''))).toBe(false);
    expect(receipt.platform).toBe('bluesky');
    expect(receipt.accountId).toBe(ACCOUNT_DID);
    expect(receipt.remoteId).toBe(POST_URI);
    expect(receipt.url).toBe('https://bsky.app/profile/alice.test/post/3jtest');
    expect(receipt.raw).toEqual({ uri: POST_URI, cid: 'bafy-test-cid' });
    expect(Number.isNaN(Date.parse(receipt.publishedAt))).toBe(false);
  });

  test('post rejects empty text before touching the agent', async () => {
    const { client, factoryCalls } = harness();
    await expect(client.post(makeSession(), { text: '   ' })).rejects.toMatchObject({
      kind: 'rejected',
      platform: 'bluesky',
    });
    expect(factoryCalls).toHaveLength(0);
  });

  test('post rejects text longer than 300 characters', async () => {
    const { client, agent } = harness();
    await expect(client.post(makeSession(), { text: 'a'.repeat(301) })).rejects.toMatchObject({
      kind: 'rejected',
    });
    expect(agent.postCalls).toHaveLength(0);
  });

  test('post rejects media and scheduling as unsupported', async () => {
    const { client } = harness();
    await expect(
      client.post(makeSession(), {
        text: 'with media',
        media: [{ path: '/tmp/photo.jpg', mime: 'image/jpeg' }],
      }),
    ).rejects.toMatchObject({ kind: 'unsupported' });
    await expect(
      client.post(makeSession(), {
        text: 'scheduled',
        scheduleAt: '2030-01-01T00:00:00.000Z',
      }),
    ).rejects.toMatchObject({ kind: 'unsupported' });
  });

  test('post maps agent failures to typed errors', async () => {
    const { client, agent } = harness();
    agent.postError = { status: 500, message: 'upstream failure' };
    await expect(client.post(makeSession(), { text: 'Hello' })).rejects.toMatchObject({
      kind: 'transport',
    });

    agent.postError = { status: 401, message: 'expired' };
    await expect(client.post(makeSession(), { text: 'Hello' })).rejects.toMatchObject({
      kind: 'auth',
    });

    agent.postError = new TypeError('fetch failed');
    await expect(client.post(makeSession(), { text: 'Hello' })).rejects.toMatchObject({
      kind: 'transport',
    });
  });
});
