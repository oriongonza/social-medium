import { describe, expect, test } from 'bun:test';
import {
  createTikTokClient,
  type TikTokRun,
  type TikTokSidecarRequest,
} from '../src/clients/tiktok/index.ts';
import { SocialMediumError, type Session } from '../src/types.ts';

const SESSION: Session = {
  platform: 'tiktok',
  accountId: 'tt_42',
  material: { sessionid: 'session-42' },
};

function collector(responses: readonly unknown[]): {
  run: TikTokRun;
  requests: TikTokSidecarRequest[];
} {
  const requests: TikTokSidecarRequest[] = [];
  const run: TikTokRun = async (request) => {
    requests.push(request);
    const response = responses[requests.length - 1];
    if (response === undefined) {
      throw new Error(`unexpected sidecar request: ${request.action}`);
    }
    return response;
  };
  return { run, requests };
}

describe('tiktok client', () => {
  test('login, verify and post exchange sidecar JSON', async () => {
    const { run, requests } = collector([
      {
        ok: true,
        session: {
          accountId: 'tt_42',
          material: { sessionid: 'session-42' },
        },
      },
      { ok: true, account: { accountId: '4242', handle: 'ada' } },
      {
        ok: true,
        receipt: {
          remoteId: '7300000000000000000',
          url: 'https://www.tiktok.com/@ada/video/7300000000000000000',
          publishedAt: '2026-12-08T20:00:00.000Z',
        },
      },
    ]);
    const client = createTikTokClient({ run });

    const loggedIn = await client.login({ sessionid: 'session-42' });
    expect(loggedIn).toEqual({
      platform: 'tiktok',
      accountId: 'tt_42',
      material: { sessionid: 'session-42' },
    });

    const account = await client.verify(loggedIn);
    expect(account).toEqual({ accountId: '4242', handle: 'ada' });

    const receipt = await client.post(loggedIn, {
      text: 'my first video',
      media: [{ path: '/tmp/clip.mp4', mime: 'video/mp4' }],
    });
    expect(receipt).toMatchObject({
      platform: 'tiktok',
      accountId: 'tt_42',
      remoteId: '7300000000000000000',
      url: 'https://www.tiktok.com/@ada/video/7300000000000000000',
      publishedAt: '2026-12-08T20:00:00.000Z',
    });

    expect(requests).toEqual([
      { action: 'login', credentials: { sessionid: 'session-42' } },
      {
        action: 'verify',
        session: { accountId: 'tt_42', material: { sessionid: 'session-42' } },
      },
      {
        action: 'post',
        session: { accountId: 'tt_42', material: { sessionid: 'session-42' } },
        post: {
          text: 'my first video',
          media: [{ path: '/tmp/clip.mp4', mime: 'video/mp4' }],
        },
      },
    ]);
  });

  test('passes cookie credentials through without inspecting them', async () => {
    const { run, requests } = collector([
      {
        ok: true,
        session: {
          accountId: 'tt_42',
          material: { cookiesPath: '/tmp/cookies.txt' },
        },
      },
    ]);
    const client = createTikTokClient({ run });

    const session = await client.login({ cookies: '/tmp/cookies.txt' });
    expect(session.material).toEqual({ cookiesPath: '/tmp/cookies.txt' });
    expect(requests[0]).toEqual({
      action: 'login',
      credentials: { cookies: '/tmp/cookies.txt' },
    });
  });

  test('maps a typed sidecar error to SocialMediumError', async () => {
    const client = createTikTokClient({
      run: async () => ({
        ok: false,
        error: { kind: 'auth', message: 'TikTok rejected the sessionid' },
      }),
    });

    try {
      await client.verify(SESSION);
      throw new Error('expected verify to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediumError);
      const typed = error as SocialMediumError;
      expect(typed.kind).toBe('auth');
      expect(typed.platform).toBe('tiktok');
      expect(typed.message).toBe('TikTok rejected the sessionid');
    }
  });

  test('rejects malformed sidecar replies as transport errors', async () => {
    const client = createTikTokClient({
      run: async () => ({
        ok: true,
        receipt: { remoteId: '1' },
      }),
    });

    try {
      await client.post(SESSION, {
        text: 'video',
        media: [{ path: '/tmp/clip.mp4', mime: 'video/mp4' }],
      });
      throw new Error('expected post to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediumError);
      expect((error as SocialMediumError).kind).toBe('transport');
      expect((error as SocialMediumError).platform).toBe('tiktok');
    }
  });

  test('requires a description before calling run', async () => {
    let called = false;
    const client = createTikTokClient({
      run: async () => {
        called = true;
        return { ok: true, receipt: { remoteId: '1', publishedAt: 'now' } };
      },
    });

    try {
      await client.post(SESSION, {
        text: '   ',
        media: [{ path: '/tmp/clip.mp4', mime: 'video/mp4' }],
      });
      throw new Error('expected post to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediumError);
      expect((error as SocialMediumError).kind).toBe('rejected');
    }
    expect(called).toBe(false);
  });

  test('requires exactly one video before calling run', async () => {
    let called = false;
    const client = createTikTokClient({
      run: async () => {
        called = true;
        return { ok: true, receipt: { remoteId: '1', publishedAt: 'now' } };
      },
    });

    for (const media of [
      [],
      [
        { path: '/tmp/a.mp4', mime: 'video/mp4' },
        { path: '/tmp/b.mp4', mime: 'video/mp4' },
      ],
    ]) {
      try {
        await client.post(SESSION, { text: 'video', media });
        throw new Error('expected post to fail');
      } catch (error) {
        expect(error).toBeInstanceOf(SocialMediumError);
        expect((error as SocialMediumError).kind).toBe('unsupported');
      }
    }
    expect(called).toBe(false);
  });

  test('rejects non-video media before calling run', async () => {
    let called = false;
    const client = createTikTokClient({
      run: async () => {
        called = true;
        return { ok: true, receipt: { remoteId: '1', publishedAt: 'now' } };
      },
    });

    try {
      await client.post(SESSION, {
        text: 'video',
        media: [{ path: '/tmp/picture.png', mime: 'image/png' }],
      });
      throw new Error('expected post to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediumError);
      expect((error as SocialMediumError).kind).toBe('unsupported');
    }
    expect(called).toBe(false);
  });

  test('refuses a session created for another platform before calling run', async () => {
    let called = false;
    const client = createTikTokClient({
      run: async () => {
        called = true;
        return { ok: true, account: { accountId: '1', handle: 'ada' } };
      },
    });

    try {
      await client.verify({
        platform: 'threads',
        accountId: '42',
        material: { token: 't' },
      });
      throw new Error('expected verify to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediumError);
      expect((error as SocialMediumError).kind).toBe('verification');
    }
    expect(called).toBe(false);
  });

  test('exposes platform and capabilities without spawning', () => {
    const client = createTikTokClient({
      run: async () => {
        throw new Error('run should not be called');
      },
    });
    expect(client.platform).toBe('tiktok');
    expect(client.capabilities).toEqual([
      'login',
      'verify',
      'post',
      'upload',
      'media',
    ]);
  });
});
