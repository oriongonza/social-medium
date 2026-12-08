import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createYouTubeClient } from '../src/clients/youtube/index.ts';
import type {
  YouTubeApi,
  YouTubeChannel,
  YouTubeCredentials,
  YouTubeOAuthClient,
  YouTubeVideo,
} from '../src/clients/youtube/index.ts';
import { SocialMediumError } from '../src/types.ts';
import type { Credentials, Session } from '../src/types.ts';

const CHANNEL_ID = 'UC-test-channel';
const VIDEO_ID = 'vid-test-123';
const EXPIRY_MS = Date.UTC(2030, 0, 2, 3, 4, 5);

const CREDENTIALS: YouTubeCredentials = {
  clientId: 'test-client-id',
  clientSecret: 'test-client-secret',
  refreshToken: 'test-refresh-token',
};

const SESSION: Session = {
  platform: 'youtube',
  accountId: CHANNEL_ID,
  material: {
    clientId: CREDENTIALS.clientId,
    clientSecret: CREDENTIALS.clientSecret,
    refreshToken: CREDENTIALS.refreshToken,
  },
  meta: { handle: '@testchannel', displayName: 'Test Channel' },
};

class FakeOAuth implements YouTubeOAuthClient {
  readonly setCredentialsCalls: Array<{
    readonly refresh_token?: string | null;
    readonly access_token?: string | null;
    readonly expiry_date?: number | null;
  }> = [];
  credentials: { access_token?: string | null; expiry_date?: number | null } = {
    access_token: 'fake-access-token',
    expiry_date: EXPIRY_MS,
  };

  setCredentials(credentials: {
    readonly refresh_token?: string | null;
    readonly access_token?: string | null;
    readonly expiry_date?: number | null;
  }): void {
    this.setCredentialsCalls.push(credentials);
    this.credentials = { ...this.credentials, ...credentials };
  }
}

type ChannelListParams = Parameters<YouTubeApi['channels']['list']>[0];
type VideoInsertParams = Parameters<YouTubeApi['videos']['insert']>[0];

class FakeYouTube implements YouTubeApi {
  readonly listCalls: ChannelListParams[] = [];
  readonly insertCalls: VideoInsertParams[] = [];

  channelItems: readonly YouTubeChannel[] | null = [
    {
      id: CHANNEL_ID,
      snippet: { title: 'Test Channel', customUrl: '@testchannel', description: 'A channel' },
    },
  ];
  listError: unknown;
  insertError: unknown;
  video: YouTubeVideo = {
    id: VIDEO_ID,
    snippet: {
      title: 'Uploaded title',
      description: 'Uploaded description',
      publishedAt: '2030-01-02T03:04:05.000Z',
    },
  };

  readonly channels: YouTubeApi['channels'] = {
    list: async (params: ChannelListParams) => {
      this.listCalls.push(params);
      if (this.listError !== undefined) throw this.listError;
      return { data: { items: this.channelItems } };
    },
  };

  readonly videos: YouTubeApi['videos'] = {
    insert: async (params: VideoInsertParams) => {
      this.insertCalls.push(params);
      if (this.insertError !== undefined) throw this.insertError;
      return { data: this.video };
    },
  };
}

interface Harness {
  readonly client: ReturnType<typeof createYouTubeClient>;
  readonly agent: FakeYouTube;
  readonly oauth: FakeOAuth;
  readonly oauthInputs: YouTubeCredentials[];
  readonly authInputs: YouTubeOAuthClient[];
}

function harness(): Harness {
  const agent = new FakeYouTube();
  const oauth = new FakeOAuth();
  const oauthInputs: YouTubeCredentials[] = [];
  const authInputs: YouTubeOAuthClient[] = [];
  const client = createYouTubeClient({
    oauthFactory: (credentials) => {
      oauthInputs.push(credentials);
      return oauth;
    },
    youtubeFactory: (auth) => {
      authInputs.push(auth);
      return agent;
    },
  });
  return { client, agent, oauth, oauthInputs, authInputs };
}

const tempDirs: string[] = [];

async function writeFixture(name = 'fixture.mp4'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'social-medium-youtube-'));
  tempDirs.push(dir);
  const path = join(dir, name);
  await writeFile(path, 'not-a-real-video');
  return path;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('youtube client', () => {
  test('exposes the youtube platform and typed capabilities', () => {
    const { client } = harness();
    expect(client.platform).toBe('youtube');
    expect(client.capabilities).toEqual(['login', 'verify', 'post', 'upload', 'media']);
  });

  test('login resolves the channel and returns a refresh-token session', async () => {
    const { client, agent, oauth, oauthInputs, authInputs } = harness();
    const session = await client.login({
      clientId: CREDENTIALS.clientId,
      clientSecret: CREDENTIALS.clientSecret,
      refreshToken: CREDENTIALS.refreshToken,
    });

    expect(oauthInputs).toEqual([CREDENTIALS]);
    expect(authInputs).toEqual([oauth]);
    expect(oauth.setCredentialsCalls).toEqual([{ refresh_token: CREDENTIALS.refreshToken }]);
    expect(agent.listCalls).toEqual([{ mine: true, part: ['id', 'snippet'] }]);
    expect(session.platform).toBe('youtube');
    expect(session.accountId).toBe(CHANNEL_ID);
    expect(session.meta).toEqual({ handle: '@testchannel', displayName: 'Test Channel' });
    expect(session.material).toEqual({
      clientId: CREDENTIALS.clientId,
      clientSecret: CREDENTIALS.clientSecret,
      refreshToken: CREDENTIALS.refreshToken,
    });
    expect(session.expiresAt).toBe(new Date(EXPIRY_MS).toISOString());
  });

  test('login rejects missing credentials without building clients', async () => {
    const { client, oauthInputs } = harness();
    await expect(client.login({ clientId: CREDENTIALS.clientId })).rejects.toMatchObject({
      name: 'SocialMediumError',
      kind: 'auth',
      platform: 'youtube',
    });
    expect(oauthInputs).toHaveLength(0);
  });

  test('login fails with verification when the account has no channel', async () => {
    const { client, agent } = harness();
    agent.channelItems = [];
    await expect(
      client.login({
        clientId: CREDENTIALS.clientId,
        clientSecret: CREDENTIALS.clientSecret,
        refreshToken: CREDENTIALS.refreshToken,
      }),
    ).rejects.toMatchObject({ kind: 'verification' });
  });

  test('login maps OAuth failures to auth errors', async () => {
    const { client, agent } = harness();
    agent.listError = { response: { status: 401 }, message: 'invalid_grant' };
    await expect(
      client.login({
        clientId: CREDENTIALS.clientId,
        clientSecret: CREDENTIALS.clientSecret,
        refreshToken: CREDENTIALS.refreshToken,
      }),
    ).rejects.toMatchObject({ kind: 'auth' });
  });

  test('verify lists the authenticated channel and returns an account', async () => {
    const { client, agent, oauthInputs } = harness();
    const account = await client.verify(SESSION);

    expect(oauthInputs).toEqual([CREDENTIALS]);
    expect(agent.listCalls).toEqual([{ mine: true, part: ['id', 'snippet'] }]);
    expect(account).toEqual({
      accountId: CHANNEL_ID,
      handle: '@testchannel',
      displayName: 'Test Channel',
    });
  });

  test('verify requires session material and the youtube platform', async () => {
    const { client } = harness();
    await expect(
      client.verify({ ...SESSION, material: { refreshToken: 'only-a-token' } }),
    ).rejects.toMatchObject({ kind: 'auth' });
    await expect(client.verify({ ...SESSION, platform: 'x' })).rejects.toMatchObject({
      kind: 'unsupported',
    });
  });

  test('verify maps quota failures to rate-limit', async () => {
    const { client, agent } = harness();
    agent.listError = {
      response: { status: 403 },
      errors: [{ reason: 'quotaExceeded', message: 'quota' }],
    };
    await expect(client.verify(SESSION)).rejects.toMatchObject({ kind: 'rate-limit' });
  });

  test('post uploads exactly one media file with mapped metadata', async () => {
    const { client, agent } = harness();
    const path = await writeFixture();
    const receipt = await client.post(SESSION, {
      text: 'My video title\nA longer description.',
      media: [{ path, mime: 'video/mp4', alt: 'ignored' }],
    });

    expect(agent.insertCalls).toHaveLength(1);
    const [params] = agent.insertCalls;
    expect(params).toBeDefined();
    if (params === undefined) throw new Error('expected an insert call');
    expect(params.part).toEqual(['snippet', 'status']);
    expect(params.requestBody.snippet.title).toBe('My video title');
    expect(params.requestBody.snippet.description).toBe('My video title\nA longer description.');
    expect(params.media.mimeType).toBe('video/mp4');
    expect(params.media.body).toBeInstanceOf(Readable);

    expect(receipt.platform).toBe('youtube');
    expect(receipt.accountId).toBe(CHANNEL_ID);
    expect(receipt.remoteId).toBe(VIDEO_ID);
    expect(receipt.url).toBe(`https://www.youtube.com/watch?v=${VIDEO_ID}`);
    expect(receipt.publishedAt).toBe('2030-01-02T03:04:05.000Z');
    expect(receipt.raw).toEqual(agent.video);
  });

  test('post falls back to the media filename for the title when text is omitted', async () => {
    const { client, agent } = harness();
    const path = await writeFixture('my-clip.mp4');
    await client.post(SESSION, { media: [{ path, mime: 'video/mp4' }] });

    const [params] = agent.insertCalls;
    expect(params?.requestBody.snippet.title).toBe('my-clip');
    expect(params?.requestBody.snippet.description).toBe('');
  });

  test('post requires exactly one media file', async () => {
    const { client } = harness();
    await expect(client.post(SESSION, { text: 'no media' })).rejects.toMatchObject({
      kind: 'rejected',
      platform: 'youtube',
    });
    const path = await writeFixture();
    await expect(
      client.post(SESSION, {
        text: 'two media',
        media: [
          { path, mime: 'video/mp4' },
          { path, mime: 'video/mp4' },
        ],
      }),
    ).rejects.toMatchObject({ kind: 'rejected' });
  });

  test('post rejects a missing file and scheduling', async () => {
    const { client } = harness();
    await expect(
      client.post(SESSION, {
        text: 'missing',
        media: [{ path: '/tmp/social-medium-does-not-exist.mp4', mime: 'video/mp4' }],
      }),
    ).rejects.toMatchObject({ kind: 'rejected' });
    await expect(
      client.post(SESSION, {
        text: 'scheduled',
        media: [{ path: '/tmp/whatever.mp4', mime: 'video/mp4' }],
        scheduleAt: '2030-01-01T00:00:00.000Z',
      }),
    ).rejects.toMatchObject({ kind: 'unsupported' });
  });

  test('post maps upload failures to typed errors', async () => {
    const { client, agent } = harness();
    const path = await writeFixture();

    agent.insertError = { response: { status: 401 }, message: 'invalid credentials' };
    await expect(
      client.post(SESSION, { text: 'unauthorized', media: [{ path, mime: 'video/mp4' }] }),
    ).rejects.toMatchObject({ kind: 'auth' });

    agent.insertError = {
      response: { status: 403 },
      errors: [{ reason: 'quotaExceeded', message: 'quota' }],
    };
    await expect(
      client.post(SESSION, { text: 'quota', media: [{ path, mime: 'video/mp4' }] }),
    ).rejects.toMatchObject({ kind: 'rate-limit' });

    agent.insertError = new TypeError('fetch failed');
    await expect(
      client.post(SESSION, { text: 'offline', media: [{ path, mime: 'video/mp4' }] }),
    ).rejects.toMatchObject({ kind: 'transport' });
  });
});
