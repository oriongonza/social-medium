import { describe, expect, test } from 'bun:test';
import {
  createLinkedInClient,
  DEFAULT_LINKEDIN_VERSION,
} from '../src/clients/linkedin/index.ts';
import type {
  LinkedInFetch,
  LinkedInHttpResponse,
  LinkedInRequestInit,
} from '../src/clients/linkedin/index.ts';
import { SocialMediumError } from '../src/types.ts';
import type { Session } from '../src/types.ts';

const ACCESS_TOKEN = 'test-linkedin-token';
const AUTHOR_URN = 'urn:li:person:abc123';
const SUBJECT = 'abc123';
const MEMBER_NAME = 'Ada Lovelace';
const POST_ID = 'urn:li:share:987654321';

interface Call {
  readonly url: string;
  readonly init: LinkedInRequestInit;
}

function response(
  body: string,
  status = 200,
  headers: Readonly<Record<string, string>> = {},
): LinkedInHttpResponse {
  const lowered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) lowered[key.toLowerCase()] = value;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lowered[name.toLowerCase()] ?? null },
    text: async () => body,
  };
}

function jsonResponse(body: unknown, status = 200): LinkedInHttpResponse {
  return response(JSON.stringify(body), status, {
    'content-type': 'application/json',
  });
}

function makeClient(
  handler?: (
    url: string,
    init: LinkedInRequestInit,
  ) => LinkedInHttpResponse | Promise<LinkedInHttpResponse>,
  options: { version?: string } = {},
): { client: ReturnType<typeof createLinkedInClient>; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: LinkedInFetch = async (url, init) => {
    calls.push({ url, init });
    return handler === undefined
      ? jsonResponse({ sub: SUBJECT, name: MEMBER_NAME })
      : handler(url, init);
  };
  return { client: createLinkedInClient({ ...options, fetch }), calls };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    platform: 'linkedin',
    accountId: SUBJECT,
    material: { accessToken: ACCESS_TOKEN, authorUrn: AUTHOR_URN },
    meta: { handle: MEMBER_NAME },
    ...overrides,
  };
}

async function expectLinkedInError(
  promise: Promise<unknown>,
  kind: SocialMediumError['kind'],
): Promise<SocialMediumError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SocialMediumError);
    const socialError = error as SocialMediumError;
    expect(socialError.kind).toBe(kind);
    expect(socialError.platform).toBe('linkedin');
    return socialError;
  }
  throw new Error(`expected a SocialMediumError with kind ${kind}`);
}

describe('linkedin client', () => {
  test('exposes the linkedin platform and typed capabilities', () => {
    const { client } = makeClient();
    expect(client.platform).toBe('linkedin');
    expect(client.capabilities).toEqual(['login', 'verify', 'post']);
    expect(typeof client.login).toBe('function');
    expect(typeof client.verify).toBe('function');
    expect(typeof client.post).toBe('function');
  });

  test('login verifies the token with userinfo and returns a session', async () => {
    const { client, calls } = makeClient();

    const session = await client.login({ accessToken: ACCESS_TOKEN, authorUrn: AUTHOR_URN });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.linkedin.com/v2/userinfo');
    expect(calls[0]?.init.method).toBe('GET');
    expect(calls[0]?.init.headers.Authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(session).toEqual({
      platform: 'linkedin',
      accountId: SUBJECT,
      material: { accessToken: ACCESS_TOKEN, authorUrn: AUTHOR_URN },
      meta: { handle: MEMBER_NAME },
    });
  });

  test('login falls back to the email when the name is absent', async () => {
    const { client } = makeClient(() =>
      jsonResponse({ sub: SUBJECT, email: 'ada@example.com' }),
    );
    const session = await client.login({ accessToken: ACCESS_TOKEN, authorUrn: AUTHOR_URN });
    expect(session.meta).toEqual({ handle: 'ada@example.com' });
  });

  test('login omits meta.handle when userinfo has no name or email', async () => {
    const { client } = makeClient(() => jsonResponse({ sub: SUBJECT }));
    const session = await client.login({ accessToken: ACCESS_TOKEN, authorUrn: AUTHOR_URN });
    expect(session.meta).toBeUndefined();
  });

  test('login rejects missing credentials without calling fetch', async () => {
    const { client, calls } = makeClient();
    await expectLinkedInError(client.login({ authorUrn: AUTHOR_URN }), 'auth');
    await expectLinkedInError(client.login({ accessToken: ACCESS_TOKEN }), 'auth');
    expect(calls).toHaveLength(0);
  });

  test('login rejects a userinfo payload without a subject', async () => {
    const { client } = makeClient(() => jsonResponse({ name: MEMBER_NAME }));
    await expectLinkedInError(
      client.login({ accessToken: ACCESS_TOKEN, authorUrn: AUTHOR_URN }),
      'verification',
    );
  });

  test('login maps API failures to typed errors', async () => {
    const unauthorized = makeClient(() => jsonResponse({}, 401));
    const error = await expectLinkedInError(
      unauthorized.client.login({ accessToken: ACCESS_TOKEN, authorUrn: AUTHOR_URN }),
      'auth',
    );
    expect(error.message).not.toContain(ACCESS_TOKEN);

    const throttled = makeClient(() => jsonResponse({}, 429));
    await expectLinkedInError(
      throttled.client.login({ accessToken: ACCESS_TOKEN, authorUrn: AUTHOR_URN }),
      'rate-limit',
    );

    const malformed = makeClient(() => response('not json', 200));
    await expectLinkedInError(
      malformed.client.login({ accessToken: ACCESS_TOKEN, authorUrn: AUTHOR_URN }),
      'transport',
    );
  });

  test('verify reads userinfo and returns the account', async () => {
    const { client, calls } = makeClient();
    const account = await client.verify(makeSession());

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.linkedin.com/v2/userinfo');
    expect(calls[0]?.init.headers.Authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(account).toEqual({ accountId: SUBJECT, handle: MEMBER_NAME });
  });

  test('verify requires an access token without calling fetch', async () => {
    const { client, calls } = makeClient();
    const session = makeSession({ material: { authorUrn: AUTHOR_URN } });
    await expectLinkedInError(client.verify(session), 'auth');
    expect(calls).toHaveLength(0);
  });

  test('verify rejects a session for another platform', async () => {
    const { client, calls } = makeClient();
    await expectLinkedInError(client.verify(makeSession({ platform: 'x' })), 'unsupported');
    expect(calls).toHaveLength(0);
  });

  test('post publishes through the REST posts endpoint and uses x-restli-id', async () => {
    const { client, calls } = makeClient(() =>
      response('', 201, { 'x-restli-id': POST_ID }),
    );

    const receipt = await client.post(makeSession(), { text: 'Hello from the adapter' });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.linkedin.com/rest/posts');
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.headers.Authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(calls[0]?.init.headers['Content-Type']).toBe('application/json');
    expect(calls[0]?.init.headers['LinkedIn-Version']).toBe(DEFAULT_LINKEDIN_VERSION);
    expect(calls[0]?.init.headers['X-Restli-Protocol-Version']).toBe('2.0.0');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      author: AUTHOR_URN,
      commentary: 'Hello from the adapter',
      visibility: 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED' },
      lifecycleState: 'PUBLISHED',
    });
    expect(receipt).toEqual({
      platform: 'linkedin',
      accountId: SUBJECT,
      remoteId: POST_ID,
      url: `https://www.linkedin.com/feed/update/${POST_ID}`,
      publishedAt: receipt.publishedAt,
      raw: { id: POST_ID },
    });
    expect(Number.isNaN(Date.parse(receipt.publishedAt))).toBe(false);
  });

  test('post falls back to the body id when x-restli-id is absent', async () => {
    const { client } = makeClient(() => jsonResponse({ id: POST_ID }, 201));
    const receipt = await client.post(makeSession(), { text: 'Hello' });
    expect(receipt.remoteId).toBe(POST_ID);
    expect(receipt.raw).toEqual({ id: POST_ID });
  });

  test('post honors an explicit API version', async () => {
    const { client, calls } = makeClient(
      () => response('', 201, { 'x-restli-id': POST_ID }),
      { version: '202512' },
    );
    await client.post(makeSession(), { text: 'Hello' });
    expect(calls[0]?.init.headers['LinkedIn-Version']).toBe('202512');
  });

  test('post requires text and does not call fetch', async () => {
    const { client, calls } = makeClient();
    await expectLinkedInError(client.post(makeSession(), { text: '   ' }), 'rejected');
    await expectLinkedInError(client.post(makeSession(), {}), 'rejected');
    expect(calls).toHaveLength(0);
  });

  test('post rejects media and scheduled posts as unsupported', async () => {
    const { client, calls } = makeClient();
    await expectLinkedInError(
      client.post(makeSession(), {
        text: 'with media',
        media: [{ path: '/tmp/photo.jpg', mime: 'image/jpeg' }],
      }),
      'unsupported',
    );
    await expectLinkedInError(
      client.post(makeSession(), {
        text: 'scheduled',
        scheduleAt: '2030-01-01T00:00:00.000Z',
      }),
      'unsupported',
    );
    expect(calls).toHaveLength(0);
  });

  test('post requires the author URN without calling fetch', async () => {
    const { client, calls } = makeClient();
    const session = makeSession({ material: { accessToken: ACCESS_TOKEN } });
    await expectLinkedInError(client.post(session, { text: 'Hello' }), 'auth');
    expect(calls).toHaveLength(0);
  });

  test('post treats a missing post id as a verification failure', async () => {
    const { client } = makeClient(() => response('', 201));
    await expectLinkedInError(client.post(makeSession(), { text: 'Hello' }), 'verification');
  });

  test('post maps API failures to typed errors', async () => {
    const cases = [
      [401, 'auth'],
      [403, 'auth'],
      [429, 'rate-limit'],
      [400, 'rejected'],
      [500, 'transport'],
    ] as const;
    for (const [status, kind] of cases) {
      const { client } = makeClient(() => response('', status));
      const error = await expectLinkedInError(
        client.post(makeSession(), { text: 'Hello' }),
        kind,
      );
      expect(error.message).not.toContain(ACCESS_TOKEN);
    }

    const offline = makeClient(() => {
      throw new TypeError('fetch failed');
    });
    await expectLinkedInError(
      offline.client.post(makeSession(), { text: 'Hello' }),
      'transport',
    );
  });

  test('rejects an invalid version synchronously', () => {
    expect(() => createLinkedInClient({ version: '2026-01' })).toThrow(SocialMediumError);
  });
});
