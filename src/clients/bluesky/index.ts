/**
 * Bluesky adapter for the social-medium {@link SocialClient} interface.
 *
 * The adapter is a thin, typed wrapper around the official `@atproto/api`
 * `AtpAgent`. No credentials or tokens are ever logged. A caller can inject
 * `agentFactory` to run the adapter against a fake agent in tests.
 */
import { AtpAgent } from '@atproto/api';
import { SocialMediumError } from '../../types.ts';
import type {
  Account,
  Credentials,
  PostInput,
  Receipt,
  Session,
  SocialClient,
} from '../../types.ts';

export const DEFAULT_BLUESKY_SERVICE = 'https://bsky.social';

/** Credentials accepted by {@link createBlueskyClient}. */
export interface BlueskyCredentials {
  readonly identifier: string;
  readonly password: string;
  readonly service?: string;
}

/** The subset of a `com.atproto.server.createSession` response this adapter needs. */
export interface BlueskyLoginData {
  readonly accessJwt: string;
  readonly refreshJwt: string;
  readonly handle: string;
  readonly did: string;
  readonly active?: boolean;
}

/** Session data passed back to the agent when resuming a saved session. */
export interface BlueskySessionData {
  readonly accessJwt: string;
  readonly refreshJwt: string;
  readonly handle: string;
  readonly did: string;
  readonly active: boolean;
}

/** The profile fields returned by `app.bsky.actor.getProfile`. */
export interface BlueskyProfile {
  readonly did: string;
  readonly handle: string;
  readonly displayName?: string;
}

/** The fields `agent.post` accepts for a simple text post. */
export interface BlueskyPostRecord {
  readonly text: string;
  readonly createdAt: string;
  /** AppBskyFeedPost.Record is an open record; this keeps `AtpAgent` assignable. */
  readonly [key: string]: unknown;
}

/**
 * Structural view of the parts of `AtpAgent` this adapter uses. Keeping the
 * interface small makes it trivial to substitute a fake in tests.
 */
export interface BlueskyAgent {
  login(options: { readonly identifier: string; readonly password: string }): Promise<{
    readonly data: BlueskyLoginData;
  }>;
  resumeSession(session: BlueskySessionData): Promise<unknown>;
  getProfile(params: { readonly actor: string }): Promise<{
    readonly data: BlueskyProfile;
  }>;
  post(record: BlueskyPostRecord): Promise<{ readonly uri: string; readonly cid: string }>;
}

export interface BlueskyAgentFactoryOptions {
  readonly service: string;
}

export type BlueskyAgentFactory = (options: BlueskyAgentFactoryOptions) => BlueskyAgent;

export interface BlueskyClientOptions {
  /** PDS base URL. Defaults to {@link DEFAULT_BLUESKY_SERVICE}. */
  readonly service?: string;
  /** Test seam; defaults to constructing an {@link AtpAgent}. */
  readonly agentFactory?: BlueskyAgentFactory;
}

export type BlueskyCapabilities = readonly ['login', 'verify', 'post'];

export interface BlueskyClient extends SocialClient {
  readonly platform: 'bluesky';
  readonly capabilities: BlueskyCapabilities;
}

const BLUESKY_CAPABILITIES: BlueskyCapabilities = ['login', 'verify', 'post'];

type FailureKind = SocialMediumError['kind'];

function defaultAgentFactory({ service }: BlueskyAgentFactoryOptions): BlueskyAgent {
  return new AtpAgent({ service });
}

function resolveService(raw: string | undefined): string {
  const candidate = raw?.trim() || DEFAULT_BLUESKY_SERVICE;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch (error) {
    throw new SocialMediumError(
      'rejected',
      'Bluesky service must be an absolute http(s) URL',
      'bluesky',
      error,
    );
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new SocialMediumError('rejected', 'Bluesky service must use http or https', 'bluesky');
  }
  return url.origin;
}

function assertBlueskySession(session: Session): void {
  if (session.platform !== 'bluesky') {
    throw new SocialMediumError(
      'unsupported',
      `Session is for "${session.platform}", not "bluesky"`,
      'bluesky',
    );
  }
  if (session.accountId.trim() === '') {
    throw new SocialMediumError('verification', 'Bluesky session has no account id', 'bluesky');
  }
}

function optionalMaterial(session: Session, key: string): string | undefined {
  const value = session.material[key];
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function requiredMaterial(session: Session, key: string): string {
  const value = optionalMaterial(session, key);
  if (value === undefined) {
    throw new SocialMediumError('auth', `Bluesky session is missing "${key}"`, 'bluesky');
  }
  return value;
}

function readCredential(credentials: Credentials, key: string): string {
  const value = credentials[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SocialMediumError('auth', `Missing Bluesky credential: "${key}"`, 'bluesky');
  }
  return value;
}

/** Reads the `exp` claim of a JWT without verifying it (only used for metadata). */
function readJwtExpiry(token: string): string | undefined {
  const payload = token.split('.')[1];
  if (payload === undefined) return undefined;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof decoded !== 'object' || decoded === null) return undefined;
    const exp = (decoded as { exp?: unknown }).exp;
    if (typeof exp !== 'number' || !Number.isFinite(exp)) return undefined;
    const date = new Date(exp * 1000);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  } catch {
    return undefined;
  }
}

function readStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const direct = (error as { status?: unknown }).status;
  if (typeof direct === 'number') return direct;
  const response = (error as { response?: { status?: unknown } }).response;
  return typeof response?.status === 'number' ? response.status : undefined;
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
  if (status === 429) {
    return new SocialMediumError(
      'rate-limit',
      `${context}: rate limited by Bluesky`,
      'bluesky',
      error,
    );
  }
  if (status === 401 || status === 403) {
    return new SocialMediumError('auth', `${context}: Bluesky rejected the session`, 'bluesky', error);
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return new SocialMediumError(
      'rejected',
      `${context}: Bluesky rejected the request`,
      'bluesky',
      error,
    );
  }
  if (status !== undefined && status >= 500) {
    return new SocialMediumError('transport', `${context}: Bluesky service error`, 'bluesky', error);
  }
  if (isNetworkError(error)) {
    return new SocialMediumError('transport', `${context}: could not reach Bluesky`, 'bluesky', error);
  }
  return new SocialMediumError(fallback, context, 'bluesky', error);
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

function toSessionData(session: Session): BlueskySessionData {
  const handle = session.meta?.handle?.trim();
  return {
    accessJwt: requiredMaterial(session, 'accessJwt'),
    refreshJwt: requiredMaterial(session, 'refreshJwt'),
    handle: handle !== undefined && handle !== '' ? handle : session.accountId,
    did: session.accountId,
    active: true,
  };
}

function countCodePoints(value: string): number {
  return Array.from(value).length;
}

/**
 * Creates a typed Bluesky client.
 *
 * @throws {@link SocialMediumError} synchronously when `service` is not a valid
 * http(s) URL.
 */
export function createBlueskyClient(options: BlueskyClientOptions = {}): BlueskyClient {
  const baseService = resolveService(options.service);
  const agentFactory = options.agentFactory ?? defaultAgentFactory;

  async function createAgent(service: string): Promise<BlueskyAgent> {
    return attempt(
      async () => agentFactory({ service }),
      'transport',
      'Could not create the Bluesky agent',
    );
  }

  async function resumeAgent(session: Session): Promise<BlueskyAgent> {
    assertBlueskySession(session);
    const service = resolveService(optionalMaterial(session, 'service') ?? baseService);
    const data = toSessionData(session);
    const agent = await createAgent(service);
    await attempt(
      async () => agent.resumeSession(data),
      'auth',
      'Could not resume the Bluesky session',
    );
    return agent;
  }

  return {
    platform: 'bluesky',
    capabilities: BLUESKY_CAPABILITIES,

    async login(credentials: Credentials): Promise<Session> {
      const identifier = readCredential(credentials, 'identifier');
      const password = readCredential(credentials, 'password');
      const service = resolveService(credentials.service ?? baseService);
      const agent = await createAgent(service);

      const result = await attempt(
        async () => agent.login({ identifier, password }),
        'auth',
        'Bluesky login failed',
      );
      const data = result.data;
      if (
        typeof data.accessJwt !== 'string' ||
        data.accessJwt === '' ||
        typeof data.refreshJwt !== 'string' ||
        data.refreshJwt === '' ||
        typeof data.did !== 'string' ||
        data.did === '' ||
        typeof data.handle !== 'string' ||
        data.handle === ''
      ) {
        throw new SocialMediumError(
          'verification',
          'Bluesky login returned an incomplete session',
          'bluesky',
        );
      }
      if (data.active === false) {
        throw new SocialMediumError('auth', 'Bluesky account is not active', 'bluesky');
      }

      const expiresAt = readJwtExpiry(data.accessJwt);
      return {
        platform: 'bluesky',
        accountId: data.did,
        material: {
          accessJwt: data.accessJwt,
          refreshJwt: data.refreshJwt,
          service,
        },
        ...(expiresAt === undefined ? {} : { expiresAt }),
        meta: { handle: data.handle },
      };
    },

    async verify(session: Session): Promise<Account> {
      const agent = await resumeAgent(session);
      const result = await attempt(
        async () => agent.getProfile({ actor: session.accountId }),
        'verification',
        'Could not verify the Bluesky account',
      );
      const profile = result.data;
      const accountId =
        typeof profile.did === 'string' && profile.did !== '' ? profile.did : session.accountId;
      return {
        accountId,
        ...(typeof profile.handle === 'string' && profile.handle !== ''
          ? { handle: profile.handle }
          : {}),
        ...(typeof profile.displayName === 'string' && profile.displayName !== ''
          ? { displayName: profile.displayName }
          : {}),
      };
    },

    async post(session: Session, input: PostInput): Promise<Receipt> {
      assertBlueskySession(session);
      if (input.scheduleAt !== undefined) {
        throw new SocialMediumError(
          'unsupported',
          'Bluesky does not support scheduled posts in this adapter',
          'bluesky',
        );
      }
      if (input.media !== undefined && input.media.length > 0) {
        throw new SocialMediumError(
          'unsupported',
          'Bluesky adapter currently supports text-only posts',
          'bluesky',
        );
      }
      const text = input.text?.trim() ?? '';
      if (text === '') {
        throw new SocialMediumError('rejected', 'Bluesky posts require text', 'bluesky');
      }
      if (countCodePoints(text) > 300) {
        throw new SocialMediumError(
          'rejected',
          'Bluesky posts cannot exceed 300 characters',
          'bluesky',
        );
      }

      const agent = await resumeAgent(session);
      const createdAt = new Date().toISOString();
      const result = await attempt(
        async () => agent.post({ text, createdAt }),
        'rejected',
        'Could not publish the Bluesky post',
      );

      const handle = session.meta?.handle?.trim() || session.accountId;
      const rkey = result.uri.split('/').pop() ?? result.uri;
      return {
        platform: 'bluesky',
        accountId: session.accountId,
        remoteId: result.uri,
        url: `https://bsky.app/profile/${handle}/post/${encodeURIComponent(rkey)}`,
        publishedAt: createdAt,
        raw: { uri: result.uri, cid: result.cid },
      };
    },
  };
}
