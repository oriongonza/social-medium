/**
 * Pinterest adapter for the social-medium {@link SocialClient} interface.
 *
 * The adapter talks to Pinterest's v5 REST API over `fetch`. Pass a `fetch`
 * implementation to run it against a fake in tests; the default uses the
 * global `fetch`. Access tokens live in session material and are never logged.
 *
 * Pinterest has no text-only pins: `post` requires `options.imageUrl`, and can
 * attach an optional `options.link`. Local media upload is not implemented.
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

const PLATFORM = 'pinterest' as const;
const CAPABILITIES = ['login', 'verify', 'post'] as const;
const API_ROOT = 'https://api.pinterest.com/v5';
const USER_ACCOUNT_URL = `${API_ROOT}/user_account`;
const PINS_URL = `${API_ROOT}/pins`;
const PIN_URL_PREFIX = 'https://www.pinterest.com/pin/';
const MAX_TITLE_LENGTH = 100;
const MAX_DESCRIPTION_LENGTH = 800;

/** Minimal request shape the adapter needs from `fetch`. */
export interface PinterestRequestInit {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** Minimal response shape the adapter reads; a real `Response` satisfies it. */
export interface PinterestResponse {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

export type PinterestFetch = (
  url: string,
  init?: PinterestRequestInit,
) => Promise<PinterestResponse>;

/** Credentials accepted by {@link createPinterestClient}. */
export type PinterestCredentials = Readonly<{
  accessToken: string;
  boardId: string;
}>;

export interface PinterestClientOptions {
  /** Test seam; defaults to the global `fetch`. */
  readonly fetch?: PinterestFetch;
}

export type PinterestCapabilities = readonly ['login', 'verify', 'post'];

export interface PinterestClient extends SocialClient {
  readonly platform: 'pinterest';
  readonly capabilities: PinterestCapabilities;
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
      `Missing Pinterest credential: "${key}"`,
      PLATFORM,
    );
  }
  return value;
}

function readMaterial(session: Session, key: string): string {
  const value = session.material[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SocialMediumError('auth', `Pinterest session is missing "${key}"`, PLATFORM);
  }
  return value;
}

function assertPinterestSession(session: Session): void {
  if (session.platform !== PLATFORM) {
    throw new SocialMediumError(
      'unsupported',
      `Session is for "${session.platform}", not "pinterest"`,
      PLATFORM,
    );
  }
}

function authHeaders(accessToken: string, json = false): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  };
}

/** Reads a human-readable API detail without ever echoing the access token. */
function apiMessage(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  for (const key of ['message', 'error_description', 'error'] as const) {
    const value = nonEmpty(payload[key]);
    if (value !== undefined) return truncate(value, 300);
  }
  return undefined;
}

function statusError(
  status: number,
  payload: unknown,
  context: string,
): SocialMediumError {
  const detail = apiMessage(payload);
  const suffix = detail === undefined ? '' : `: ${detail}`;
  if (status === 401 || status === 403) {
    return new SocialMediumError(
      'auth',
      `${context} was not authorized by Pinterest (${status})${suffix}`,
      PLATFORM,
    );
  }
  if (status === 429) {
    return new SocialMediumError(
      'rate-limit',
      `${context} was rate limited by Pinterest${suffix}`,
      PLATFORM,
    );
  }
  if (status >= 500) {
    return new SocialMediumError(
      'transport',
      `${context} hit a Pinterest service error (${status})${suffix}`,
      PLATFORM,
    );
  }
  return new SocialMediumError(
    'rejected',
    `${context} was rejected by Pinterest (${status})${suffix}`,
    PLATFORM,
  );
}

type ParsedBody = Readonly<{ parsed: true; value: unknown }> | Readonly<{ parsed: false }>;

function parseJson(text: string): ParsedBody {
  try {
    return { parsed: true, value: JSON.parse(text) as unknown };
  } catch {
    return { parsed: false };
  }
}

async function requestJson(
  fetchImpl: PinterestFetch,
  url: string,
  init: PinterestRequestInit,
  context: string,
): Promise<unknown> {
  let response: PinterestResponse;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    throw new SocialMediumError(
      'transport',
      `${context} could not reach Pinterest`,
      PLATFORM,
      error,
    );
  }

  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw new SocialMediumError(
      'transport',
      `${context} returned an unreadable Pinterest response`,
      PLATFORM,
      error,
    );
  }

  const body = text.trim() === '' ? { parsed: false as const } : parseJson(text);
  if (!response.ok) {
    throw statusError(response.status, body.parsed ? body.value : undefined, context);
  }
  if (!body.parsed) {
    throw new SocialMediumError(
      'transport',
      `${context} returned an invalid JSON response`,
      PLATFORM,
    );
  }
  return body.value;
}

function accountFromPayload(payload: unknown): Account {
  if (!isRecord(payload)) {
    throw new SocialMediumError(
      'transport',
      'Pinterest user_account returned an invalid account',
      PLATFORM,
    );
  }
  const username = nonEmpty(payload.username);
  const id = nonEmpty(payload.id);
  const accountId = username ?? id;
  if (accountId === undefined) {
    throw new SocialMediumError(
      'transport',
      'Pinterest user_account response has no username or id',
      PLATFORM,
    );
  }
  return {
    accountId,
    handle: username ?? accountId,
  };
}

async function fetchAccount(
  fetchImpl: PinterestFetch,
  accessToken: string,
  context: string,
): Promise<Account> {
  const payload = await requestJson(
    fetchImpl,
    USER_ACCOUNT_URL,
    { method: 'GET', headers: authHeaders(accessToken) },
    context,
  );
  return accountFromPayload(payload);
}

function titleFromText(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? '';
  return firstLine === '' ? 'Untitled' : firstLine;
}

/**
 * Creates a typed Pinterest client.
 *
 * `login` validates the access token with `GET /v5/user_account` so the
 * returned session carries a real account id; `verify` performs the same read
 * on demand.
 */
export function createPinterestClient(
  options: PinterestClientOptions = {},
): PinterestClient {
  const fetchImpl: PinterestFetch =
    options.fetch ??
    ((url, init) => fetch(url, init));

  return {
    platform: PLATFORM,
    capabilities: CAPABILITIES,

    async login(credentials: Credentials): Promise<Session> {
      const accessToken = readCredential(credentials, 'accessToken');
      const boardId = readCredential(credentials, 'boardId');
      const account = await fetchAccount(fetchImpl, accessToken, 'Pinterest login');

      return {
        platform: PLATFORM,
        accountId: account.accountId,
        material: { accessToken, boardId },
        meta: {
          handle: account.handle ?? account.accountId,
        },
      };
    },

    async verify(session: Session): Promise<Account> {
      assertPinterestSession(session);
      const accessToken = readMaterial(session, 'accessToken');
      return fetchAccount(fetchImpl, accessToken, 'Pinterest verification');
    },

    async post(session: Session, input: PostInput): Promise<Receipt> {
      assertPinterestSession(session);
      if (input.scheduleAt !== undefined) {
        throw new SocialMediumError(
          'unsupported',
          'Pinterest does not support scheduled pins in this adapter',
          PLATFORM,
        );
      }
      if (input.media !== undefined && input.media.length > 0) {
        throw new SocialMediumError(
          'unsupported',
          'Pinterest accepts images by URL; local media uploads are not implemented',
          PLATFORM,
        );
      }

      const imageUrl = nonEmpty(input.options?.imageUrl);
      if (imageUrl === undefined) {
        throw new SocialMediumError(
          'unsupported',
          'Pinterest posts require options.imageUrl; text-only pins are not supported',
          PLATFORM,
        );
      }

      const accessToken = readMaterial(session, 'accessToken');
      const boardId = readMaterial(session, 'boardId');
      const link = nonEmpty(input.options?.link);
      const text = input.text ?? '';
      const title = truncate(titleFromText(text), MAX_TITLE_LENGTH);
      const description = truncate(text.trim(), MAX_DESCRIPTION_LENGTH);

      const body: Record<string, unknown> = {
        board_id: boardId,
        title,
        description,
        media_source: {
          source_type: 'image_url',
          url: imageUrl,
        },
        ...(link === undefined ? {} : { link }),
      };

      const payload = await requestJson(
        fetchImpl,
        PINS_URL,
        {
          method: 'POST',
          headers: authHeaders(accessToken, true),
          body: JSON.stringify(body),
        },
        'Pinterest pin creation',
      );

      if (!isRecord(payload)) {
        throw new SocialMediumError(
          'transport',
          'Pinterest pin creation returned an invalid response',
          PLATFORM,
        );
      }
      const remoteId = nonEmpty(payload.id);
      if (remoteId === undefined) {
        throw new SocialMediumError(
          'transport',
          'Pinterest pin creation returned no pin id',
          PLATFORM,
        );
      }
      const url =
        nonEmpty(payload.url) ??
        `${PIN_URL_PREFIX}${encodeURIComponent(remoteId)}/`;
      const createdAt = nonEmpty(payload.created_at);

      return {
        platform: PLATFORM,
        accountId: session.accountId,
        remoteId,
        url,
        publishedAt: createdAt ?? new Date().toISOString(),
        raw: payload,
      };
    },
  };
}
