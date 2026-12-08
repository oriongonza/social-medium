import { describe, expect, test } from 'bun:test';
import {
  createPinterestClient,
  type PinterestFetch,
  type PinterestRequestInit,
} from '../src/clients/pinterest/index.ts';
import { SocialMediumError, type Session } from '../src/types.ts';

const SESSION: Session = {
  platform: 'pinterest',
  accountId: 'ada',
  material: { accessToken: 'token-1', boardId: 'board-7' },
};

type FetchCall = Readonly<{ url: string; init?: PinterestRequestInit }>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function collector(
  responses: readonly (Response | Error | (() => Response))[],
): { fetch: PinterestFetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: PinterestFetch = async (url, init) => {
    calls.push({ url, ...(init === undefined ? {} : { init }) });
    const next = responses[calls.length - 1];
    if (next === undefined) throw new Error(`unexpected Pinterest request: ${url}`);
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next() : next;
  };
  return { fetch: fetchImpl, calls };
}

async function expectKind(
  promise: Promise<unknown>,
  kind: SocialMediumError['kind'],
): Promise<SocialMediumError> {
  try {
    await promise;
    throw new Error(`expected the request to fail with "${kind}"`);
  } catch (error) {
    expect(error).toBeInstanceOf(SocialMediumError);
    const typed = error as SocialMediumError;
    expect(typed.kind).toBe(kind);
    expect(typed.platform).toBe('pinterest');
    return typed;
  }
}

function requestBody(call: FetchCall): Record<string, unknown> {
  const body = call.init?.body;
  if (typeof body !== 'string') throw new Error('request has no JSON body');
  return JSON.parse(body) as Record<string, unknown>;
}

describe('pinterest client', () => {
  test('login, verify and post map the Pinterest v5 API', async () => {
    const { fetch, calls } = collector([
      json({ username: 'ada', id: 'user-1' }),
      json({ username: 'ada', id: 'user-1' }),
      json({ id: 'pin-9', created_at: '2026-12-08T20:00:00.000Z' }),
    ]);
    const client = createPinterestClient({ fetch });

    const session = await client.login({ accessToken: 'token-1', boardId: 'board-7' });
    expect(session).toEqual({
      platform: 'pinterest',
      accountId: 'ada',
      material: { accessToken: 'token-1', boardId: 'board-7' },
      meta: { handle: 'ada' },
    });

    const account = await client.verify(session);
    expect(account).toEqual({ accountId: 'ada', handle: 'ada' });

    const receipt = await client.post(session, {
      text: 'Hello\nworld',
      options: {
        imageUrl: 'https://example.com/photo.jpg',
        link: 'https://example.com/post',
      },
    });
    expect(receipt).toMatchObject({
      platform: 'pinterest',
      accountId: 'ada',
      remoteId: 'pin-9',
      url: 'https://www.pinterest.com/pin/pin-9/',
      publishedAt: '2026-12-08T20:00:00.000Z',
    });

    expect(calls).toHaveLength(3);
    expect(calls[0]?.url).toBe('https://api.pinterest.com/v5/user_account');
    expect(calls[0]?.init?.method).toBe('GET');
    expect(calls[0]?.init?.headers).toEqual({
      Authorization: 'Bearer token-1',
      Accept: 'application/json',
    });

    expect(calls[1]?.url).toBe('https://api.pinterest.com/v5/user_account');
    expect(calls[1]?.init?.headers?.['Authorization']).toBe('Bearer token-1');

    expect(calls[2]?.url).toBe('https://api.pinterest.com/v5/pins');
    expect(calls[2]?.init?.method).toBe('POST');
    expect(calls[2]?.init?.headers?.['Content-Type']).toBe('application/json');
    expect(requestBody(calls[2]!)).toEqual({
      board_id: 'board-7',
      title: 'Hello',
      description: 'Hello\nworld',
      media_source: {
        source_type: 'image_url',
        url: 'https://example.com/photo.jpg',
      },
      link: 'https://example.com/post',
    });
  });

  test('omits link when it is not supplied', async () => {
    const { fetch, calls } = collector([json({ id: 'pin-1' })]);
    const client = createPinterestClient({ fetch });

    await client.post(SESSION, {
      text: 'Just an image',
      options: { imageUrl: 'https://example.com/photo.jpg' },
    });

    const body = requestBody(calls[0]!);
    expect(body).toEqual({
      board_id: 'board-7',
      title: 'Just an image',
      description: 'Just an image',
      media_source: {
        source_type: 'image_url',
        url: 'https://example.com/photo.jpg',
      },
    });
    expect('link' in body).toBe(false);
  });

  test('falls back to the id when Pinterest has no username', async () => {
    const { fetch } = collector([json({ id: 'user-9' })]);
    const client = createPinterestClient({ fetch });
    await expect(
      client.login({ accessToken: 'token-1', boardId: 'board-7' }),
    ).resolves.toMatchObject({ accountId: 'user-9', meta: { handle: 'user-9' } });
  });

  test('falls back to a constructed pin URL and keeps the API raw payload', async () => {
    const { fetch } = collector([json({ id: 'pin 1' })]);
    const client = createPinterestClient({ fetch });

    const receipt = await client.post(SESSION, {
      options: { imageUrl: 'https://example.com/photo.jpg' },
    });
    expect(receipt.url).toBe('https://www.pinterest.com/pin/pin%201/');
    expect(receipt.raw).toEqual({ id: 'pin 1' });
    expect(Number.isNaN(Date.parse(receipt.publishedAt))).toBe(false);
  });

  test('maps Pinterest HTTP failures to typed errors', async () => {
    const cases: readonly (readonly [number, SocialMediumError['kind']])[] = [
      [401, 'auth'],
      [403, 'auth'],
      [429, 'rate-limit'],
      [400, 'rejected'],
      [500, 'transport'],
    ];
    for (const [status, kind] of cases) {
      const client = createPinterestClient({
        fetch: async () => json({ message: `status ${status}` }, status),
      });
      const error = await expectKind(client.verify(SESSION), kind);
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain('token-1');
    }
  });

  test('maps network and invalid-JSON failures to transport errors', async () => {
    const offline = createPinterestClient({
      fetch: async () => {
        throw new TypeError('offline');
      },
    });
    await expectKind(offline.verify(SESSION), 'transport');

    const invalid = createPinterestClient({ fetch: async () => new Response('<html>') });
    await expectKind(invalid.verify(SESSION), 'transport');

    const noIdentity = createPinterestClient({ fetch: async () => json({}) });
    await expectKind(noIdentity.verify(SESSION), 'transport');
  });

  test('requires an image URL and rejects local media', async () => {
    let called = false;
    const client = createPinterestClient({
      fetch: async () => {
        called = true;
        return json({ id: 'pin-1' });
      },
    });

    await expectKind(client.post(SESSION, { text: 'text only' }), 'unsupported');
    await expectKind(
      client.post(SESSION, {
        text: 'local',
        media: [{ path: '/tmp/photo.jpg', mime: 'image/jpeg' }],
        options: { imageUrl: 'https://example.com/photo.jpg' },
      }),
      'unsupported',
    );
    await expectKind(
      client.post(SESSION, {
        options: { imageUrl: 'https://example.com/photo.jpg' },
        scheduleAt: '2027-01-01T00:00:00.000Z',
      }),
      'unsupported',
    );
    expect(called).toBe(false);
  });

  test('rejects missing credentials and wrong-platform sessions before calling fetch', async () => {
    let called = false;
    const client = createPinterestClient({
      fetch: async () => {
        called = true;
        return json({ username: 'ada' });
      },
    });

    await expectKind(client.login({ boardId: 'board-7' }), 'auth');
    await expectKind(client.login({ accessToken: 'token-1' }), 'auth');
    await expectKind(
      client.verify({
        platform: 'x',
        accountId: 'ada',
        material: { accessToken: 'token-1' },
      }),
      'unsupported',
    );
    await expectKind(
      client.post(
        { platform: 'pinterest', accountId: 'ada', material: { accessToken: 'token-1' } },
        { options: { imageUrl: 'https://example.com/photo.jpg' } },
      ),
      'auth',
    );
    expect(called).toBe(false);
  });

  test('exposes platform and capabilities without network access', () => {
    const client = createPinterestClient({
      fetch: async () => {
        throw new Error('fetch should not be called');
      },
    });
    expect(client.platform).toBe('pinterest');
    expect(client.capabilities).toEqual(['login', 'verify', 'post']);
  });
});
