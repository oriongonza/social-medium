/**
 * YouTube adapter for the social-medium {@link SocialClient} interface.
 *
 * The adapter uses the official `googleapis` client. Publishing requires a
 * single local media file (YouTube videos are always media-backed); metadata
 * is derived from the post text. No credentials or tokens are ever logged.
 * `oauthFactory` and `youtubeFactory` are test seams so the adapter can run
 * without network access.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { google } from 'googleapis';
import type { youtube_v3 } from 'googleapis';
import type { Readable } from 'node:stream';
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

/** Credentials accepted by {@link createYouTubeClient}. */
export interface YouTubeCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly refreshToken: string;
}

/** Subset of the channel resource used for account resolution. */
export interface YouTubeChannel {
  readonly id?: string | null;
  readonly snippet?: {
    readonly title?: string | null;
    readonly customUrl?: string | null;
    readonly description?: string | null;
  } | null;
}

/** Subset of the video resource returned by `videos.insert`. */
export interface YouTubeVideo {
  readonly id?: string | null;
  readonly snippet?: {
    readonly title?: string | null;
    readonly description?: string | null;
    readonly publishedAt?: string | null;
  } | null;
}

/** The OAuth client surface needed to authenticate YouTube requests. */
export interface YouTubeOAuthClient {
  setCredentials(credentials: {
    readonly refresh_token?: string | null;
    readonly access_token?: string | null;
    readonly expiry_date?: number | null;
  }): void;
  readonly credentials?: {
    readonly access_token?: string | null;
    readonly expiry_date?: number | null;
  };
}

/** Structural view of the YouTube Data API calls this adapter makes. */
export interface YouTubeApi {
  readonly channels: {
    list(params: {
      readonly mine: boolean;
      readonly part: string[];
      readonly maxResults?: number;
    }): Promise<{ readonly data: { readonly items?: readonly YouTubeChannel[] | null } }>;
  };
  readonly videos: {
    insert(params: {
      readonly part: string[];
      readonly requestBody: {
        readonly snippet: { readonly title: string; readonly description: string };
        readonly status?: { readonly privacyStatus: 'private' | 'unlisted' | 'public' };
      };
      readonly media: { readonly mimeType: string; readonly body: Readable };
    }): Promise<{ readonly data: YouTubeVideo }>;
  };
}

export type YouTubeOAuthFactory = (
  credentials: YouTubeCredentials,
) => YouTubeOAuthClient | Promise<YouTubeOAuthClient>;

export type YouTubeApiFactory = (auth: YouTubeOAuthClient) => YouTubeApi;

export interface YouTubeClientOptions {
  /** Test seam; defaults to `google.auth.OAuth2`. */
  readonly oauthFactory?: YouTubeOAuthFactory;
  /** Test seam; defaults to `google.youtube({ version: 'v3', auth })`. */
  readonly youtubeFactory?: YouTubeApiFactory;
}

export type YouTubeCapabilities = readonly ['login', 'verify', 'post', 'upload', 'media'];

export interface YouTubeClient extends SocialClient {
  readonly platform: 'youtube';
  readonly capabilities: YouTubeCapabilities;
}

const YOUTUBE_CAPABILITIES: YouTubeCapabilities = [
  'login',
  'verify',
  'post',
  'upload',
  'media',
];

const YOUTUBE_WATCH_URL = 'https://www.youtube.com/watch?v=';

type FailureKind = SocialMediumError['kind'];

function defaultOAuthFactory(credentials: YouTubeCredentials): YouTubeOAuthClient {
  return new google.auth.OAuth2(credentials.clientId, credentials.clientSecret);
}

function defaultYouTubeFactory(auth: YouTubeOAuthClient): YouTubeApi {
  // The OAuth2 client satisfies googleapis' auth parameter; the cast keeps the
  // public option type structural (and therefore easy to fake in tests).
  return google.youtube({
    version: 'v3',
    auth: auth as unknown as NonNullable<youtube_v3.Options['auth']>,
  });
}

function readCredential(credentials: Credentials, key: string): string {
  const value = credentials[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SocialMediumError('auth', `Missing YouTube credential: "${key}"`, 'youtube');
  }
  return value;
}

function assertYouTubeSession(session: Session): void {
  if (session.platform !== 'youtube') {
    throw new SocialMediumError(
      'unsupported',
      `Session is for "${session.platform}", not "youtube"`,
      'youtube',
    );
  }
  if (session.accountId.trim() === '') {
    throw new SocialMediumError('verification', 'YouTube session has no account id', 'youtube');
  }
}

function sessionCredentials(session: Session): YouTubeCredentials {
  return {
    clientId: requiredMaterial(session, 'clientId'),
    clientSecret: requiredMaterial(session, 'clientSecret'),
    refreshToken: requiredMaterial(session, 'refreshToken'),
  };
}

function requiredMaterial(session: Session, key: string): string {
  const value = session.material[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SocialMediumError('auth', `YouTube session is missing "${key}"`, 'youtube');
  }
  return value;
}

function readStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const direct = (error as { status?: unknown }).status;
  if (typeof direct === 'number') return direct;
  const response = (error as { response?: { status?: unknown } }).response;
  return typeof response?.status === 'number' ? response.status : undefined;
}

function readErrorReasons(error: unknown): readonly string[] {
  if (typeof error !== 'object' || error === null) return [];
  const errors = (error as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return [];
  const reasons: string[] = [];
  for (const entry of errors) {
    if (typeof entry !== 'object' || entry === null) continue;
    const reason = (entry as { reason?: unknown }).reason;
    if (typeof reason === 'string') reasons.push(reason);
  }
  return reasons;
}

function isQuotaError(error: unknown): boolean {
  const quotaReasons = [
    'quotaExceeded',
    'dailyLimitExceeded',
    'rateLimitExceeded',
    'userRateLimitExceeded',
  ];
  return readErrorReasons(error).some((reason) => quotaReasons.includes(reason));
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
  fallback: FailureKind,
  context: string,
): SocialMediumError {
  if (error instanceof SocialMediumError) return error;
  const status = readStatus(error);
  if (status === 429 || isQuotaError(error)) {
    return new SocialMediumError(
      'rate-limit',
      `${context}: rate limited or out of YouTube quota`,
      'youtube',
      error,
    );
  }
  if (status === 401) {
    return new SocialMediumError('auth', `${context}: YouTube rejected the session`, 'youtube', error);
  }
  if (status === 403) {
    return new SocialMediumError(
      'auth',
      `${context}: YouTube denied access to the channel`,
      'youtube',
      error,
    );
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return new SocialMediumError(
      'rejected',
      `${context}: YouTube rejected the request`,
      'youtube',
      error,
    );
  }
  if (status !== undefined && status >= 500) {
    return new SocialMediumError('transport', `${context}: YouTube service error`, 'youtube', error);
  }
  if (isNetworkError(error)) {
    return new SocialMediumError('transport', `${context}: could not reach YouTube`, 'youtube', error);
  }
  return new SocialMediumError(fallback, context, 'youtube', error);
}

async function attempt<T>(
  operation: () => Promise<T>,
  fallback: FailureKind,
  context: string,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw toSocialMediumError(error, fallback, context);
  }
}

function expiresAtFromOAuth(oauth: YouTubeOAuthClient): string | undefined {
  const expiry = oauth.credentials?.expiry_date;
  if (typeof expiry !== 'number' || !Number.isFinite(expiry)) return undefined;
  const date = new Date(expiry);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

async function fetchOwnChannel(youtube: YouTubeApi): Promise<YouTubeChannel> {
  const response = await attempt(
    async () => youtube.channels.list({ mine: true, part: ['id', 'snippet'] }),
    'verification',
    'Could not read the YouTube channel',
  );
  const channel = response.data.items?.[0];
  if (channel === undefined) {
    throw new SocialMediumError('verification', 'No YouTube channel found for this account', 'youtube');
  }
  return channel;
}

function channelAccount(channel: YouTubeChannel): Account {
  const id = channel.id;
  if (typeof id !== 'string' || id === '') {
    throw new SocialMediumError('verification', 'YouTube channel has no id', 'youtube');
  }
  return {
    accountId: id,
    ...(typeof channel.snippet?.customUrl === 'string' && channel.snippet.customUrl !== ''
      ? { handle: channel.snippet.customUrl }
      : {}),
    ...(typeof channel.snippet?.title === 'string' && channel.snippet.title !== ''
      ? { displayName: channel.snippet.title }
      : {}),
  };
}

function truncateCodePoints(value: string, max: number): string {
  const codePoints = Array.from(value);
  return codePoints.length <= max ? value : codePoints.slice(0, max).join('');
}

function mediaTitleFallback(media: MediaInput): string {
  const name = basename(media.path, extname(media.path)).trim();
  return name === '' ? 'Untitled' : name;
}

/** Maps post text onto YouTube's title (100 chars) and description (5000). */
function mapVideoMetadata(
  input: PostInput,
  media: MediaInput,
): { readonly title: string; readonly description: string } {
  const text = input.text?.trim() ?? '';
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? '';
  const titleSource = firstLine === '' ? mediaTitleFallback(media) : firstLine;
  return {
    title: truncateCodePoints(titleSource, 100),
    description: truncateCodePoints(text, 5000),
  };
}

function requireSingleMedia(input: PostInput): MediaInput {
  const media = input.media ?? [];
  if (media.length !== 1) {
    throw new SocialMediumError(
      'rejected',
      'YouTube posts require exactly one media file',
      'youtube',
    );
  }
  const [item] = media;
  if (item === undefined) {
    throw new SocialMediumError('rejected', 'YouTube posts require a media file', 'youtube');
  }
  if (item.path.trim() === '') {
    throw new SocialMediumError('rejected', 'YouTube media path cannot be empty', 'youtube');
  }
  if (item.mime.trim() === '') {
    throw new SocialMediumError('rejected', 'YouTube media mime type cannot be empty', 'youtube');
  }
  return item;
}

/**
 * Creates a typed YouTube client.
 *
 * `login` resolves the authenticated channel (one `channels.list` call) so the
 * returned session carries a real account id; `verify` re-checks it on demand.
 */
export function createYouTubeClient(options: YouTubeClientOptions = {}): YouTubeClient {
  const oauthFactory = options.oauthFactory ?? defaultOAuthFactory;
  const youtubeFactory = options.youtubeFactory ?? defaultYouTubeFactory;

  async function createAuth(credentials: YouTubeCredentials): Promise<YouTubeOAuthClient> {
    const auth = await attempt(
      async () => oauthFactory(credentials),
      'auth',
      'Could not create the YouTube OAuth client',
    );
    await attempt(
      async () => auth.setCredentials({ refresh_token: credentials.refreshToken }),
      'auth',
      'Could not configure the YouTube OAuth client',
    );
    return auth;
  }

  async function createApi(auth: YouTubeOAuthClient): Promise<YouTubeApi> {
    return attempt(
      async () => youtubeFactory(auth),
      'transport',
      'Could not create the YouTube API client',
    );
  }

  async function createApiForSession(session: Session): Promise<YouTubeApi> {
    const auth = await createAuth(sessionCredentials(session));
    return createApi(auth);
  }

  return {
    platform: 'youtube',
    capabilities: YOUTUBE_CAPABILITIES,

    async login(credentials: Credentials): Promise<Session> {
      const resolved: YouTubeCredentials = {
        clientId: readCredential(credentials, 'clientId'),
        clientSecret: readCredential(credentials, 'clientSecret'),
        refreshToken: readCredential(credentials, 'refreshToken'),
      };
      const auth = await createAuth(resolved);
      const youtube = await createApi(auth);
      const channel = await fetchOwnChannel(youtube);
      const account = channelAccount(channel);
      const expiresAt = expiresAtFromOAuth(auth);

      const meta: Record<string, string> = {};
      if (account.handle !== undefined) meta.handle = account.handle;
      if (account.displayName !== undefined) meta.displayName = account.displayName;

      return {
        platform: 'youtube',
        accountId: account.accountId,
        material: {
          clientId: resolved.clientId,
          clientSecret: resolved.clientSecret,
          refreshToken: resolved.refreshToken,
        },
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(Object.keys(meta).length === 0 ? {} : { meta }),
      };
    },

    async verify(session: Session): Promise<Account> {
      assertYouTubeSession(session);
      const youtube = await createApiForSession(session);
      const channel = await fetchOwnChannel(youtube);
      return channelAccount(channel);
    },

    async post(session: Session, input: PostInput): Promise<Receipt> {
      assertYouTubeSession(session);
      if (input.scheduleAt !== undefined) {
        throw new SocialMediumError(
          'unsupported',
          'YouTube does not support scheduled publishing in this adapter',
          'youtube',
        );
      }
      const media = requireSingleMedia(input);

      try {
        const file = await stat(media.path);
        if (!file.isFile()) {
          throw new SocialMediumError(
            'rejected',
            'YouTube media path must point to a file',
            'youtube',
          );
        }
      } catch (error) {
        if (error instanceof SocialMediumError) throw error;
        throw new SocialMediumError(
          'rejected',
          'YouTube media file is not readable',
          'youtube',
          error,
        );
      }

      const metadata = mapVideoMetadata(input, media);
      const requestedPrivacy = input.options?.privacyStatus;
      if (requestedPrivacy !== undefined && !['private', 'unlisted', 'public'].includes(requestedPrivacy)) {
        throw new SocialMediumError('unsupported', 'YouTube privacyStatus must be private, unlisted or public', 'youtube');
      }
      const privacyStatus = (requestedPrivacy ?? 'private') as 'private' | 'unlisted' | 'public';
      const youtube = await createApiForSession(session);
      const body = createReadStream(media.path);
      try {
        const response = await attempt(
          async () =>
            youtube.videos.insert({
              part: ['snippet', 'status'],
              requestBody: { snippet: metadata, status: { privacyStatus } },
              media: { mimeType: media.mime, body },
            }),
          'rejected',
          'Could not upload the YouTube video',
        );
        const videoId = response.data.id;
        if (typeof videoId !== 'string' || videoId === '') {
          throw new SocialMediumError(
            'verification',
            'YouTube did not return a video id',
            'youtube',
          );
        }
        const publishedAt = response.data.snippet?.publishedAt;
        return {
          platform: 'youtube',
          accountId: session.accountId,
          remoteId: videoId,
          url: `${YOUTUBE_WATCH_URL}${encodeURIComponent(videoId)}`,
          publishedAt:
            typeof publishedAt === 'string' && publishedAt !== ''
              ? publishedAt
              : new Date().toISOString(),
          raw: response.data,
        };
      } finally {
        body.destroy();
      }
    },
  };
}
