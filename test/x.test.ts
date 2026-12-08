import { describe, expect, test } from 'bun:test';

import { createXClient } from '../src/clients/x/index.ts';
import type { XSidecarRequest, XSidecarResponse } from '../src/clients/x/index.ts';
import { SocialMediumError } from '../src/types.ts';
import type { Session } from '../src/types.ts';

/** Fully fake session; no real network token or credential is involved. */
const X_SESSION: Session = {
  platform: 'x',
  accountId: '42',
  material: {
    cookies: '{"auth_token":"test-only-cookie"}',
    screenName: 'example',
  },
  expiresAt: '2030-01-01T00:00:00.000Z',
};

const SIDECAR_SESSION = {
  accountId: '42',
  material: {
    cookies: '{"auth_token":"test-only-cookie"}',
    screenName: 'example',
  },
  expiresAt: '2030-01-01T00:00:00.000Z',
} as const;

function recorder(...responses: XSidecarResponse[]) {
  const requests: XSidecarRequest[] = [];
  const run = async (request: XSidecarRequest): Promise<XSidecarResponse> => {
    requests.push(request);
    const response = responses.shift();
    if (response === undefined) {
      throw new Error('unexpected sidecar call');
    }
    return response;
  };
  return { requests, run };
}

async function rejection(promise: Promise<unknown>): Promise<SocialMediumError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SocialMediumError) return error;
    throw error;
  }
  throw new Error('expected the promise to reject');
}

describe('X adapter', () => {
  test('exposes the X platform and its capabilities', () => {
    const client = createXClient({ run: recorder().run });
    expect(client.platform).toBe('x');
    expect(client.capabilities).toEqual(['login', 'verify', 'post']);
  });

  test('login maps credentials to the sidecar and maps the session back', async () => {
    const { requests, run } = recorder({
      ok: true,
      session: SIDECAR_SESSION,
    });
    const client = createXClient({ run });

    const session = await client.login({
      username: 'example',
      email: 'example@example.test',
      password: 'not-a-real-password',
    });

    expect(requests).toEqual([
      {
        op: 'login',
        credentials: {
          username: 'example',
          email: 'example@example.test',
          password: 'not-a-real-password',
        },
      },
    ]);
    expect(session).toEqual({
      platform: 'x',
      accountId: '42',
      material: SIDECAR_SESSION.material,
      expiresAt: '2030-01-01T00:00:00.000Z',
    });
  });

  test('login forwards a cookie-file credential unchanged', async () => {
    const { requests, run } = recorder({
      ok: true,
      session: {
        accountId: '42',
        material: { cookies: '{"auth_token":"test-only-cookie"}' },
      },
    });
    const client = createXClient({ run });

    const session = await client.login({
      cookies_file: '/tmp/test-only-cookies.json',
    });

    expect(requests).toEqual([
      {
        op: 'login',
        credentials: { cookies_file: '/tmp/test-only-cookies.json' },
      },
    ]);
    expect(session.expiresAt).toBeUndefined();
  });

  test('verify maps the session and returns the account handle', async () => {
    const { requests, run } = recorder({
      ok: true,
      account: { accountId: '42', handle: 'example' },
    });
    const client = createXClient({ run });

    const account = await client.verify(X_SESSION);

    expect(requests).toEqual([
      { op: 'verify', session: SIDECAR_SESSION },
    ]);
    expect(account).toEqual({ accountId: '42', handle: 'example' });
  });

  test('post maps text and returns a typed receipt', async () => {
    const { requests, run } = recorder({
      ok: true,
      receipt: {
        remoteId: '99',
        url: 'https://x.com/example/status/99',
        publishedAt: '2026-12-08T20:00:00.000Z',
      },
    });
    const client = createXClient({ run });

    const receipt = await client.post(X_SESSION, { text: 'hello world' });

    expect(requests).toEqual([
      {
        op: 'post',
        session: SIDECAR_SESSION,
        input: { text: 'hello world' },
      },
    ]);
    expect(receipt).toEqual({
      platform: 'x',
      accountId: '42',
      remoteId: '99',
      url: 'https://x.com/example/status/99',
      publishedAt: '2026-12-08T20:00:00.000Z',
    });
  });

  test.each([
    'auth',
    'verification',
    'rate-limit',
    'rejected',
    'unsupported',
    'transport',
  ] as const)('normalizes a %s sidecar failure', async (kind) => {
    const { run } = recorder({
      ok: false,
      error: { kind, message: `${kind} failure` },
    });

    const error = await rejection(
      createXClient({ run }).login({ username: 'example' }),
    );

    expect(error).toBeInstanceOf(SocialMediumError);
    expect(error.kind).toBe(kind);
    expect(error.platform).toBe('x');
    expect(error.message).toBe(`${kind} failure`);
  });

  test('maps unknown sidecar error kinds to rejected', async () => {
    const { run } = recorder({
      ok: false,
      error: { kind: 'not-a-real-kind', message: 'no' },
    });

    const error = await rejection(
      createXClient({ run }).login({ username: 'example' }),
    );

    expect(error.kind).toBe('rejected');
  });

  test('maps malformed sidecar responses to transport errors', async () => {
    const { run } = recorder({ ok: true });

    const error = await rejection(
      createXClient({ run }).login({ username: 'example' }),
    );

    expect(error.kind).toBe('transport');
  });

  test('maps a thrown runner failure to transport, preserving typed errors', async () => {
    const plainFailure = await rejection(
      createXClient({
        run: async () => {
          throw new Error('sidecar vanished');
        },
      }).login({ username: 'example' }),
    );
    expect(plainFailure.kind).toBe('transport');

    const original = new SocialMediumError('rate-limit', 'slow down', 'x');
    const typedFailure = await rejection(
      createXClient({
        run: async () => {
          throw original;
        },
      }).login({ username: 'example' }),
    );
    expect(typedFailure).toBe(original);
  });

  test('rejects unsupported post inputs before calling the sidecar', async () => {
    const { requests, run } = recorder();
    const client = createXClient({ run });

    const empty = await rejection(client.post(X_SESSION, { text: '   ' }));
    expect(empty.kind).toBe('rejected');

    const media = await rejection(
      client.post(X_SESSION, {
        text: 'hello',
        media: [{ path: '/tmp/example.png', mime: 'image/png' }],
      }),
    );
    expect(media.kind).toBe('unsupported');

    const scheduled = await rejection(
      client.post(X_SESSION, {
        text: 'hello',
        scheduleAt: '2030-01-01T00:00:00Z',
      }),
    );
    expect(scheduled.kind).toBe('unsupported');

    expect(requests).toHaveLength(0);
  });

  test('rejects a non-X session before calling the sidecar', async () => {
    const { requests, run } = recorder();
    const client = createXClient({ run });
    const wrongPlatform = {
      ...X_SESSION,
      platform: 'bluesky',
    } as unknown as Session;

    const error = await rejection(client.verify(wrongPlatform));

    expect(error.kind).toBe('unsupported');
    expect(requests).toHaveLength(0);
  });
});
