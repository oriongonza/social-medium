/**
 * Dailymotion adapter for the social-medium {@link SocialClient} interface.
 *
 * The adapter wraps the installed `dailymotion-sdk` 0.1.13, which ships without
 * TypeScript declarations; the small surface this module uses is declared
 * locally below. `clientFactory` is a test seam, so tests never load the SDK or
 * touch the network.
 *
 * Publishing requires exactly one local video file. The SDK performs the
 * upload flow (`/file/upload`, the upload POST, then `/me/videos`). Client
 * secrets and access tokens are kept in session material and never logged.
 */
import { createRequire } from 'node:module';
import { basename, extname } from 'node:path';
import { SocialMediumError } from '../../types.ts';
import type {
  Account,
  Credentials,
  PostInput,
  Receipt,
  Session,
  SocialClient,
} from '../../types.ts';

const PLATFORM = 'dailymotion' as const;
const CAPABILITIES = ['login', 'verify', 'post', 'upload', 'media'] as const;
const VIDEO_URL_PREFIX = 'https://www.dailymotion.com/video/';
const MAX_TITLE_LENGTH = 255;

/** Credentials accepted by {@link createDailymotionClient}. */
export interface DailymotionCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly accessToken: string;
}

/** Subset of a `/me` response used for account resolution. */
export interface DailymotionUser {
  readonly id?: string;
  readonly username?: string;
  readonly screenname?: string;
}

/** Metadata the SDK forwards to `POST /me/videos`. */
export interface DailymotionVideoMeta {
  readonly title: string;
  readonly description?: string;
  readonly [key: string]: string | undefined;
}

/** Subset of the video resource the SDK's `done` callback returns. */
export interface DailymotionVideo {
  readonly id?: string;
  readonly url?: string;
  readonly created_time?: number | string;
}

export interface DailymotionUploadOptions {
  readonly filepath: string;
  readonly meta: DailymotionVideoMeta;
  readonly done?: (error: unknown, video: DailymotionVideo | null) => void;
}

export type DailymotionGetCallback = (
  error: unknown,
  request: unknown,
  response: unknown,
) => void;

/**
 * Minimal view of `dailymotion-sdk`'s client. The callback-first signatures
 * mirror the SDK exactly so a fake is straightforward to write.
 */
export interface DailymotionApi {
  setCredentials(
    grantType: string,
    credentials: { readonly access_token?: string; readonly refresh_token?: string },
  ): unknown;
  get(
    endpoint: string,
    data: Readonly<Record<string, string>>,
    callback: DailymotionGetCallback,
  ): void;
  upload(options: DailymotionUploadOptions): void;
}

export type DailymotionClientFactory = (
  credentials: DailymotionCredentials,
) => DailymotionApi;

export interface DailymotionClientOptions {
  /** Test seam; defaults to constructing `dailymotion-sdk`'s client. */
  readonly clientFactory?: DailymotionClientFactory;
}

export type DailymotionCapabilities = readonly ['login', 'verify', 'post', 'upload', 'media'];

export interface DailymotionClient extends SocialClient {
  readonly platform: 'dailymotion';
  readonly capabilities: DailymotionCapabilities;
}

interface DailymotionSdkModule {
  readonly client: new (clientId: string, clientSecret: string) => DailymotionApi;
}

function loadSdk(): DailymotionSdkModule {
  const require = createRequire(import.meta.url);
  return require('dailymotion-sdk') as DailymotionSdkModule;
}

function defaultClientFactory(credentials: DailymotionCredentials): DailymotionApi {
  const sdk = loadSdk();
  return new sdk.client(credentials.clientId, credentials.clientSecret);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function truncate(value: string, max: number): string {
  const codePoints = Array.from(value);
  return codePoints.length <= max ? value : codePoints.slice(0, max).join('');
}

function readCredential(credentials: Credentials, key: string): string {
  const value = credentials[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SocialMediumError(
      'auth',
      `Missing Dailymotion credential: "${key}"`,
      PLATFORM,
    );
  }
  return value;
}

function readMaterial(session: Session, key: string): string {
  const value = session.material[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SocialMediumError('auth', `Dailymotion session is missing "${key}"`, PLATFORM);
  }
  return value;
}

function assertDailymotionSession(session: Session): void {
  if (session.platform !== PLATFORM) {
    throw new SocialMediumError(
      'unsupported',
      `Session is for "${session.platform}", not "dailymotion"`,
      PLATFORM,
    );
  }
}

function readCredentials(credentials: Credentials): DailymotionCredentials {
  return {
    clientId: readCredential(credentials, 'clientId'),
    clientSecret: readCredential(credentials, 'clientSecret'),
    accessToken: readCredential(credentials, 'accessToken'),
  };
}

function sessionCredentials(session: Session): DailymotionCredentials {
  return {
    clientId: readMaterial(session, 'clientId'),
    clientSecret: readMaterial(session, 'clientSecret'),
    accessToken: readMaterial(session, 'accessToken'),
  };
}

function readStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  for (const key of ['status', 'statusCode'] as const) {
    const value = error[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  const code = error.code;
  if (typeof code === 'number' && Number.isInteger(code) && code >= 100 && code < 600) {
    return code;
  }
  if (typeof code === 'string' && /^\d{3}$/.test(code)) return Number(code);
  const response = error.response;
  if (isRecord(response) && typeof response.status === 'number') {
    return response.status;
  }
  return undefined;
}

function isNetworkError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (!isRecord(error)) return false;
  const code = error.code;
  return (
    typeof code === 'string' &&
    ['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNRESET'].includes(code)
  );
}

/** OAuth-style failures arrive without an HTTP status. */
function isAuthError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const code = error.error;
  return (
    typeof code === 'string' &&
    ['invalid_token', 'invalid_grant', 'access_denied', 'unauthorized'].includes(code)
  );
}

/** Reads a human-readable API detail without ever echoing credentials. */
function errorMessage(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  for (const key of ['error_description', 'message', 'error'] as const) {
    const value = nonEmpty(error[key]);
    if (value !== undefined) return truncate(value, 300);
  }
  return undefined;
}

function toSocialMediumError(
  error: unknown,
  fallback: SocialMediumError['kind'],
  context: string,
): SocialMediumError {
  if (error instanceof SocialMediumError) return error;
  const status = readStatus(error);
  const detail = errorMessage(error);
  const suffix = detail === undefined ? '' : `: ${detail}`;

  if (status === 401 || status === 403 || isAuthError(error)) {
    return new SocialMediumError(
      'auth',
      `${context} was not authorized by Dailymotion${suffix}`,
      PLATFORM,
      error,
    );
  }
  if (status === 429) {
    return new SocialMediumError(
      'rate-limit',
      `${context} was rate limited by Dailymotion${suffix}`,
      PLATFORM,
      error,
    );
  }
  if (status !== undefined && status >= 500) {
    return new SocialMediumError(
      'transport',
      `${context} hit a Dailymotion service error${suffix}`,
      PLATFORM,
      error,
    );
  }
  if (status !== undefined && status >= 400) {
    return new SocialMediumError(
      'rejected',
      `${context} was rejected by Dailymotion${suffix}`,
      PLATFORM,
      error,
    );
  }
  if (isNetworkError(error)) {
    return new SocialMediumError(
      'transport',
      `${context} could not reach Dailymotion`,
      PLATFORM,
      error,
    );
  }
  return new SocialMediumError(fallback, `${context} failed${suffix}`, PLATFORM, error);
}

async function attempt<T>(
  operation: () => Promise<T>,
  fallback: SocialMediumError['kind'],
  context: string,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw toSocialMediumError(error, fallback, context);
  }
}

function createAuthenticatedClient(
  clientFactory: DailymotionClientFactory,
  credentials: DailymotionCredentials,
): DailymotionApi {
  let client: DailymotionApi;
  try {
    client = clientFactory(credentials);
  } catch (error) {
    throw new SocialMediumError(
      'transport',
      'Could not create the Dailymotion client',
      PLATFORM,
      error,
    );
  }
  try {
    client.setCredentials('authorization_code', {
      access_token: credentials.accessToken,
    });
  } catch (error) {
    throw new SocialMediumError(
      'auth',
      'Could not authenticate the Dailymotion client',
      PLATFORM,
      error,
    );
  }
  return client;
}

function getJson(
  client: DailymotionApi,
  endpoint: string,
  data: Readonly<Record<string, string>>,
): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    try {
      client.get(endpoint, data, (error, _request, response) => {
        if (error !== undefined && error !== null) {
          reject(error);
          return;
        }
        resolve(response);
      });
    } catch (error) {
      reject(error);
    }
  });
}

function uploadVideo(
  client: DailymotionApi,
  filepath: string,
  meta: DailymotionVideoMeta,
): Promise<DailymotionVideo> {
  return new Promise<DailymotionVideo>((resolve, reject) => {
    try {
      client.upload({
        filepath,
        meta,
        done: (error, video) => {
          if (error !== undefined && error !== null) {
            reject(error);
            return;
          }
          if (!isRecord(video)) {
            reject(
              new SocialMediumError(
                'verification',
                'Dailymotion upload returned no video',
                PLATFORM,
              ),
            );
            return;
          }
          resolve(video as DailymotionVideo);
        },
      });
    } catch (error) {
      reject(error);
    }
  });
}

async function fetchOwnAccount(client: DailymotionApi): Promise<Account> {
  const response = await attempt(
    () => getJson(client, '/me', { fields: 'id,username,screenname' }),
    'verification',
    'Could not read the Dailymotion account',
  );
  if (!isRecord(response)) {
    throw new SocialMediumError(
      'verification',
      'Dailymotion /me returned an invalid account',
      PLATFORM,
    );
  }
  const accountId =
    nonEmpty(response.id) ?? nonEmpty(response.username) ?? nonEmpty(response.screenname);
  if (accountId === undefined) {
    throw new SocialMediumError('verification', 'Dailymotion account has no id', PLATFORM);
  }
  const username = nonEmpty(response.username);
  const screenname = nonEmpty(response.screenname);
  const handle = username ?? screenname;
  return {
    accountId,
    ...(handle === undefined ? {} : { handle }),
    ...(screenname === undefined ? {} : { displayName: screenname }),
  };
}

function requireSingleVideo(input: PostInput): string {
  const media = input.media ?? [];
  if (media.length !== 1) {
    throw new SocialMediumError(
      'unsupported',
      'Dailymotion posts require exactly one video file',
      PLATFORM,
    );
  }
  const item = media[0];
  if (item === undefined) {
    throw new SocialMediumError('unsupported', 'Dailymotion posts require a video file', PLATFORM);
  }
  if (item.path.trim() === '') {
    throw new SocialMediumError('rejected', 'Dailymotion media path cannot be empty', PLATFORM);
  }
  if (item.mime.trim() === '' || !item.mime.startsWith('video/')) {
    throw new SocialMediumError(
      'unsupported',
      'Dailymotion posts require a video/* media item',
      PLATFORM,
    );
  }
  return item.path;
}

function titleFromInput(text: string, filepath: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (firstLine !== '') return truncate(firstLine, MAX_TITLE_LENGTH);
  const name = basename(filepath, extname(filepath)).trim();
  return name === '' ? 'Untitled' : truncate(name, MAX_TITLE_LENGTH);
}

function publishedAt(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const millis = value > 1_000_000_000_000 ? value : value * 1000;
    const date = new Date(millis);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return new Date().toISOString();
}

/**
 * Creates a typed Dailymotion client.
 *
 * `login` resolves `/me` so the returned session carries a real account id;
 * `verify` re-checks it on demand. `post` uploads exactly one local video.
 */
export function createDailymotionClient(
  options: DailymotionClientOptions = {},
): DailymotionClient {
  const clientFactory = options.clientFactory ?? defaultClientFactory;

  return {
    platform: PLATFORM,
    capabilities: CAPABILITIES,

    async login(credentials: Credentials): Promise<Session> {
      const resolved = readCredentials(credentials);
      const client = createAuthenticatedClient(clientFactory, resolved);
      const account = await fetchOwnAccount(client);

      const meta: Record<string, string> = {};
      if (account.handle !== undefined) meta.handle = account.handle;
      if (account.displayName !== undefined) meta.displayName = account.displayName;

      return {
        platform: PLATFORM,
        accountId: account.accountId,
        material: {
          clientId: resolved.clientId,
          clientSecret: resolved.clientSecret,
          accessToken: resolved.accessToken,
        },
        ...(Object.keys(meta).length === 0 ? {} : { meta }),
      };
    },

    async verify(session: Session): Promise<Account> {
      assertDailymotionSession(session);
      const client = createAuthenticatedClient(clientFactory, sessionCredentials(session));
      return fetchOwnAccount(client);
    },

    async post(session: Session, input: PostInput): Promise<Receipt> {
      assertDailymotionSession(session);
      if (input.scheduleAt !== undefined) {
        throw new SocialMediumError(
          'unsupported',
          'Dailymotion does not support scheduled uploads in this adapter',
          PLATFORM,
        );
      }
      const filepath = requireSingleVideo(input);

      const client = createAuthenticatedClient(clientFactory, sessionCredentials(session));
      const text = input.text?.trim() ?? '';
      const meta: DailymotionVideoMeta = {
        title: titleFromInput(text, filepath),
        ...(text === '' ? {} : { description: text }),
      };

      const video = await attempt(
        () => uploadVideo(client, filepath, meta),
        'rejected',
        'Could not upload the Dailymotion video',
      );
      const remoteId = nonEmpty(video.id);
      if (remoteId === undefined) {
        throw new SocialMediumError(
          'verification',
          'Dailymotion did not return a video id',
          PLATFORM,
        );
      }

      return {
        platform: PLATFORM,
        accountId: session.accountId,
        remoteId,
        url: `${VIDEO_URL_PREFIX}${encodeURIComponent(remoteId)}`,
        publishedAt: publishedAt(video.created_time),
        raw: video,
      };
    },
  };
}
