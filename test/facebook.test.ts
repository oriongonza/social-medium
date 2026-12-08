import { describe, expect, test } from 'bun:test';
import {
  createFacebookClient,
  DEFAULT_FACEBOOK_API_VERSION,
} from '../src/clients/facebook/index.ts';
import type {
  FacebookFetch,
  FacebookHttpResponse,
  FacebookRequestInit,
} from '../src/clients/facebook/index.ts';
import { SocialMediumError } from '../src/types.ts';
import type { Session } from '../src/types.ts';

const PAGE_ID = '1029384756';
const ACCESS_TOKEN = 'test-page-token';
const PAGE_NAME = 'Acme Page';
const POST_ID = `${PAGE_ID}_987654321`;

interface Call {
  readonly url: string;
  readonly init: FacebookRequestInit;
}

function jsonResponse(body: unknown, status = 200): FacebookHttpResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function makeClient(
  handler?: (
    url: string,
    init: FacebookRequestInit,
  ) => FacebookHttpResponse | Promise<FacebookHttpResponse>,
  options: { apiVersion?: string } = {},
): { client: ReturnType<typeof createFacebookClient>; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FacebookFetch = async (url, init) => {
    calls.push({ url, init });
    return handler === undefined
      ? jsonResponse({ id: PAGE_ID, name: PAGE_NAME })
      : handler(url, init);
  };
  return { client: createFacebookClient({ ...options, fetch }), calls };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    platform: 'facebook',
    accountId: PAGE_ID,
    material: { accessToken: ACCESS_TOKEN, pageId: PAGE_ID },
    meta: { handle: PAGE_NAME },
    ...overrides,
  };
}

async function expectFacebookError(
  promise: Promise<unknown>,
  kind: SocialMediumError['kind'],
): Promise<SocialMediumError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SocialMediumError);
    const socialError = error as SocialMediumError;
    expect(socialError.kind).toBe(kind);
    expect(socialError.platform).toBe('facebook');
    return socialError;
  }
  throw new Error(`expected a SocialMediumError with kind ${kind}`);
}

describe('facebook client', () => {
  test('exposes the facebook platform and typed capabilities', () => {
    const { client } = makeClient();
    expect(client.platform).toBe('facebook');
    expect(client.capabilities).toEqual(['login', 'verify', 'post']);
    expect(typeof client.login).toBe('function');
    expect(typeof client.verify).toBe('function');
    expect(typeof client.post).toBe('function');
  });

  test('login verifies the page with the Graph API and returns a session', async () => {
    const { client, calls } = makeClient();

    const session = await client.login({ accessToken: ACCESS_TOKEN, pageId: PAGE_ID });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      `https://graph.facebook.com/${DEFAULT_FACEBOOK_API_VERSION}/${PAGE_ID}?fields=id,name`,
    );
    expect(calls[0]?.init.method).toBe('GET');
    expect(calls[0]?.init.headers.Authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(session).toEqual({
      platform: 'facebook',
      accountId: PAGE_ID,
      material: { accessToken: ACCESS_TOKEN, pageId: PAGE_ID },
      meta: { handle: PAGE_NAME },
    });
  });

  test('login honors an explicit apiVersion and normalizes a bare version', async () => {
    const explicit = makeClient(undefined, { apiVersion: 'v19.0' });
    await explicit.client.login({ accessToken: ACCESS_TOKEN, pageId: PAGE_ID });
    expect(explicit.calls[0]?.url).toContain(
      'https://graph.facebook.com/v19.0/',
    );

    const bare = makeClient(undefined, { apiVersion: '20.0' });
    await bare.client.login({ accessToken: ACCESS_TOKEN, pageId: PAGE_ID });
    expect(bare.calls[0]?.url).toContain('https://graph.facebook.com/v20.0/');
  });

  test('login rejects missing credentials without calling fetch', async () => {
    const { client, calls } = makeClient();
    await expectFacebookError(client.login({ accessToken: ACCESS_TOKEN }), 'auth');
    await expectFacebookError(client.login({ pageId: PAGE_ID }), 'auth');
    expect(calls).toHaveLength(0);
  });

  test('login maps Graph API failures to typed errors', async () => {
    const unauthorized = makeClient(() => jsonResponse({}, 401));
    await expectFacebookError(
      unauthorized.client.login({ accessToken: ACCESS_TOKEN, pageId: PAGE_ID }),
      'auth',
    );

    const forbidden = makeClient(() => jsonResponse({}, 403));
    await expectFacebookError(
      forbidden.client.login({ accessToken: ACCESS_TOKEN, pageId: PAGE_ID }),
      'auth',
    );

    const throttled = makeClient(() => jsonResponse({}, 429));
    await expectFacebookError(
      throttled.client.login({ accessToken: ACCESS_TOKEN, pageId: PAGE_ID }),
      'rate-limit',
    );

    const badRequest = makeClient(() => jsonResponse({}, 400));
    await expectFacebookError(
      badRequest.client.login({ accessToken: ACCESS_TOKEN, pageId: PAGE_ID }),
      'rejected',
    );

    const outage = makeClient(() => jsonResponse({}, 503));
    await expectFacebookError(
      outage.client.login({ accessToken: ACCESS_TOKEN, pageId: PAGE_ID }),
      'transport',
    );

    const offline = makeClient(() => {
      throw new TypeError('fetch failed');
    });
    await expectFacebookError(
      offline.client.login({ accessToken: ACCESS_TOKEN, pageId: PAGE_ID }),
      'transport',
    );
  });

  test('login does not leak the access token in an error message', async () => {
    const { client } = makeClient(() => jsonResponse({}, 401));
    const error = await expectFacebookError(
      client.login({ accessToken: ACCESS_TOKEN, pageId: PAGE_ID }),
      'auth',
    );
    expect(error.message).not.toContain(ACCESS_TOKEN);
  });

  test('verify reads the page and returns the account', async () => {
    const { client, calls } = makeClient();
    const account = await client.verify(makeSession());

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      `https://graph.facebook.com/${DEFAULT_FACEBOOK_API_VERSION}/${PAGE_ID}?fields=id,name`,
    );
    expect(calls[0]?.init.headers.Authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(account).toEqual({ accountId: PAGE_ID, handle: PAGE_NAME });
  });

  test('verify falls back to the session account id for the page id', async () => {
    const { client, calls } = makeClient();
    const session = makeSession({ material: { accessToken: ACCESS_TOKEN } });
    await client.verify(session);
    expect(calls[0]?.url).toContain(`/${PAGE_ID}?fields=id,name`);
  });

  test('verify requires an access token without calling fetch', async () => {
    const { client, calls } = makeClient();
    const session = makeSession({ material: { pageId: PAGE_ID } });
    await expectFacebookError(client.verify(session), 'auth');
    expect(calls).toHaveLength(0);
  });

  test('verify rejects a session for another platform', async () => {
    const { client, calls } = makeClient();
    await expectFacebookError(client.verify(makeSession({ platform: 'x' })), 'unsupported');
    expect(calls).toHaveLength(0);
  });

  test('verify maps rate limiting to rate-limit', async () => {
    const { client } = makeClient(() => jsonResponse({}, 429));
    await expectFacebookError(client.verify(makeSession()), 'rate-limit');
  });

  test('post publishes to the page feed and returns a receipt', async () => {
    const { client, calls } = makeClient(() => jsonResponse({ id: POST_ID }));

    const receipt = await client.post(makeSession(), { text: 'Hello from the adapter' });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      `https://graph.facebook.com/${DEFAULT_FACEBOOK_API_VERSION}/${PAGE_ID}/feed`,
    );
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.headers.Authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(calls[0]?.init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      message: 'Hello from the adapter',
    });
    expect(receipt.platform).toBe('facebook');
    expect(receipt.accountId).toBe(PAGE_ID);
    expect(receipt.remoteId).toBe(POST_ID);
    expect(receipt.url).toBe(`https://www.facebook.com/${POST_ID}`);
    expect(Number.isNaN(Date.parse(receipt.publishedAt))).toBe(false);
    expect(receipt.raw).toEqual({ id: POST_ID });
  });

  test('post forwards options.link when provided', async () => {
    const { client, calls } = makeClient(() => jsonResponse({ id: POST_ID }));
    await client.post(makeSession(), {
      text: 'Read this',
      options: { link: 'https://example.com/article' },
    });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      message: 'Read this',
      link: 'https://example.com/article',
    });
  });

  test('post requires text and does not call fetch', async () => {
    const { client, calls } = makeClient();
    await expectFacebookError(client.post(makeSession(), { text: '   ' }), 'rejected');
    await expectFacebookError(client.post(makeSession(), {}), 'rejected');
    expect(calls).toHaveLength(0);
  });

  test('post rejects media and scheduled posts as unsupported', async () => {
    const { client, calls } = makeClient();
    await expectFacebookError(
      client.post(makeSession(), {
        text: 'with media',
        media: [{ path: '/tmp/photo.jpg', mime: 'image/jpeg' }],
      }),
      'unsupported',
    );
    await expectFacebookError(
      client.post(makeSession(), {
        text: 'scheduled',
        scheduleAt: '2030-01-01T00:00:00.000Z',
      }),
      'unsupported',
    );
    expect(calls).toHaveLength(0);
  });

  test('post requires a page access token without calling fetch', async () => {
    const { client, calls } = makeClient();
    const session = makeSession({ material: { pageId: PAGE_ID } });
    await expectFacebookError(client.post(session, { text: 'Hello' }), 'auth');
    expect(calls).toHaveLength(0);
  });

  test('post treats a missing post id as a verification failure', async () => {
    const { client } = makeClient(() => jsonResponse({}));
    await expectFacebookError(client.post(makeSession(), { text: 'Hello' }), 'verification');
  });

  test('post maps Graph API failures to typed errors', async () => {
    const cases = [
      [401, 'auth'],
      [403, 'auth'],
      [429, 'rate-limit'],
      [400, 'rejected'],
      [500, 'transport'],
    ] as const;
    for (const [status, kind] of cases) {
      const { client } = makeClient(() => jsonResponse({}, status));
      const error = await expectFacebookError(
        client.post(makeSession(), { text: 'Hello' }),
        kind,
      );
      expect(error.message).not.toContain(ACCESS_TOKEN);
    }

    const offline = makeClient(() => {
      throw new TypeError('fetch failed');
    });
    await expectFacebookError(
      offline.client.post(makeSession(), { text: 'Hello' }),
      'transport',
    );
  });

  test('rejects an invalid apiVersion synchronously', () => {
    expect(() => createFacebookClient({ apiVersion: 'latest' })).toThrow(
      SocialMediumError,
    );
  });
});
