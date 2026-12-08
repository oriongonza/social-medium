/**
 * LinkedIn adapter for the social-medium {@link SocialClient} interface.
 *
 * The adapter talks to LinkedIn's official REST API over an injected `fetch`
 * function. It does not depend on a proprietary SDK, and no credentials or
 * tokens are ever logged. Tests inject a fake `fetch`, so the adapter needs no
 * network access.
 */
import { SocialMediumError } from '../../types.ts';
import type {
  Account,
  Credentials,
  PostInput,
  Receipt,
  Session,
  SocialClient,
} from '../../types.ts';

/** LinkedIn API version used when the caller does not provide one. */
export const DEFAULT_LINKEDIN_VERSION = '202601';

const PLATFORM = 'linkedin' as const;
const API_BASE = 'https://api.linkedin.com';
const USERINFO_URL = `${API_BASE}/v2/userinfo`;
const POSTS_URL = `${API_BASE}/rest/posts`;
const POST_URL_BASE = 'https://www.linkedin.com/feed/update/';
const RESTLI_PROTOCOL_VERSION = '2.0.0';

/** Credentials accepted by {@link createLinkedInClient}. */
export interface LinkedInCredentials {
  /** OAuth 2.0 access token with `openid`, `profile` and `w_member_social`. */
  readonly accessToken: string;
  /** Member author URN, e.g. `"urn:li:person:abc"`. */
  readonly authorUrn: string;
}

/** The request fields this adapter passes to an injected `fetch`. */
export interface LinkedInRequestInit {
  readonly method: 'GET' | 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** Minimal response surface used by this adapter. */
export interface LinkedInHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: {
    get(name: string): string | null;
  };
  text(): Promise<string>;
}

/** Injected transport; defaults to the runtime's global `fetch`. */
export type LinkedInFetch = (
  url: string,
  init: LinkedInRequestInit,
) => Promise<LinkedInHttpResponse>;

export interface LinkedInClientOptions {
  /** Test seam; defaults to `globalThis.fetch`. */
  readonly fetch?: LinkedInFetch;
  /** `LinkedIn-Version` header, e.g. `"202601"`. Defaults to {@link DEFAULT_LINKEDIN_VERSION}. */
  readonly version?: string;
}

export type LinkedInCapabilities = readonly ['login', 'verify', 'post'];

export interface LinkedInClient extends SocialClient {
  readonly platform: 'linkedin';
  readonly capabilities: LinkedInCapabilities;
}

const LINKEDIN_CAPABILITIES: LinkedInCapabilities = ['login', 'verify', 'post'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function resolveVersion(raw: string | undefined): string {
  const candidate = raw?.trim() || DEFAULT_LINKEDIN_VERSION;
  if (!/^\d{4}(0[1-9]|1[0-2])$/.test(candidate)) {
    throw new SocialMediumError(
      'rejected',
      'LinkedIn version must be a six-digit year-month such as "202601"',
      PLATFORM,
    );
  }
  return candidate;
}

function readCredential(credentials: Credentials, key: string): string {
  const value = credentials[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SocialMediumError('auth', `Missing LinkedIn credential: "${key}"`, PLATFORM);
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
    throw new SocialMediumError('auth', `LinkedIn session is missing "${key}"`, PLATFORM);
  }
  return value;
}

function assertLinkedInSession(session: Session): void {
  if (session.platform !== PLATFORM) {
    throw new SocialMediumError(
      'unsupported',
      `Session is for "${session.platform}", not "linkedin"`,
      PLATFORM,
    );
  }
  if (session.accountId.trim() === '') {
    throw new SocialMediumError('verification', 'LinkedIn session has no account id', PLATFORM);
  }
}

function statusError(status: number, context: string): SocialMediumError {
  if (status === 401 || status === 403) {
    return new SocialMediumError(
      'auth',
      `${context}: LinkedIn rejected the access token`,
      PLATFORM,
    );
  }
  if (status === 429) {
    return new SocialMediumError(
      'rate-limit',
      `${context}: LinkedIn rate limited the request`,
      PLATFORM,
    );
  }
  if (status >= 400 && status < 500) {
    return new SocialMediumError(
      'rejected',
      `${context}: LinkedIn rejected the request`,
      PLATFORM,
    );
  }
  return new SocialMediumError(
    'transport',
    `${context}: LinkedIn service error`,
    PLATFORM,
  );
}

async function request(
  fetchImpl: LinkedInFetch,
  url: string,
  init: LinkedInRequestInit,
  context: string,
): Promise<LinkedInHttpResponse> {
  let response: LinkedInHttpResponse;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    throw new SocialMediumError(
      'transport',
      `${context}: could not reach LinkedIn`,
      PLATFORM,
      error,
    );
  }
  if (!response.ok) throw statusError(response.status, context);
  return response;
}

async function readUserInfo(
  fetchImpl: LinkedInFetch,
  accessToken: string,
  context: string,
): Promise<Record<string, unknown>> {
  const response = await request(
    fetchImpl,
    USERINFO_URL,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
    context,
  );

  let body: unknown;
  try {
    body = JSON.parse(await response.text());
  } catch (error) {
    throw new SocialMediumError(
      'transport',
      `${context}: LinkedIn returned an invalid response`,
      PLATFORM,
      error,
    );
  }
  if (!isRecord(body)) {
    throw new SocialMediumError(
      'transport',
      `${context}: LinkedIn returned an invalid response`,
      PLATFORM,
    );
  }
  return body;
}

function requireSubject(userInfo: Record<string, unknown>, context: string): string {
  const subject = optionalString(userInfo.sub);
  if (subject === undefined) {
    throw new SocialMediumError(
      'verification',
      `${context}: LinkedIn did not return an account id`,
      PLATFORM,
    );
  }
  return subject;
}

function userHandle(userInfo: Record<string, unknown>): string | undefined {
  return optionalString(userInfo.name) ?? optionalString(userInfo.email);
}

async function readOptionalJson(
  response: LinkedInHttpResponse,
): Promise<Record<string, unknown> | undefined> {
  const raw = await response.text();
  if (raw.trim() === '') return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Creates a typed LinkedIn client.
 *
 * `login` validates the token against the OpenID Connect userinfo endpoint and
 * stores the token plus the member author URN in the session material.
 * `verify` repeats the userinfo read; `post` publishes a commentary post via
 * the versioned REST posts endpoint.
 *
 * @throws {@link SocialMediumError} synchronously when `version` is not a
 * six-digit year-month such as `"202601"`.
 */
export function createLinkedInClient(options: LinkedInClientOptions = {}): LinkedInClient {
  const version = resolveVersion(options.version);
  const fetchImpl = options.fetch ?? globalThis.fetch;

  async function login(credentials: Credentials): Promise<Session> {
    const accessToken = readCredential(credentials, 'accessToken');
    const authorUrn = readCredential(credentials, 'authorUrn');
    const context = 'LinkedIn login failed';
    const userInfo = await readUserInfo(fetchImpl, accessToken, context);
    const accountId = requireSubject(userInfo, context);
    const handle = userHandle(userInfo);
    return {
      platform: PLATFORM,
      accountId,
      material: { accessToken, authorUrn },
      ...(handle === undefined ? {} : { meta: { handle } }),
    };
  }

  async function verify(session: Session): Promise<Account> {
    assertLinkedInSession(session);
    const accessToken = requiredMaterial(session, 'accessToken');
    const context = 'Could not verify the LinkedIn account';
    const userInfo = await readUserInfo(fetchImpl, accessToken, context);
    const accountId = requireSubject(userInfo, context);
    const handle = userHandle(userInfo);
    return {
      accountId,
      ...(handle === undefined ? {} : { handle }),
    };
  }

  async function post(session: Session, input: PostInput): Promise<Receipt> {
    assertLinkedInSession(session);
    if (input.scheduleAt !== undefined) {
      throw new SocialMediumError(
        'unsupported',
        'LinkedIn does not support scheduled posts in this adapter',
        PLATFORM,
      );
    }
    if (input.media !== undefined && input.media.length > 0) {
      throw new SocialMediumError(
        'unsupported',
        'LinkedIn adapter currently supports text-only posts',
        PLATFORM,
      );
    }

    const text = input.text?.trim() ?? '';
    if (text === '') {
      throw new SocialMediumError('rejected', 'LinkedIn posts require text', PLATFORM);
    }

    const accessToken = requiredMaterial(session, 'accessToken');
    const authorUrn = requiredMaterial(session, 'authorUrn');
    const payload = {
      author: authorUrn,
      commentary: text,
      visibility: 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED' },
      lifecycleState: 'PUBLISHED',
    };

    const context = 'Could not publish the LinkedIn post';
    const response = await request(
      fetchImpl,
      POSTS_URL,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'LinkedIn-Version': version,
          'X-Restli-Protocol-Version': RESTLI_PROTOCOL_VERSION,
        },
        body: JSON.stringify(payload),
      },
      context,
    );

    const headerId = optionalString(response.headers.get('x-restli-id'));
    const body = await readOptionalJson(response);
    const remoteId = headerId ?? optionalString(body?.id);
    if (remoteId === undefined) {
      throw new SocialMediumError(
        'verification',
        'LinkedIn did not return a post id',
        PLATFORM,
      );
    }

    return {
      platform: PLATFORM,
      accountId: session.accountId,
      remoteId,
      url: `${POST_URL_BASE}${remoteId}`,
      publishedAt: new Date().toISOString(),
      raw: body ?? { id: remoteId },
    };
  }

  return {
    platform: PLATFORM,
    capabilities: LINKEDIN_CAPABILITIES,
    login,
    verify,
    post,
  };
}
