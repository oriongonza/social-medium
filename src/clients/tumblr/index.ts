/**
 * Tumblr adapter for the social-medium {@link SocialClient} interface.
 *
 * The adapter wraps the official `tumblr.js` client. Tumblr authenticates with
 * OAuth 1.0a, so `login` cannot exchange credentials for a new token: the
 * caller supplies an already-issued consumer key/secret and token/secret.
 * `login` therefore only validates and stores that material; `verify` proves it
 * by reading the blog through `blogInfo`.
 *
 * Credentials and tokens are never logged. `clientFactory` is a test seam that
 * keeps tests away from the network.
 */
import { createClient } from 'tumblr.js';

import { SocialMediumError } from '../../types.ts';
import type {
  Account,
  Credentials,
  PostInput,
  Receipt,
  Session,
  SocialClient,
} from '../../types.ts';

const PLATFORM = 'tumblr' as const;
const CAPABILITIES = ['login', 'verify', 'post'] as const;

/** Credentials accepted by {@link createTumblrClient}. */
export interface TumblrCredentials {
  readonly consumerKey: string;
  readonly consumerSecret: string;
  readonly token: string;
  readonly tokenSecret: string;
  readonly blogIdentifier: string;
}

/** The parameters this adapter sends when creating a text post. */
export interface TumblrTextPostParams {
  readonly title: string;
  readonly body: string;
}

/**
 * Structural view of the parts of a `tumblr.js` client used here.
 *
 * `tumblr.js` 5.0.1 removed the legacy `createTextPost` helper in favour of
 * `createLegacyPost({ type: 'text' })`; the default factory below exposes the
 * former name over the latter so the adapter reads naturally and tests can
 * substitute a tiny fake.
 */
export interface TumblrApiClient {
  blogInfo(blogIdentifier: string): Promise<unknown>;
  createTextPost(blogIdentifier: string, params: TumblrTextPostParams): Promise<unknown>;
}

export interface TumblrClientConfig {
  readonly consumerKey: string;
  readonly consumerSecret: string;
  readonly token: string;
  readonly tokenSecret: string;
}

export type TumblrClientFactory = (config: TumblrClientConfig) => TumblrApiClient;

export interface TumblrClientOptions {
  /** Test seam; defaults to constructing an official `tumblr.js` client. */
  readonly clientFactory?: TumblrClientFactory;
}

export type TumblrCapabilities = readonly ['login', 'verify', 'post'];

export interface TumblrClient extends SocialClient {
  readonly platform: 'tumblr';
  readonly capabilities: TumblrCapabilities;
}

function defaultTumblrClientFactory(config: TumblrClientConfig): TumblrApiClient {
  const sdk = createClient({
    consumer_key: config.consumerKey,
    consumer_secret: config.consumerSecret,
    token: config.token,
    token_secret: config.tokenSecret,
  });

  return {
    async blogInfo(blogIdentifier: string): Promise<unknown> {
      return await sdk.blogInfo(blogIdentifier);
    },
    async createTextPost(
      blogIdentifier: string,
      params: TumblrTextPostParams,
    ): Promise<unknown> {
      return await sdk.createLegacyPost(blogIdentifier, {
        type: 'text',
        title: params.title,
        body: params.body,
      });
    },
  };
}

function readCredential(credentials: Credentials, key: string): string {
  const value = credentials[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SocialMediumError('auth', `Missing Tumblr credential: "${key}"`, PLATFORM);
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
    throw new SocialMediumError('auth', `Tumblr session is missing "${key}"`, PLATFORM);
  }
  return value;
}

function assertTumblrSession(session: Session): void {
  if (session.platform !== PLATFORM) {
    throw new SocialMediumError(
      'unsupported',
      `Session is for "${session.platform}", not "tumblr"`,
      PLATFORM,
    );
  }
  if (session.accountId.trim() === '') {
    throw new SocialMediumError('verification', 'Tumblr session has no account id', PLATFORM);
  }
}

function configFromSession(session: Session): TumblrClientConfig {
  assertTumblrSession(session);
  return {
    consumerKey: requiredMaterial(session, 'consumerKey'),
    consumerSecret: requiredMaterial(session, 'consumerSecret'),
    token: requiredMaterial(session, 'token'),
    tokenSecret: requiredMaterial(session, 'tokenSecret'),
  };
}

function blogIdentifierFromSession(session: Session): string {
  const fromMaterial = optionalMaterial(session, 'blogIdentifier');
  if (fromMaterial !== undefined) return fromMaterial;
  const fromMeta = session.meta?.blogIdentifier?.trim();
  return fromMeta !== undefined && fromMeta !== '' ? fromMeta : session.accountId;
}

function createClientWith(
  factory: TumblrClientFactory,
  config: TumblrClientConfig,
  context: string,
): TumblrApiClient {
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
    // tumblr.js reports HTTP failures as `API error: 401 Unauthorized`.
    const match = /API error:\s*(\d{3})\b/.exec(record.message);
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
    return new SocialMediumError('rate-limit', `${context}: rate limited by Tumblr`, PLATFORM, error);
  }
  if (status === 401 || status === 403) {
    return new SocialMediumError('auth', `${context}: Tumblr rejected the credentials`, PLATFORM, error);
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return new SocialMediumError('rejected', `${context}: Tumblr rejected the request`, PLATFORM, error);
  }
  if (status !== undefined && status >= 500) {
    return new SocialMediumError('transport', `${context}: Tumblr service error`, PLATFORM, error);
  }
  if (isNetworkError(error)) {
    return new SocialMediumError('transport', `${context}: could not reach Tumblr`, PLATFORM, error);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** tumblr.js resolves the API envelope's `response` member. Accept both shapes. */
function unwrapResponse(value: unknown): unknown {
  if (isRecord(value) && isRecord(value.response)) return value.response;
  return value;
}

function readBlogName(value: unknown): string | undefined {
  const response = unwrapResponse(value);
  if (!isRecord(response)) return undefined;
  const blog = isRecord(response.blog) ? response.blog : response;
  return typeof blog.name === 'string' && blog.name.trim() !== '' ? blog.name.trim() : undefined;
}

function readPostId(value: unknown): string | undefined {
  const response = unwrapResponse(value);
  if (!isRecord(response)) return undefined;
  for (const key of ['id', 'id_string', 'post_id']) {
    const candidate = response[key];
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate);
  }
  return undefined;
}

function readPostUrl(value: unknown): string | undefined {
  const response = unwrapResponse(value);
  if (!isRecord(response)) return undefined;
  for (const key of ['url', 'post_url']) {
    const candidate = response[key];
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
  }
  return undefined;
}

function blogBaseUrl(blogIdentifier: string): string {
  const trimmed = blogIdentifier.trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z0-9-]+$/i.test(trimmed)) return `https://${trimmed}.tumblr.com`;
  return `https://${trimmed}`;
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
}

/**
 * Creates a typed Tumblr client.
 *
 * `login` stores the supplied OAuth 1.0a material without a network call;
 * `verify` proves the session by reading the blog; `post` publishes one text
 * post. All failures are {@link SocialMediumError}s and messages never include
 * credentials or tokens.
 */
export function createTumblrClient(options: TumblrClientOptions = {}): TumblrClient {
  const clientFactory = options.clientFactory ?? defaultTumblrClientFactory;

  return {
    platform: PLATFORM,
    capabilities: CAPABILITIES,

    async login(credentials: Credentials): Promise<Session> {
      const blogIdentifier = readCredential(credentials, 'blogIdentifier').trim();
      const material = {
        consumerKey: readCredential(credentials, 'consumerKey'),
        consumerSecret: readCredential(credentials, 'consumerSecret'),
        token: readCredential(credentials, 'token'),
        tokenSecret: readCredential(credentials, 'tokenSecret'),
        blogIdentifier,
      };

      return {
        platform: PLATFORM,
        accountId: blogIdentifier,
        material,
        meta: { blogIdentifier },
      };
    },

    async verify(session: Session): Promise<Account> {
      const config = configFromSession(session);
      const blogIdentifier = blogIdentifierFromSession(session);
      const client = createClientWith(clientFactory, config, 'Could not create the Tumblr client');

      const response = await attempt(
        async () => client.blogInfo(blogIdentifier),
        'verification',
        'Could not verify the Tumblr blog',
      );
      const name = readBlogName(response) ?? blogIdentifier;
      return { accountId: name, handle: name };
    },

    async post(session: Session, input: PostInput): Promise<Receipt> {
      if (input.scheduleAt !== undefined) {
        throw new SocialMediumError(
          'unsupported',
          'Tumblr does not support scheduled posts in this adapter',
          PLATFORM,
        );
      }
      if (input.media !== undefined && input.media.length > 0) {
        throw new SocialMediumError(
          'unsupported',
          'The Tumblr adapter supports text-only posts',
          PLATFORM,
        );
      }

      const text = input.text?.trim() ?? '';
      if (text === '') {
        throw new SocialMediumError('rejected', 'Tumblr posts require text', PLATFORM);
      }

      const config = configFromSession(session);
      const blogIdentifier = blogIdentifierFromSession(session);
      const requestedTitle = input.options?.title?.trim();
      const title =
        requestedTitle !== undefined && requestedTitle !== '' ? requestedTitle : firstLine(text);

      const client = createClientWith(clientFactory, config, 'Could not create the Tumblr client');
      const publishedAt = new Date().toISOString();
      const response = await attempt(
        async () => client.createTextPost(blogIdentifier, { title, body: text }),
        'rejected',
        'Could not publish the Tumblr post',
      );

      const remoteId = readPostId(response);
      if (remoteId === undefined) {
        throw new SocialMediumError(
          'verification',
          'Tumblr published the post without returning an id',
          PLATFORM,
          response,
        );
      }
      const url =
        readPostUrl(response) ?? `${blogBaseUrl(blogIdentifier)}/post/${encodeURIComponent(remoteId)}`;

      return {
        platform: PLATFORM,
        accountId: session.accountId,
        remoteId,
        url,
        publishedAt,
        raw: response,
      };
    },
  };
}
