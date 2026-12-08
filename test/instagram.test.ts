import { describe, expect, test } from 'bun:test';
import {
  createInstagramClient,
  type InstagramClientOptions,
  type InstagramRequest,
  type InstagramResponse,
  type InstagramRun,
} from '../src/clients/instagram/index.ts';
import { SocialMediumError, type Session } from '../src/types.ts';

const session: Session = {
  platform: 'instagram',
  accountId: '17841400000000000',
  material: { settings: '{"authorization":"test-session"}' },
};

const photo = { path: '/tmp/photo.jpg', mime: 'image/jpeg' } as const;
const video = { path: '/tmp/clip.mp4', mime: 'video/mp4' } as const;

function recordingRun(
  handler?: (request: InstagramRequest) => InstagramResponse | Promise<InstagramResponse>,
): { run: InstagramRun; requests: InstagramRequest[] } {
  const requests: InstagramRequest[] = [];
  const run: InstagramRun = async (request) => {
    requests.push(request);
    return handler ? handler(request) : { ok: true };
  };
  return { run, requests };
}

function makeClient(
  handler?: (request: InstagramRequest) => InstagramResponse | Promise<InstagramResponse>,
): {
  client: ReturnType<typeof createInstagramClient>;
  requests: InstagramRequest[];
} {
  const { run, requests } = recordingRun(handler);
  return { client: createInstagramClient({ run }), requests };
}

async function expectSocialError(
  promise: Promise<unknown>,
  kind: SocialMediumError['kind'],
): Promise<SocialMediumError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SocialMediumError);
    const socialError = error as SocialMediumError;
    expect(socialError.kind).toBe(kind);
    expect(socialError.platform).toBe('instagram');
    return socialError;
  }
  throw new Error(`expected a SocialMediumError with kind ${kind}`);
}

describe('createInstagramClient', () => {
  test('declares the instagram platform and its capabilities', () => {
    const { client } = makeClient();
    expect(client.platform).toBe('instagram');
    expect(client.capabilities).toContain('login');
    expect(client.capabilities).toContain('verify');
    expect(client.capabilities).toContain('post');
    expect(client.capabilities).toContain('media');
  });

  test('login forwards credentials and normalizes the returned session', async () => {
    let seen: InstagramRequest | undefined;
    const client = createInstagramClient({
      run: async (request) => {
        seen = request;
        return {
          ok: true,
          session: {
            accountId: '42',
            material: { settings: '{"sessionid":"test"}' },
          },
        };
      },
    });

    const result = await client.login({
      username: 'ada',
      password: 'test-password',
    });

    expect(seen).toEqual({
      op: 'login',
      credentials: { username: 'ada', password: 'test-password' },
    });
    expect(result.platform).toBe('instagram');
    expect(result.accountId).toBe('42');
    expect(result.material).toEqual({ settings: '{"sessionid":"test"}' });
  });

  test('login accepts a session or cookies file without a password', async () => {
    const { client, requests } = makeClient(() => ({
      ok: true,
      session: { accountId: '42', material: {} },
    }));

    await client.login({ session: '/tmp/instagram-settings.json' });
    await client.login({ cookies: '/tmp/instagram-cookies.json' });

    expect(requests[0]).toEqual({
      op: 'login',
      credentials: { session: '/tmp/instagram-settings.json' },
    });
    expect(requests[1]).toEqual({
      op: 'login',
      credentials: { cookies: '/tmp/instagram-cookies.json' },
    });
  });

  test('login rejects missing credentials before calling the sidecar', async () => {
    const { client, requests } = makeClient();

    await expectSocialError(client.login({}), 'auth');
    await expectSocialError(client.login({ username: 'ada' }), 'auth');

    expect(requests).toHaveLength(0);
  });

  test('login maps sidecar auth failures without leaking the password', async () => {
    const { client } = makeClient(() => ({
      ok: false,
      error: { kind: 'auth', message: 'checkpoint required' },
    }));

    const error = await expectSocialError(
      client.login({ username: 'ada', password: 'test-password' }),
      'auth',
    );

    expect(error.message).toBe('checkpoint required');
    expect(error.message).not.toContain('test-password');
  });

  test('login surfaces a missing instagrapi install as unsupported', async () => {
    const { client } = makeClient(() => ({
      ok: false,
      error: { kind: 'unsupported', message: 'instagrapi is not installed' },
    }));

    const error = await expectSocialError(
      client.login({ session: '/tmp/instagram-settings.json' }),
      'unsupported',
    );
    expect(error.message).toContain('instagrapi');
  });

  test('login rejects a malformed session payload as transport', async () => {
    const { client } = makeClient(() => ({ ok: true }));

    await expectSocialError(
      client.login({ username: 'ada', password: 'test-password' }),
      'transport',
    );
  });

  test('verify round-trips the session material and returns the account', async () => {
    const { client, requests } = makeClient(() => ({
      ok: true,
      account: { accountId: '42', handle: 'ada' },
    }));

    const account = await client.verify(session);

    expect(account).toEqual({ accountId: '42', handle: 'ada' });
    expect(requests[0]).toEqual({
      op: 'verify',
      session: { accountId: session.accountId, material: session.material },
    });
  });

  test('verify maps a stale session to verification', async () => {
    const { client } = makeClient(() => ({
      ok: false,
      error: { kind: 'auth', message: 'login required' },
    }));

    const error = await expectSocialError(client.verify(session), 'verification');
    expect(error.message).toBe('login required');
  });

  test('verify rejects a session from another platform without a sidecar call', async () => {
    const { client, requests } = makeClient();
    const other: Session = { ...session, platform: 'x' };

    await expectSocialError(client.verify(other), 'rejected');
    expect(requests).toHaveLength(0);
  });

  test('verify rejects a malformed account payload as transport', async () => {
    const { client } = makeClient(() => ({ ok: true }));

    await expectSocialError(client.verify(session), 'transport');
  });

  test('post sends media and returns a typed receipt', async () => {
    const { client, requests } = makeClient(() => ({
      ok: true,
      receipt: {
        remoteId: '17900000000000000',
        url: 'https://www.instagram.com/p/TEST123/',
        publishedAt: '2026-01-02T03:04:05Z',
      },
    }));

    const receipt = await client.post(session, {
      text: 'hello world',
      media: [photo],
    });

    expect(requests[0]).toEqual({
      op: 'post',
      session: { accountId: session.accountId, material: session.material },
      input: { text: 'hello world', media: [photo] },
    });
    expect(receipt).toEqual({
      platform: 'instagram',
      accountId: session.accountId,
      remoteId: '17900000000000000',
      url: 'https://www.instagram.com/p/TEST123/',
      publishedAt: '2026-01-02T03:04:05Z',
    });
  });

  test('post forwards video mime types for clip upload', async () => {
    const { client, requests } = makeClient(() => ({
      ok: true,
      receipt: {
        remoteId: '17900000000000001',
        url: 'https://www.instagram.com/p/TEST456/',
        publishedAt: '2026-01-02T03:04:05Z',
      },
    }));

    await client.post(session, { text: 'clip', media: [video] });

    const request = requests[0];
    expect(request).toMatchObject({
      op: 'post',
      input: { media: [{ path: video.path, mime: video.mime }] },
    });
  });

  test('post requires media and does not call the sidecar', async () => {
    const { client, requests } = makeClient();

    await expectSocialError(client.post(session, { text: 'no media' }), 'unsupported');

    expect(requests).toHaveLength(0);
  });

  test('post rejects scheduled posts as unsupported', async () => {
    const { client, requests } = makeClient();

    await expectSocialError(
      client.post(session, {
        text: 'later',
        media: [photo],
        scheduleAt: '2026-01-02T03:04:05Z',
      }),
      'unsupported',
    );

    expect(requests).toHaveLength(0);
  });

  test('post rejects a media item without a path before calling the sidecar', async () => {
    const { client, requests } = makeClient();

    await expectSocialError(
      client.post(session, { media: [{ path: '', mime: 'image/jpeg' }] }),
      'rejected',
    );

    expect(requests).toHaveLength(0);
  });

  test('post maps rejected and rate-limit sidecar failures', async () => {
    const rejected = makeClient(() => ({
      ok: false,
      error: { kind: 'rejected', message: 'media rejected by Instagram' },
    }));
    await expectSocialError(
      rejected.client.post(session, { media: [photo] }),
      'rejected',
    );

    const throttled = makeClient(() => ({
      ok: false,
      error: { kind: 'rate-limit', message: 'please wait a few minutes' },
    }));
    const rateError = await expectSocialError(
      throttled.client.post(session, { media: [photo] }),
      'rate-limit',
    );
    expect(rateError.message).toBe('please wait a few minutes');
  });

  test('post surfaces unsupported media types', async () => {
    const { client } = makeClient(() => ({
      ok: false,
      error: { kind: 'unsupported', message: 'unsupported media type' },
    }));

    await expectSocialError(
      client.post(session, {
        media: [{ path: '/tmp/note.txt', mime: 'text/plain' }],
      }),
      'unsupported',
    );
  });

  test('post maps an unknown sidecar error kind to transport', async () => {
    const { client } = makeClient(() => ({
      ok: false,
      error: { kind: 'mystery', message: 'unexpected' },
    }));

    await expectSocialError(client.post(session, { media: [photo] }), 'transport');
  });

  test('post rejects a malformed receipt as transport', async () => {
    const { client } = makeClient(() => ({
      ok: true,
      receipt: { url: 'https://www.instagram.com/p/TEST123/' },
    }));

    await expectSocialError(client.post(session, { media: [photo] }), 'transport');
  });

  test('wraps a failed sidecar transport as a typed transport error', async () => {
    const client = createInstagramClient({
      run: async () => {
        throw new Error('sidecar process failed');
      },
    });

    const error = await expectSocialError(client.verify(session), 'transport');
    expect(error.message).toBe('Instagram sidecar request failed');
    expect(error.cause).toBeInstanceOf(Error);
  });

  test('injected options do not change protocol behavior', () => {
    const options: InstagramClientOptions = { run: recordingRun().run };
    const client = createInstagramClient(options);
    expect(client.platform).toBe('instagram');
  });
});
