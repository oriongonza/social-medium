/**
 * Facebook Page adapter for the social-medium {@link SocialClient} interface.
 *
 * The adapter talks to Meta's official Graph API over an injected `fetch`
 * function. No SDK is required, and no credentials or tokens are ever logged.
 * Tests inject a fake `fetch`, so the adapter needs no network access.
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

/** Graph API version used when the caller does not provide one. */
export const DEFAULT_FACEBOOK_API_VERSION = 'v23.0';

const PLATFORM = 'facebook' as const;
const GRAPH_API_BASE = 'https://graph.facebook.com';
const FACEBOOK_POST_BASE = 'https://www.facebook.com/';

/** Credentials accepted by {@link createFacebookClient}. */
export interface FacebookCredentials {
  /** Page access token with the `pages_manage_posts` permission. */
  readonly accessToken: string;
  /** Numeric id of the Facebook Page to publish as. */
  readonly pageId: string;
}

/** The request fields this adapter passes to an injected `fetch`. */
export interface FacebookRequestInit {
  readonly method: 'GET' | 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** Minimal response surface used by this adapter. */
export interface FacebookHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

/** Injected transport; defaults to the runtime's global `fetch`. */
export type FacebookFetch = (
  url: string,
  init: FacebookRequestInit,
) => Promise<FacebookHttpResponse>;

export interface FacebookClientOptions {
  /** Test seam; defaults to `globalThis.fetch`. */
  readonly fetch?: FacebookFetch;
  /** Graph API version, e.g. `"v23.0"` or `"23.0"`. Defaults to {@link DEFAULT_FACEBOOK_API_VERSION}. */
  readonly apiVersion?: string;
}

export type FacebookCapabilities = readonly ['login', 'verify', 'post'];

export interface FacebookClient extends SocialClient {
  readonly platform: 'facebook';
  readonly capabilities: FacebookCapabilities;
}

const FACEBOOK_CAPABILITIES: FacebookCapabilities = ['login', 'verify', 'post'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function resolveApiVersion(raw: string | undefined): string {
  const candidate = raw?.trim() || DEFAULT_FACEBOOK_API_VERSION;
  const match = /^v?(\d{1,3})\.(\d{1,2})$/.exec(candidate);
  if (match === null) {
    throw new SocialMediumError(
      'rejected',
      'Facebook apiVersion must look like "v23.0"',
      PLATFORM,
    );
  }
  return `v${match[1]}.${match[2]}`;
}

function readCredential(credentials: Credentials, key: string): string {
  const value = credentials[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SocialMediumError('auth', `Missing Facebook credential: "${key}"`, PLATFORM);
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
    throw new SocialMediumError('auth', `Facebook session is missing "${key}"`, PLATFORM);
  }
  return value;
}

function assertFacebookSession(session: Session): void {
  if (session.platform !== PLATFORM) {
    throw new SocialMediumError(
      'unsupported',
      `Session is for "${session.platform}", not "facebook"`,
      PLATFORM,
    );
  }
  if (session.accountId.trim() === '') {
    throw new SocialMediumError('verification', 'Facebook session has no account id', PLATFORM);
  }
}

function sessionPageId(session: Session): string {
  return optionalMaterial(session, 'pageId') ?? session.accountId;
}

function statusError(status: number, context: string): SocialMediumError {
  if (status === 401 || status === 403) {
    return new SocialMediumError(
      'auth',
      `${context}: Facebook rejected the access token`,
      PLATFORM,
    );
  }
  if (status === 429) {
    return new SocialMediumError(
      'rate-limit',
      `${context}: Facebook rate limited the request`,
      PLATFORM,
    );
  }
  if (status >= 400 && status < 500) {
    return new SocialMediumError(
      'rejected',
      `${context}: Facebook rejected the request`,
      PLATFORM,
    );
  }
  return new SocialMediumError(
    'transport',
    `${context}: Facebook service error`,
    PLATFORM,
  );
}

async function request(
  fetchImpl: FacebookFetch,
  url: string,
  init: FacebookRequestInit,
  context: string,
): Promise<FacebookHttpResponse> {
  let response: FacebookHttpResponse;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    throw new SocialMediumError(
      'transport',
      `${context}: could not reach Facebook`,
      PLATFORM,
      error,
    );
  }
  if (!response.ok) throw statusError(response.status, context);
  return response;
}

async function readJsonBody(
  response: FacebookHttpResponse,
  context: string,
): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new SocialMediumError(
      'transport',
      `${context}: Facebook returned an invalid response`,
      PLATFORM,
      error,
    );
  }
  if (!isRecord(body)) {
    throw new SocialMediumError(
      'transport',
      `${context}: Facebook returned an invalid response`,
      PLATFORM,
    );
  }
  return body;
}

async function fetchPage(
  fetchImpl: FacebookFetch,
  apiVersion: string,
  pageId: string,
  accessToken: string,
  context: string,
): Promise<Record<string, unknown>> {
  const url = `${GRAPH_API_BASE}/${apiVersion}/${encodeURIComponent(pageId)}?fields=id,name`;
  const response = await request(
    fetchImpl,
    url,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
    context,
  );
  return readJsonBody(response, context);
}

function pageHandle(page: Record<string, unknown>): string | undefined {
  return optionalString(page.name);
}

/**
 * Creates a typed Facebook Page client.
 *
 * `login` validates the Page token with a Graph API read of the Page, then
 * stores the token and Page id in the session material. `verify` repeats that
 * read; `post` publishes a text (optionally link) post to the Page feed.
 *
 * @throws {@link SocialMediumError} synchronously when `apiVersion` is not a
 * Graph API version string such as `"v23.0"`.
 */
export function createFacebookClient(options: FacebookClientOptions = {}): FacebookClient {
  const apiVersion = resolveApiVersion(options.apiVersion);
  const fetchImpl = options.fetch ?? globalThis.fetch;

  async function login(credentials: Credentials): Promise<Session> {
    const accessToken = readCredential(credentials, 'accessToken');
    const pageId = readCredential(credentials, 'pageId');
    const context = 'Facebook login failed';
    const page = await fetchPage(fetchImpl, apiVersion, pageId, accessToken, context);
    const handle = pageHandle(page);
    return {
      platform: PLATFORM,
      accountId: pageId,
      material: { accessToken, pageId },
      ...(handle === undefined ? {} : { meta: { handle } }),
    };
  }

  async function verify(session: Session): Promise<Account> {
    assertFacebookSession(session);
    const accessToken = requiredMaterial(session, 'accessToken');
    const pageId = sessionPageId(session);
    const page = await fetchPage(
      fetchImpl,
      apiVersion,
      pageId,
      accessToken,
      'Could not verify the Facebook page',
    );
    const handle = pageHandle(page);
    return {
      accountId: pageId,
      ...(handle === undefined ? {} : { handle }),
    };
  }

  async function post(session: Session, input: PostInput): Promise<Receipt> {
    assertFacebookSession(session);
    if (input.scheduleAt !== undefined) {
      throw new SocialMediumError(
        'unsupported',
        'Facebook does not support scheduled posts in this adapter',
        PLATFORM,
      );
    }
    if (input.media !== undefined && input.media.length > 0) {
      throw new SocialMediumError(
        'unsupported',
        'Facebook adapter currently supports text-only posts',
        PLATFORM,
      );
    }

    const text = input.text?.trim() ?? '';
    if (text === '') {
      throw new SocialMediumError('rejected', 'Facebook posts require text', PLATFORM);
    }

    const accessToken = requiredMaterial(session, 'accessToken');
    const pageId = sessionPageId(session);
    const link = input.options?.link?.trim();
    const payload: Record<string, string> = { message: text };
    if (link !== undefined && link !== '') payload.link = link;

    const context = 'Could not publish the Facebook post';
    const url = `${GRAPH_API_BASE}/${apiVersion}/${encodeURIComponent(pageId)}/feed`;
    const response = await request(
      fetchImpl,
      url,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      },
      context,
    );
    const body = await readJsonBody(response, context);
    const remoteId = optionalString(body.id);
    if (remoteId === undefined) {
      throw new SocialMediumError(
        'verification',
        'Facebook did not return a post id',
        PLATFORM,
      );
    }

    return {
      platform: PLATFORM,
      accountId: session.accountId,
      remoteId,
      url: `${FACEBOOK_POST_BASE}${remoteId}`,
      publishedAt: new Date().toISOString(),
      raw: body,
    };
  }

  return {
    platform: PLATFORM,
    capabilities: FACEBOOK_CAPABILITIES,
    login,
    verify,
    post,
  };
}
