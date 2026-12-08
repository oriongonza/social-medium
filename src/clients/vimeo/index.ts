/**
 * Vimeo adapter for the social-medium {@link SocialClient} interface.
 *
 * The adapter wraps the maintained official `@vimeo/vimeo` client (3.0.3).
 * An access token is supplied by the caller, so `login` verifies it with
 * `GET /me` and stores it for later calls. Video posts use the SDK's tus-backed
 * `upload` helper, which creates the video and uploads one local file.
 *
 * Credentials and tokens are never logged. `clientFactory` is a test seam that
 * keeps tests away from the network and the filesystem.
 */
import { Vimeo } from '@vimeo/vimeo';
import type { VimeoRequestOptions, VimeoRequestResult } from '@vimeo/vimeo';

import { SocialMediumError } from '../../types.ts';
import type {
  Account,
  Credentials,
  MediaInput,
  PostInput,
  Receipt,
  Session,
  SocialClient,
} from '../../types.ts';

const PLATFORM = 'vimeo' as const;
const CAPABILITIES = ['login', 'verify', 'post', 'upload', 'media'] as const;

/** Credentials accepted by {@link createVimeoClient}. */
export interface VimeoCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly accessToken: string;
}

/**
 * Structural view of the parts of a `@vimeo/vimeo` client used here. The SDK
 * has no type definitions, so this is also the contract fakes implement.
 */
export interface VimeoApiClient {
  request(options: string | VimeoRequestOptions): Promise<VimeoRequestResult>;
  upload(file: string, params?: Record<string, unknown>): Promise<unknown>;
}

export interface VimeoClientConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly accessToken?: string;
}

export type VimeoClientFactory = (config: VimeoClientConfig) => VimeoApiClient;

export interface VimeoClientOptions {
  /** Test seam; defaults to constructing an official `Vimeo` client. */
  readonly clientFactory?: VimeoClientFactory;
}

export type VimeoCapabilities = readonly ['login', 'verify', 'post', 'upload', 'media'];

export interface VimeoClient extends SocialClient {
  readonly platform: 'vimeo';
  readonly capabilities: VimeoCapabilities;
}

function defaultVimeoClientFactory(config: VimeoClientConfig): VimeoApiClient {
  return new Vimeo(config.clientId, config.clientSecret, config.accessToken);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function readCredential(credentials: Credentials, key: string): string {
  const value = credentials[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SocialMediumError('auth', `Missing Vimeo credential: "${key}"`, PLATFORM);
  }
  return value;
}

function optionalMaterial(session: Session, key: string): string | undefined {
  const value = session.material[key];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function requiredMaterial(session: Session, key: string): string {
  const value = optionalMaterial(session, key);
  if (value === undefined) {
    throw new SocialMediumError('auth', `Vimeo session is missing "${key}"`, PLATFORM);
  }
  return value;
}

function assertVimeoSession(session: Session): void {
  if (session.platform !== PLATFORM) {
    throw new SocialMediumError(
      'unsupported',
      `Session is for "${session.platform}", not "vimeo"`,
      PLATFORM,
    );
  }
  if (session.accountId.trim() === '') {
    throw new SocialMediumError('verification', 'Vimeo session has no account id', PLATFORM);
  }
}

function configFromSession(session: Session): VimeoClientConfig {
  assertVimeoSession(session);
  return {
    clientId: optionalMaterial(session, 'clientId') ?? '',
    clientSecret: '',
    accessToken: requiredMaterial(session, 'accessToken'),
  };
}

function createClientWith(
  factory: VimeoClientFactory,
  config: VimeoClientConfig,
  context: string,
): VimeoApiClient {
  try {
    return factory(config);
  } catch (error) {
    throw toSocialMediumError(error, 'transport', context);
  }
}

function readStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const record = error as Record<string, unknown>;
  for (const candidate of [record.status, record.statusCode]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
  }
  const response = record.response;
  if (typeof response === 'object' && response !== null) {
    const status = (response as Record<string, unknown>).status;
    if (typeof status === 'number' && Number.isFinite(status)) return status;
    const statusCode = (response as Record<string, unknown>).statusCode;
    if (typeof statusCode === 'number' && Number.isFinite(statusCode)) return statusCode;
  }
  if (typeof record.message === 'string') {
    const match = /(?:"?status(?:Code)?"?\s*[:=]\s*)(\d{3})\b/.exec(record.message);
    if (match?.[1] !== undefined) return Number.parseInt(match[1], 10);
  }
  return undefined;
}

function isNetworkError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return (
    typeof code === 'string' &&
    ['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNRESET'].includes(code)
  );
}

function toSocialMediumError(
  error: unknown,
  fallback: SocialMediumError['kind'],
  context: string,
): SocialMediumError {
  if (error instanceof SocialMediumError) return error;
  const status = readStatus(error);
  if (status === 429) {
    return new SocialMediumError('rate-limit', `${context}: rate limited by Vimeo`, PLATFORM, error);
  }
  if (status === 401 || status === 403) {
    return new SocialMediumError('auth', `${context}: Vimeo rejected the session`, PLATFORM, error);
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return new SocialMediumError('rejected', `${context}: Vimeo rejected the request`, PLATFORM, error);
  }
  if (status !== undefined && status >= 500) {
    return new SocialMediumError('transport', `${context}: Vimeo service error`, PLATFORM, error);
  }
  if (isNetworkError(error)) {
    return new SocialMediumError('transport', `${context}: could not reach Vimeo`, PLATFORM, error);
  }
  return new SocialMediumError(fallback, context, PLATFORM, error);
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

interface VimeoAccount {
  readonly accountId: string;
  readonly handle?: string;
}

/**
 * Reads the `GET /me` payload. The SDK resolves `{ statusCode, body }`; test
 * doubles may also resolve the body directly.
 */
function readMe(response: unknown): VimeoAccount {
  const body = isRecord(response) && isRecord(response.body) ? response.body : response;
  if (!isRecord(body)) {
    throw new SocialMediumError('verification', 'Vimeo /me returned an invalid payload', PLATFORM);
  }

  const uri = nonEmptyString(body.uri);
  const rawId = body.id;
  const accountId =
    uri ??
    (typeof rawId === 'string' && rawId.trim() !== ''
      ? rawId.trim()
      : typeof rawId === 'number' && Number.isFinite(rawId)
        ? String(rawId)
        : undefined);
  if (accountId === undefined) {
    throw new SocialMediumError('verification', 'Vimeo /me returned no account id', PLATFORM);
  }

  const handle = nonEmptyString(body.name);
  return { accountId, ...(handle === undefined ? {} : { handle }) };
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
}

function readUploadedUri(value: unknown): string | undefined {
  if (typeof value === 'string') return nonEmptyString(value);
  if (!isRecord(value)) return undefined;
  const uri = nonEmptyString(value.uri);
  if (uri !== undefined) return uri;
  return nonEmptyString(value.url) ?? nonEmptyString(value.link);
}

function readUploadedUrl(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return nonEmptyString(value.url) ?? nonEmptyString(value.link);
}

function canonicalVideoUrl(uri: string): string {
  if (/^https?:\/\//i.test(uri)) return uri;
  const id = uri.split('/').filter((part) => part !== '').pop();
  if (id !== undefined && /^\d+$/.test(id)) return `https://vimeo.com/${id}`;
  return `https://vimeo.com/${uri.replace(/^\/+/, '')}`;
}

function videoFrom(input: PostInput): MediaInput {
  const media = input.media;
  if (media === undefined || media.length !== 1) {
    throw new SocialMediumError(
      'unsupported',
      'Vimeo posts require exactly one video media file',
      PLATFORM,
    );
  }
  const video = media[0];
  if (video === undefined || video.path.trim() === '') {
    throw new SocialMediumError('rejected', 'Vimeo media is missing a path', PLATFORM);
  }
  if (!video.mime.toLowerCase().startsWith('video/')) {
    throw new SocialMediumError(
      'unsupported',
      'Vimeo posts require a video/* media item',
      PLATFORM,
    );
  }
  return video;
}

/**
 * Creates a typed Vimeo client.
 *
 * `login` checks the supplied access token against `GET /me`, `verify` repeats
 * that read to return the current account, and `post` uploads exactly one
 * video file. All failures are {@link SocialMediumError}s and messages never
 * include credentials or tokens.
 */
export function createVimeoClient(options: VimeoClientOptions = {}): VimeoClient {
  const clientFactory = options.clientFactory ?? defaultVimeoClientFactory;

  return {
    platform: PLATFORM,
    capabilities: CAPABILITIES,

    async login(credentials: Credentials): Promise<Session> {
      const clientId = readCredential(credentials, 'clientId');
      const clientSecret = readCredential(credentials, 'clientSecret');
      const accessToken = readCredential(credentials, 'accessToken');

      const client = createClientWith(
        clientFactory,
        { clientId, clientSecret, accessToken },
        'Could not create the Vimeo client',
      );
      const response = await attempt(
        async () => client.request({ path: '/me', method: 'GET' }),
        'auth',
        'Vimeo login failed',
      );
      const me = readMe(response);

      return {
        platform: PLATFORM,
        accountId: me.accountId,
        material: { clientId, accessToken },
        ...(me.handle === undefined ? {} : { meta: { handle: me.handle } }),
      };
    },

    async verify(session: Session): Promise<Account> {
      const config = configFromSession(session);
      const client = createClientWith(clientFactory, config, 'Could not create the Vimeo client');

      const response = await attempt(
        async () => client.request({ path: '/me', method: 'GET' }),
        'verification',
        'Could not verify the Vimeo account',
      );
      const me = readMe(response);
      return {
        accountId: me.accountId,
        ...(me.handle === undefined ? {} : { handle: me.handle }),
      };
    },

    async post(session: Session, input: PostInput): Promise<Receipt> {
      if (input.scheduleAt !== undefined) {
        throw new SocialMediumError(
          'unsupported',
          'Vimeo does not support scheduled posts in this adapter',
          PLATFORM,
        );
      }
      const video = videoFrom(input);

      const config = configFromSession(session);
      const client = createClientWith(clientFactory, config, 'Could not create the Vimeo client');

      const text = input.text?.trim() ?? '';
      const requestedTitle = input.options?.title?.trim();
      const title =
        requestedTitle !== undefined && requestedTitle !== '' ? requestedTitle : firstLine(text);
      const params: Record<string, unknown> = {};
      if (title !== '') params.name = title;
      if (text !== '') params.description = text;

      const publishedAt = new Date().toISOString();
      const uploaded = await attempt(
        async () => client.upload(video.path, params),
        'rejected',
        'Could not upload the Vimeo video',
      );
      const remoteId = readUploadedUri(uploaded);
      if (remoteId === undefined) {
        throw new SocialMediumError(
          'verification',
          'Vimeo upload returned no video uri',
          PLATFORM,
          uploaded,
        );
      }

      return {
        platform: PLATFORM,
        accountId: session.accountId,
        remoteId,
        url: readUploadedUrl(uploaded) ?? canonicalVideoUrl(remoteId),
        publishedAt,
        raw: uploaded,
      };
    },
  };
}
