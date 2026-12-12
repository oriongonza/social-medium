import { describe, expect, test } from 'bun:test';
import {
  createThreadsClient,
  type ThreadsRun,
  type ThreadsSidecarRequest,
} from '../src/clients/threads/index.ts';
import { SocialMediumError, type Session } from '../src/types.ts';

const SESSION: Session = {
  platform: 'threads',
  accountId: '42',
  material: { token: 'token-42', userId: '42', username: 'ada' },
};

test('Threads access-token sessions verify and publish text without Python', async () => {
  const calls: Request[] = [];
  const replies = [
    { id: '42', username: 'ada' },
    { id: '42', username: 'ada' },
    { id: 'container-1' },
    { id: 'post-1' },
  ];
  const client = createThreadsClient({
    command: 'python-should-not-run',
    fetch: Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      calls.push(new Request(input, init));
      return Response.json(replies[calls.length - 1]);
    }, { preconnect: fetch.preconnect }),
  });
  const session = await client.login({ accessToken: 'test-token' });
  expect(await client.verify(session)).toEqual({ accountId: '42', handle: 'ada' });
  expect((await client.post(session, { text: 'hello world' })).remoteId).toBe('post-1');
  expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
    '/v1.0/me', '/v1.0/me', '/v1.0/42/threads', '/v1.0/42/threads_publish',
  ]);
  expect(calls.map((call) => call.headers.get('authorization'))).toEqual(
    Array(4).fill('Bearer test-token'),
  );
  expect(await calls[2]?.text()).toBe('media_type=TEXT&text=hello+world');
  expect(await calls[3]?.text()).toBe('creation_id=container-1');
});

function collector(responses: readonly unknown[]): {
  run: ThreadsRun;
  requests: ThreadsSidecarRequest[];
} {
  const requests: ThreadsSidecarRequest[] = [];
  const run: ThreadsRun = async (request) => {
    requests.push(request);
    const response = responses[requests.length - 1];
    if (response === undefined) {
      throw new Error(`unexpected sidecar request: ${request.action}`);
    }
    return response;
  };
  return { run, requests };
}

describe('threads client', () => {
  test('login, verify and post exchange sidecar JSON', async () => {
    const { run, requests } = collector([
      {
        ok: true,
        session: {
          accountId: '42',
          material: { token: 'token-42', userId: '42', username: 'ada' },
        },
      },
      { ok: true, account: { accountId: '42', handle: 'ada', displayName: 'Ada' } },
      {
        ok: true,
        receipt: {
          remoteId: '99',
          url: 'https://www.threads.net/t/abc',
          publishedAt: '2026-12-08T20:00:00.000Z',
        },
      },
    ]);
    const client = createThreadsClient({ run });

    const loggedIn = await client.login({ username: 'ada', password: 'secret' });
    expect(loggedIn).toEqual({
      platform: 'threads',
      accountId: '42',
      material: { token: 'token-42', userId: '42', username: 'ada' },
    });

    const account = await client.verify(loggedIn);
    expect(account).toEqual({ accountId: '42', handle: 'ada', displayName: 'Ada' });

    const receipt = await client.post(loggedIn, {
      text: 'hello world',
      media: [{ path: '/tmp/picture.png', mime: 'image/png', alt: 'a picture' }],
    });
    expect(receipt).toMatchObject({
      platform: 'threads',
      accountId: '42',
      remoteId: '99',
      url: 'https://www.threads.net/t/abc',
      publishedAt: '2026-12-08T20:00:00.000Z',
    });

    expect(requests).toEqual([
      { action: 'login', credentials: { username: 'ada', password: 'secret' } },
      {
        action: 'verify',
        session: {
          accountId: '42',
          material: { token: 'token-42', userId: '42', username: 'ada' },
        },
      },
      {
        action: 'post',
        session: {
          accountId: '42',
          material: { token: 'token-42', userId: '42', username: 'ada' },
        },
        post: {
          text: 'hello world',
          media: [{ path: '/tmp/picture.png', mime: 'image/png', alt: 'a picture' }],
        },
      },
    ]);
  });

  test('passes cookie credentials through without inspecting them', async () => {
    const { run, requests } = collector([
      {
        ok: true,
        session: {
          accountId: '123',
          material: { token: 'IGT-token', userId: '123' },
        },
      },
    ]);
    const client = createThreadsClient({ run });

    const session = await client.login({
      sessionid: '123%3Aabcdef',
      ds_user_id: '123',
    });
    expect(session).toEqual({
      platform: 'threads',
      accountId: '123',
      material: { token: 'IGT-token', userId: '123' },
    });
    expect(requests[0]).toEqual({
      action: 'login',
      credentials: { sessionid: '123%3Aabcdef', ds_user_id: '123' },
    });
  });

  test('maps a typed sidecar error to SocialMediumError', async () => {
    const client = createThreadsClient({
      run: async () => ({
        ok: false,
        error: { kind: 'rate-limit', message: 'slow down' },
      }),
    });

    try {
      await client.login({ username: 'ada', password: 'secret' });
      throw new Error('expected login to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediumError);
      const typed = error as SocialMediumError;
      expect(typed.kind).toBe('rate-limit');
      expect(typed.platform).toBe('threads');
      expect(typed.message).toBe('slow down');
    }
  });

  test('falls back to the operation kind for unknown error kinds', async () => {
    const client = createThreadsClient({
      run: async () => ({
        ok: false,
        error: { kind: 'mystery', message: 'unexpected reply' },
      }),
    });

    try {
      await client.login({ username: 'ada', password: 'secret' });
      throw new Error('expected login to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediumError);
      expect((error as SocialMediumError).kind).toBe('auth');
    }
  });

  test('rejects malformed sidecar replies as transport errors', async () => {
    const client = createThreadsClient({
      run: async () => ({ ok: true, session: { accountId: '42' } }),
    });

    try {
      await client.login({ username: 'ada', password: 'secret' });
      throw new Error('expected login to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediumError);
      expect((error as SocialMediumError).kind).toBe('transport');
      expect((error as SocialMediumError).platform).toBe('threads');
    }
  });

  test('refuses a session created for another platform before calling run', async () => {
    let called = false;
    const client = createThreadsClient({
      run: async () => {
        called = true;
        return { ok: true, account: { accountId: '42', handle: 'ada' } };
      },
    });

    try {
      await client.verify({ platform: 'x', accountId: '42', material: { token: 't' } });
      throw new Error('expected verify to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediumError);
      expect((error as SocialMediumError).kind).toBe('verification');
    }
    expect(called).toBe(false);
  });

  test('refuses an empty post before calling run', async () => {
    let called = false;
    const client = createThreadsClient({
      run: async () => {
        called = true;
        return { ok: true, receipt: { remoteId: '1', publishedAt: 'now' } };
      },
    });

    try {
      await client.post(SESSION, {});
      throw new Error('expected post to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediumError);
      expect((error as SocialMediumError).kind).toBe('rejected');
    }
    expect(called).toBe(false);
  });

  test('exposes platform and capabilities without spawning', () => {
    const client = createThreadsClient({
      run: async () => {
        throw new Error('run should not be called');
      },
    });
    expect(client.platform).toBe('threads');
    expect(client.capabilities).toEqual(['login', 'verify', 'post', 'media']);
  });
});
