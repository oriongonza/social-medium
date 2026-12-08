import { describe, expect, test } from 'bun:test';
import type { VimeoRequestOptions, VimeoRequestResult } from '@vimeo/vimeo';

import {
  createVimeoClient,
  type VimeoApiClient,
  type VimeoClientConfig,
} from '../src/clients/vimeo/index.ts';
import { SocialMediumError } from '../src/types.ts';
import type { Credentials, Session } from '../src/types.ts';

const CLIENT_ID = 'client-id-42';
const CLIENT_SECRET = 'client-secret-42';
const ACCESS_TOKEN = 'access-token-42';
const ACCOUNT_URI = '/users/4242';
const VIDEO_URI = '/videos/987654';

class FakeVimeoClient implements VimeoApiClient {
  readonly requestCalls: Array<string | VimeoRequestOptions> = [];
  readonly uploadCalls: Array<{ file: string; params?: Record<string, unknown> }> = [];

  meResult: VimeoRequestResult = {
    statusCode: 200,
    body: { uri: ACCOUNT_URI, name: 'Alice' },
  };
  requestError: unknown;
  uploadResult: unknown = VIDEO_URI;
  uploadError: unknown;

  async request(options: string | VimeoRequestOptions): Promise<VimeoRequestResult> {
    this.requestCalls.push(options);
    if (this.requestError !== undefined) throw this.requestError;
    return this.meResult;
  }

  async upload(file: string, params?: Record<string, unknown>): Promise<unknown> {
    this.uploadCalls.push(params === undefined ? { file } : { file, params });
    if (this.uploadError !== undefined) throw this.uploadError;
    return this.uploadResult;
  }
}

interface Harness {
  readonly client: ReturnType<typeof createVimeoClient>;
  readonly fake: FakeVimeoClient;
  readonly factoryCalls: VimeoClientConfig[];
}

function harness(): Harness {
  const fake = new FakeVimeoClient();
  const factoryCalls: VimeoClientConfig[] = [];
  const client = createVimeoClient({
    clientFactory: (config) => {
      factoryCalls.push(config);
      return fake;
    },
  });
  return { client, fake, factoryCalls };
}

const CREDENTIALS: Credentials = {
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  accessToken: ACCESS_TOKEN,
};

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    platform: 'vimeo',
    accountId: ACCOUNT_URI,
    material: { clientId: CLIENT_ID, accessToken: ACCESS_TOKEN },
    meta: { handle: 'Alice' },
    ...overrides,
  };
}

describe('vimeo client', () => {
  test('exposes the vimeo platform and typed capabilities', () => {
    const { client } = harness();
    expect(client.platform).toBe('vimeo');
    expect(client.capabilities).toEqual(['login', 'verify', 'post', 'upload', 'media']);
    expect(typeof client.login).toBe('function');
    expect(typeof client.verify).toBe('function');
    expect(typeof client.post).toBe('function');
  });

  test('login checks GET /me and stores the access token in a session', async () => {
    const { client, fake, factoryCalls } = harness();
    const session = await client.login(CREDENTIALS);

    expect(factoryCalls).toEqual([
      { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, accessToken: ACCESS_TOKEN },
    ]);
    expect(fake.requestCalls).toEqual([{ path: '/me', method: 'GET' }]);
    expect(session).toEqual({
      platform: 'vimeo',
      accountId: ACCOUNT_URI,
      material: { clientId: CLIENT_ID, accessToken: ACCESS_TOKEN },
      meta: { handle: 'Alice' },
    });
    expect(session.material.clientSecret).toBeUndefined();
  });

  test('login rejects each missing credential with a typed auth error', async () => {
    const { client, factoryCalls } = harness();
    for (const key of ['clientId', 'clientSecret', 'accessToken']) {
      const credentials: Record<string, string> = { ...CREDENTIALS };
      delete credentials[key];
      await expect(client.login(credentials)).rejects.toMatchObject({
        name: 'SocialMediumError',
        kind: 'auth',
        platform: 'vimeo',
      });
    }
    expect(factoryCalls).toHaveLength(0);
  });

  test('login rejects a malformed /me payload as a verification failure', async () => {
    const { client, fake } = harness();
    fake.meResult = { statusCode: 200, body: { name: 'Alice' } };
    await expect(client.login(CREDENTIALS)).rejects.toMatchObject({
      kind: 'verification',
      platform: 'vimeo',
    });
  });

  test('login maps rejected tokens to auth without echoing the token', async () => {
    const { client, fake } = harness();
    fake.requestError = { status: 401, message: 'invalid token' };

    try {
      await client.login(CREDENTIALS);
      throw new Error('expected login to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediumError);
      const typed = error as SocialMediumError;
      expect(typed.kind).toBe('auth');
      expect(typed.platform).toBe('vimeo');
      expect(typed.message).not.toContain(ACCESS_TOKEN);
      expect(typed.message).not.toContain(CLIENT_SECRET);
    }
  });

  test('verify reads GET /me from the stored session', async () => {
    const { client, fake, factoryCalls } = harness();
    const account = await client.verify(makeSession());

    expect(factoryCalls).toEqual([
      { clientId: CLIENT_ID, clientSecret: '', accessToken: ACCESS_TOKEN },
    ]);
    expect(fake.requestCalls).toEqual([{ path: '/me', method: 'GET' }]);
    expect(account).toEqual({ accountId: ACCOUNT_URI, handle: 'Alice' });
  });

  test('verify falls back to the numeric id when /me has no uri', async () => {
    const { client, fake } = harness();
    fake.meResult = { statusCode: 200, body: { id: 4242, name: 'Alice' } };
    await expect(client.verify(makeSession())).resolves.toEqual({
      accountId: '4242',
      handle: 'Alice',
    });
  });

  test('verify maps rate limiting to a typed error', async () => {
    const { client, fake } = harness();
    fake.requestError = { statusCode: 429, message: 'slow down' };
    await expect(client.verify(makeSession())).rejects.toMatchObject({
      kind: 'rate-limit',
      platform: 'vimeo',
    });
  });

  test('verify rejects a session for another platform before creating a client', async () => {
    const { client, factoryCalls } = harness();
    await expect(
      client.verify(makeSession({ platform: 'tumblr' })),
    ).rejects.toMatchObject({ kind: 'unsupported' });
    expect(factoryCalls).toHaveLength(0);
  });

  test('verify requires an access token in the session', async () => {
    const { client, factoryCalls } = harness();
    await expect(
      client.verify(makeSession({ material: { clientId: CLIENT_ID } })),
    ).rejects.toMatchObject({ kind: 'auth' });
    expect(factoryCalls).toHaveLength(0);
  });

  test('post uploads one video and returns a canonical receipt', async () => {
    const { client, fake } = harness();
    const receipt = await client.post(makeSession(), {
      text: 'A short film',
      media: [{ path: '/tmp/clip.mp4', mime: 'video/mp4' }],
      options: { title: 'My film' },
    });

    expect(fake.uploadCalls).toEqual([
      {
        file: '/tmp/clip.mp4',
        params: { name: 'My film', description: 'A short film' },
      },
    ]);
    expect(receipt).toMatchObject({
      platform: 'vimeo',
      accountId: ACCOUNT_URI,
      remoteId: VIDEO_URI,
      url: 'https://vimeo.com/987654',
    });
    expect(Number.isNaN(Date.parse(receipt.publishedAt))).toBe(false);
    expect(receipt.raw).toBe(VIDEO_URI);
  });

  test('post derives the video title from the first line when no title is supplied', async () => {
    const { client, fake } = harness();
    await client.post(makeSession(), {
      text: 'First line\nSecond line',
      media: [{ path: '/tmp/clip.mp4', mime: 'video/mp4' }],
    });

    expect(fake.uploadCalls[0]?.params).toEqual({
      name: 'First line',
      description: 'First line\nSecond line',
    });
  });

  test('post accepts a URL returned by an injected upload implementation', async () => {
    const { client, fake } = harness();
    fake.uploadResult = { uri: '/videos/1', url: 'https://vimeo.com/1' };
    const receipt = await client.post(makeSession(), {
      media: [{ path: '/tmp/clip.mp4', mime: 'video/mp4' }],
    });
    expect(receipt.remoteId).toBe('/videos/1');
    expect(receipt.url).toBe('https://vimeo.com/1');
  });

  test('post requires exactly one video media file before creating a client', async () => {
    const { client, factoryCalls } = harness();
    await expect(client.post(makeSession(), {})).rejects.toMatchObject({
      kind: 'unsupported',
      platform: 'vimeo',
    });
    await expect(
      client.post(makeSession(), {
        media: [
          { path: '/tmp/a.mp4', mime: 'video/mp4' },
          { path: '/tmp/b.mp4', mime: 'video/mp4' },
        ],
      }),
    ).rejects.toMatchObject({ kind: 'unsupported' });
    await expect(
      client.post(makeSession(), {
        media: [{ path: '/tmp/picture.png', mime: 'image/png' }],
      }),
    ).rejects.toMatchObject({ kind: 'unsupported' });
    expect(factoryCalls).toHaveLength(0);
  });

  test('post rejects scheduling as unsupported', async () => {
    const { client, factoryCalls } = harness();
    await expect(
      client.post(makeSession(), {
        media: [{ path: '/tmp/clip.mp4', mime: 'video/mp4' }],
        scheduleAt: '2030-01-01T00:00:00.000Z',
      }),
    ).rejects.toMatchObject({ kind: 'unsupported' });
    expect(factoryCalls).toHaveLength(0);
  });

  test('post maps upload failures to typed errors without leaking the token', async () => {
    const { client, fake } = harness();
    fake.uploadError = { statusCode: 500, message: 'upload failed' };

    try {
      await client.post(makeSession(), {
        media: [{ path: '/tmp/clip.mp4', mime: 'video/mp4' }],
      });
      throw new Error('expected post to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediumError);
      const typed = error as SocialMediumError;
      expect(typed.kind).toBe('transport');
      expect(typed.platform).toBe('vimeo');
      expect(typed.message).not.toContain(ACCESS_TOKEN);
    }

    fake.uploadError = { status: 403, message: 'forbidden' };
    await expect(
      client.post(makeSession(), {
        media: [{ path: '/tmp/clip.mp4', mime: 'video/mp4' }],
      }),
    ).rejects.toMatchObject({ kind: 'auth' });
  });

  test('post reports an upload without a uri as a verification failure', async () => {
    const { client, fake } = harness();
    fake.uploadResult = {};
    await expect(
      client.post(makeSession(), {
        media: [{ path: '/tmp/clip.mp4', mime: 'video/mp4' }],
      }),
    ).rejects.toMatchObject({ kind: 'verification', platform: 'vimeo' });
  });
});
