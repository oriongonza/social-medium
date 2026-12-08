import { describe, expect, test } from 'bun:test';
import {
  createDailymotionClient,
  type DailymotionApi,
  type DailymotionClientFactory,
  type DailymotionCredentials,
  type DailymotionUploadOptions,
  type DailymotionVideo,
} from '../src/clients/dailymotion/index.ts';
import { SocialMediumError, type Session } from '../src/types.ts';

const SESSION: Session = {
  platform: 'dailymotion',
  accountId: 'x_1',
  material: {
    clientId: 'client-id',
    clientSecret: 'client-secret',
    accessToken: 'access-token',
  },
};

const VIDEO = { path: '/tmp/clip.mp4', mime: 'video/mp4' } as const;

interface FakeOptions {
  readonly meResponse?: unknown;
  readonly meError?: unknown;
  readonly uploadResponse?: DailymotionVideo | null;
  readonly uploadError?: unknown;
  readonly setCredentialsError?: unknown;
  readonly factoryError?: unknown;
}

interface GetCall {
  readonly endpoint: string;
  readonly data: Readonly<Record<string, string>>;
}

interface FakeState {
  readonly factoryCalls: DailymotionCredentials[];
  readonly gets: GetCall[];
  readonly uploads: DailymotionUploadOptions[];
  grantType?: string;
  credentials?: { readonly access_token?: string; readonly refresh_token?: string };
  meResponse: unknown;
  meError?: unknown;
  uploadResponse: DailymotionVideo | null;
  uploadError?: unknown;
}

function createFake(options: FakeOptions = {}): {
  clientFactory: DailymotionClientFactory;
  state: FakeState;
} {
  const state: FakeState = {
    factoryCalls: [],
    gets: [],
    uploads: [],
    meResponse: options.meResponse ?? { id: 'x_1', screenname: 'Ada', username: 'ada' },
    uploadResponse:
      options.uploadResponse === undefined
        ? { id: 'k_1', created_time: 1_700_000_000 }
        : options.uploadResponse,
  };
  if (options.meError !== undefined) state.meError = options.meError;
  if (options.uploadError !== undefined) state.uploadError = options.uploadError;

  const api: DailymotionApi = {
    setCredentials(grantType, credentials) {
      if (options.setCredentialsError !== undefined) throw options.setCredentialsError;
      state.grantType = grantType;
      state.credentials = credentials;
      return api;
    },
    get(endpoint, data, callback) {
      state.gets.push({ endpoint, data });
      const error = state.meError;
      if (error !== undefined) callback(error, null, {});
      else callback(null, null, state.meResponse);
    },
    upload(uploadOptions) {
      state.uploads.push(uploadOptions);
      const error = state.uploadError;
      if (error !== undefined) uploadOptions.done?.(error, null);
      else uploadOptions.done?.(null, state.uploadResponse);
    },
  };

  const clientFactory: DailymotionClientFactory = (credentials) => {
    if (options.factoryError !== undefined) throw options.factoryError;
    state.factoryCalls.push(credentials);
    return api;
  };

  return { clientFactory, state };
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
    expect(typed.platform).toBe('dailymotion');
    return typed;
  }
}

describe('dailymotion client', () => {
  test('login authenticates the SDK and resolves /me', async () => {
    const { clientFactory, state } = createFake({
      meResponse: { id: 'x_1', screenname: 'Ada', username: 'ada' },
    });
    const client = createDailymotionClient({ clientFactory });

    const session = await client.login({
      clientId: 'client-id',
      clientSecret: 'client-secret',
      accessToken: 'access-token',
    });
    expect(session).toEqual({
      platform: 'dailymotion',
      accountId: 'x_1',
      material: {
        clientId: 'client-id',
        clientSecret: 'client-secret',
        accessToken: 'access-token',
      },
      meta: { handle: 'ada', displayName: 'Ada' },
    });
    expect(state.factoryCalls).toEqual([
      { clientId: 'client-id', clientSecret: 'client-secret', accessToken: 'access-token' },
    ]);
    expect(state.grantType).toBe('authorization_code');
    expect(state.credentials).toEqual({ access_token: 'access-token' });
    expect(state.gets).toEqual([
      { endpoint: '/me', data: { fields: 'id,username,screenname' } },
    ]);
  });

  test('verify resolves the account from the session', async () => {
    const { clientFactory, state } = createFake({
      meResponse: { id: 'x_1', username: 'ada' },
    });
    const client = createDailymotionClient({ clientFactory });

    await expect(client.verify(SESSION)).resolves.toEqual({
      accountId: 'x_1',
      handle: 'ada',
    });
    expect(state.factoryCalls).toEqual([
      { clientId: 'client-id', clientSecret: 'client-secret', accessToken: 'access-token' },
    ]);
    expect(state.gets).toHaveLength(1);
  });

  test('post uploads exactly one video with derived metadata', async () => {
    const { clientFactory, state } = createFake({
      uploadResponse: { id: 'k_1', created_time: 1_700_000_000 },
    });
    const client = createDailymotionClient({ clientFactory });

    const receipt = await client.post(SESSION, {
      text: 'My clip\nsecond line',
      media: [VIDEO],
    });

    expect(state.uploads).toHaveLength(1);
    const upload = state.uploads[0];
    expect(upload?.filepath).toBe('/tmp/clip.mp4');
    expect(upload?.meta).toEqual({
      title: 'My clip',
      description: 'My clip\nsecond line',
    });
    expect(state.gets).toHaveLength(0);
    expect(receipt).toMatchObject({
      platform: 'dailymotion',
      accountId: 'x_1',
      remoteId: 'k_1',
      url: 'https://www.dailymotion.com/video/k_1',
    });
    expect(receipt.publishedAt).toBe('2023-11-14T22:13:20.000Z');
  });

  test('post falls back to the file name when text is absent', async () => {
    const { clientFactory, state } = createFake();
    const client = createDailymotionClient({ clientFactory });

    await client.post(SESSION, {
      media: [{ path: '/tmp/holiday clip.mp4', mime: 'video/mp4' }],
    });

    expect(state.uploads[0]?.meta).toEqual({ title: 'holiday clip' });
  });

  test('post requires exactly one local video before creating a client', async () => {
    const { clientFactory, state } = createFake();
    const client = createDailymotionClient({ clientFactory });

    await expectKind(client.post(SESSION, {}), 'unsupported');
    await expectKind(
      client.post(SESSION, {
        media: [VIDEO, { path: '/tmp/other.mp4', mime: 'video/mp4' }],
      }),
      'unsupported',
    );
    await expectKind(
      client.post(SESSION, { media: [{ path: '/tmp/photo.png', mime: 'image/png' }] }),
      'unsupported',
    );
    await expectKind(
      client.post(SESSION, { media: [{ path: '   ', mime: 'video/mp4' }] }),
      'rejected',
    );
    await expectKind(
      client.post(SESSION, {
        media: [VIDEO],
        scheduleAt: '2027-01-01T00:00:00.000Z',
      }),
      'unsupported',
    );
    expect(state.factoryCalls).toHaveLength(0);
    expect(state.uploads).toHaveLength(0);
  });

  test('maps /me failures to typed errors', async () => {
    const cases: readonly (readonly [unknown, SocialMediumError['kind']])[] = [
      [{ code: 401, message: 'Unauthorized' }, 'auth'],
      [{ code: 403, message: 'Forbidden' }, 'auth'],
      [{ code: 429, message: 'Slow down' }, 'rate-limit'],
      [{ code: 400, message: 'Bad request' }, 'rejected'],
      [{ code: 500, message: 'Boom' }, 'transport'],
      [{ error: 'invalid_token', error_description: 'expired' }, 'auth'],
      [new TypeError('offline'), 'transport'],
    ];

    for (const [meError, kind] of cases) {
      const { clientFactory } = createFake({ meError });
      const client = createDailymotionClient({ clientFactory });
      await expectKind(client.verify(SESSION), kind);
    }
  });

  test('maps upload failures to typed errors', async () => {
    const cases: readonly (readonly [unknown, SocialMediumError['kind']])[] = [
      [{ code: 401, message: 'Unauthorized' }, 'auth'],
      [{ code: 429, message: 'Slow down' }, 'rate-limit'],
      [{ code: 422, message: 'Invalid video' }, 'rejected'],
      [{ code: 503, message: 'Unavailable' }, 'transport'],
      [new TypeError('offline'), 'transport'],
    ];

    for (const [uploadError, kind] of cases) {
      const { clientFactory } = createFake({ uploadError });
      const client = createDailymotionClient({ clientFactory });
      await expectKind(client.post(SESSION, { text: 'clip', media: [VIDEO] }), kind);
    }
  });

  test('rejects malformed accounts and upload results', async () => {
    const noIdentity = createFake({ meResponse: {} });
    await expectKind(
      createDailymotionClient({ clientFactory: noIdentity.clientFactory }).verify(SESSION),
      'verification',
    );

    const noVideo = createFake({ uploadResponse: null });
    await expectKind(
      createDailymotionClient({ clientFactory: noVideo.clientFactory }).post(SESSION, {
        media: [VIDEO],
      }),
      'verification',
    );

    const noId = createFake({ uploadResponse: { created_time: 1_700_000_000 } });
    await expectKind(
      createDailymotionClient({ clientFactory: noId.clientFactory }).post(SESSION, {
        media: [VIDEO],
      }),
      'verification',
    );
  });

  test('rejects missing credentials and wrong-platform sessions before creating a client', async () => {
    const { clientFactory, state } = createFake();
    const client = createDailymotionClient({ clientFactory });

    await expectKind(client.login({ clientId: 'c', clientSecret: 's' }), 'auth');
    await expectKind(client.login({ clientId: 'c', accessToken: 'a' }), 'auth');
    await expectKind(client.login({ clientSecret: 's', accessToken: 'a' }), 'auth');
    await expectKind(
      client.verify({ platform: 'tiktok', accountId: 'x_1', material: { accessToken: 'a' } }),
      'unsupported',
    );
    await expectKind(
      client.verify({
        platform: 'dailymotion',
        accountId: 'x_1',
        material: { clientId: 'client-id', clientSecret: 'client-secret' },
      }),
      'auth',
    );
    await expectKind(
      client.post(
        { platform: 'dailymotion', accountId: 'x_1', material: { accessToken: 'a' } },
        { media: [VIDEO] },
      ),
      'auth',
    );
    expect(state.factoryCalls).toHaveLength(0);
  });

  test('maps client construction and credential failures', async () => {
    const setCredentials = createFake({ setCredentialsError: new Error('nope') });
    await expectKind(
      createDailymotionClient({ clientFactory: setCredentials.clientFactory }).verify(SESSION),
      'auth',
    );

    const factory = createFake({ factoryError: new Error('cannot build') });
    await expectKind(
      createDailymotionClient({ clientFactory: factory.clientFactory }).verify(SESSION),
      'transport',
    );
  });

  test('never includes credentials or tokens in error messages', async () => {
    const { clientFactory } = createFake({
      meError: { code: 401, message: 'bad token' },
    });
    const client = createDailymotionClient({ clientFactory });

    const error = await expectKind(client.verify(SESSION), 'auth');
    expect(error.message).not.toContain('access-token');
    expect(error.message).not.toContain('client-secret');
    expect(error.message).not.toContain('client-id');
  });

  test('exposes platform and capabilities without loading the SDK', () => {
    const client = createDailymotionClient({
      clientFactory: () => {
        throw new Error('factory should not be called');
      },
    });
    expect(client.platform).toBe('dailymotion');
    expect(client.capabilities).toEqual([
      'login',
      'verify',
      'post',
      'upload',
      'media',
    ]);
  });
});
