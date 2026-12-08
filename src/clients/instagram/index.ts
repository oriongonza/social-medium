import { fileURLToPath } from 'node:url';

import {
  SocialMediumError,
  type Account,
  type Capability,
  type Credentials,
  type PostInput,
  type Receipt,
  type Session,
  type SocialClient,
} from '../../types.ts';

/**
 * Instagram adapter backed by a small Python JSON-lines sidecar wrapping
 * `instagrapi`.
 *
 * The sidecar keeps the unofficial Instagram client out of the TypeScript
 * process, while this wrapper owns validation, protocol framing and typed
 * failures. Credentials and session material are only ever sent over the
 * sidecar's stdin; they are never logged.
 */

export const INSTAGRAM_PLATFORM = 'instagram' as const;

/** Session shape exchanged with the sidecar (mirrors `Session`). */
export type InstagramSessionPayload = Readonly<{
  accountId: string;
  material: Readonly<Record<string, string>>;
}>;

export type InstagramMedia = Readonly<{
  path: string;
  mime: string;
  alt?: string;
}>;

export type InstagramRequest =
  | Readonly<{ op: 'login'; credentials: Credentials }>
  | Readonly<{ op: 'verify'; session: InstagramSessionPayload }>
  | Readonly<{
      op: 'post';
      session: InstagramSessionPayload;
      input: Readonly<{ text: string; media: readonly InstagramMedia[] }>;
    }>;

export type InstagramSuccessResponse = Readonly<{ ok: true }> &
  Readonly<Record<string, unknown>>;

export type InstagramErrorResponse = Readonly<{
  ok: false;
  error?: Readonly<{ kind?: unknown; message?: unknown }>;
}>;

export type InstagramResponse = InstagramSuccessResponse | InstagramErrorResponse;

/** One sidecar exchange. Tests inject a fake; production spawns Python. */
export type InstagramRun = (
  request: InstagramRequest,
) => Promise<InstagramResponse>;

export type InstagramClientOptions = Readonly<{
  /** Replace the sidecar transport (tests use this). */
  run?: InstagramRun;
  /** Python executable, default `python3`. */
  python?: string;
  /** Sidecar script path, default `sidecars/instagram/main.py`. */
  script?: string;
  /** Per-request sidecar timeout, default 120 seconds. */
  timeoutMs?: number;
}>;

const DEFAULT_SCRIPT_PATH = fileURLToPath(
  new URL('../../../sidecars/instagram/main.py', import.meta.url),
);

const ERROR_KINDS = [
  'auth',
  'verification',
  'rate-limit',
  'unsupported',
  'transport',
  'rejected',
] as const;

type ErrorContext = 'login' | 'verify' | 'post';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function isErrorKind(value: unknown): value is SocialMediumError['kind'] {
  return (
    typeof value === 'string' &&
    (ERROR_KINDS as readonly string[]).includes(value)
  );
}

function isInstagramResponse(value: unknown): value is InstagramResponse {
  return isRecord(value) && typeof value.ok === 'boolean';
}

function malformed(detail: string): SocialMediumError {
  return new SocialMediumError(
    'transport',
    `Instagram sidecar returned ${detail}`,
    INSTAGRAM_PLATFORM,
  );
}

function failure(
  response: InstagramErrorResponse,
  context: ErrorContext,
): SocialMediumError {  const payload = isRecord(response.error) ? response.error : {};
  const rawKind = isErrorKind(payload.kind) ? payload.kind : 'transport';
  // A rejected verify means the stored session is no longer usable.
  const kind: SocialMediumError['kind'] =
    context === 'verify' && (rawKind === 'auth' || rawKind === 'verification')
      ? 'verification'
      : rawKind;
  const message =
    nonEmptyString(payload.message) ?? `Instagram ${context} failed`;
  return new SocialMediumError(kind, message, INSTAGRAM_PLATFORM);
}

async function callSidecar(
  run: InstagramRun,
  request: InstagramRequest,
): Promise<InstagramResponse> {
  try {
    return await run(request);
  } catch (error) {
    if (error instanceof SocialMediumError) throw error;
    throw new SocialMediumError(
      'transport',
      'Instagram sidecar request failed',
      INSTAGRAM_PLATFORM,
      error,
    );
  }
}

function toSession(payload: unknown): Session {
  if (!isRecord(payload)) throw malformed('an invalid session payload');
  const accountId = nonEmptyString(payload.accountId);
  if (!accountId) throw malformed('a session without an account id');
  if (!isRecord(payload.material)) {
    throw malformed('a session without material');
  }
  const material: Record<string, string> = {};
  for (const [key, value] of Object.entries(payload.material)) {
    if (typeof value !== 'string') {
      throw malformed('a session with non-string material');
    }
    material[key] = value;
  }
  return {
    platform: INSTAGRAM_PLATFORM,
    accountId,
    material,
  };
}

function toSessionPayload(session: Session): InstagramSessionPayload {
  if (session.platform !== INSTAGRAM_PLATFORM) {
    throw new SocialMediumError(
      'rejected',
      `expected an instagram session, received ${session.platform}`,
      INSTAGRAM_PLATFORM,
    );
  }
  return {
    accountId: session.accountId,
    material: { ...session.material },
  };
}

function toAccount(payload: unknown, fallbackAccountId: string): Account {
  if (!isRecord(payload)) throw malformed('an invalid account payload');
  const accountId = nonEmptyString(payload.accountId) ?? fallbackAccountId;
  if (!accountId) throw malformed('an account without an account id');
  const handle = nonEmptyString(payload.handle);
  return handle ? { accountId, handle } : { accountId };
}

function toReceipt(
  payload: unknown,
  session: Session,
): Receipt {
  if (!isRecord(payload)) throw malformed('an invalid receipt payload');
  const remoteId = nonEmptyString(payload.remoteId);
  if (!remoteId) throw malformed('a receipt without a remote id');
  const publishedAt = nonEmptyString(payload.publishedAt);
  if (!publishedAt) throw malformed('a receipt without a publishedAt');
  const url = nonEmptyString(payload.url);
  return {
    platform: INSTAGRAM_PLATFORM,
    accountId: session.accountId,
    remoteId,
    ...(url === undefined ? {} : { url }),
    publishedAt,
  };
}

function parseSidecarResponse(stdout: string): InstagramResponse {
  const line = stdout
    .split(/\r?\n/)
    .find((candidate) => candidate.trim() !== '');
  if (line === undefined) throw malformed('an empty response');
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (cause) {
    throw new SocialMediumError(
      'transport',
      'Instagram sidecar returned invalid JSON',
      INSTAGRAM_PLATFORM,
      cause,
    );
  }
  if (!isInstagramResponse(parsed)) throw malformed('a malformed response');
  return parsed;
}

function spawnRun(options: InstagramClientOptions): InstagramRun {
  const python = options.python ?? 'python3';
  const script = options.script ?? DEFAULT_SCRIPT_PATH;
  const timeoutMs = options.timeoutMs ?? 120_000;

  return async (request) => {
    let proc: Bun.PipedSubprocess;
    try {
      proc = Bun.spawn([python, script], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        // Keep creds out of argv/env; only the JSON line on stdin carries them.
        env: { ...Bun.env, PYTHONUNBUFFERED: '1' },
      });
    } catch (cause) {
      throw new SocialMediumError(
        'transport',
        'could not start the Instagram sidecar',
        INSTAGRAM_PLATFORM,
        cause,
      );
    }

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);

    try {
      proc.stdin.write(`${JSON.stringify(request)}\n`);
      await proc.stdin.end();
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (timedOut) {
        throw new SocialMediumError(
          'transport',
          `Instagram sidecar timed out after ${timeoutMs}ms`,
          INSTAGRAM_PLATFORM,
        );
      }
      if (exitCode !== 0) {
        throw new SocialMediumError(
          'transport',
          `Instagram sidecar exited with code ${exitCode}`,
          INSTAGRAM_PLATFORM,
          // Diagnostics only; requests (and credentials) are never included.
          stderr.trim().slice(0, 500) || undefined,
        );
      }
      return parseSidecarResponse(stdout);
    } catch (error) {
      if (error instanceof SocialMediumError) throw error;
      throw new SocialMediumError(
        'transport',
        'Instagram sidecar transport failed',
        INSTAGRAM_PLATFORM,
        error,
      );
    } finally {
      clearTimeout(timer);
      if (proc.exitCode === null) proc.kill();
    }
  };
}

export function createInstagramClient(
  options: InstagramClientOptions = {},
): SocialClient {
  const run = options.run ?? spawnRun(options);
  const capabilities: readonly Capability[] = [
    'login',
    'verify',
    'post',
    'media',
  ];

  return {
    platform: INSTAGRAM_PLATFORM,
    capabilities,

    async login(credentials: Credentials): Promise<Session> {
      const username = nonEmptyString(credentials.username);
      const hasStoredSession = [
        'session',
        'sessionFile',
        'settings',
        'cookies',
        'cookieFile',
      ].some((key) => nonEmptyString(credentials[key]) !== undefined);

      if (!username && !hasStoredSession) {
        throw new SocialMediumError(
          'auth',
          'Instagram login requires a username/password pair or a session/cookies file',
          INSTAGRAM_PLATFORM,
        );
      }
      if (username && !nonEmptyString(credentials.password) && !hasStoredSession) {
        throw new SocialMediumError(
          'auth',
          'Instagram login requires a password, a session file, or a cookies file',
          INSTAGRAM_PLATFORM,
        );
      }

      const response = await callSidecar(run, { op: 'login', credentials });
      if (!response.ok) throw failure(response, 'login');
      return toSession(response.session);
    },

    async verify(session: Session): Promise<Account> {
      const payload = toSessionPayload(session);
      const response = await callSidecar(run, { op: 'verify', session: payload });
      if (!response.ok) throw failure(response, 'verify');
      return toAccount(response.account, session.accountId);
    },

    async post(session: Session, input: PostInput): Promise<Receipt> {
      const payload = toSessionPayload(session);
      if (input.scheduleAt !== undefined) {
        throw new SocialMediumError(
          'unsupported',
          'scheduled Instagram posts are not supported',
          INSTAGRAM_PLATFORM,
        );
      }
      const media = input.media ?? [];
      if (media.length === 0) {
        throw new SocialMediumError(
          'unsupported',
          'Instagram posts require at least one media item',
          INSTAGRAM_PLATFORM,
        );
      }
      const normalized: InstagramMedia[] = media.map((item, index) => {
        const path = nonEmptyString(item.path);
        if (!path) {
          throw new SocialMediumError(
            'rejected',
            `media item ${index} is missing a path`,
            INSTAGRAM_PLATFORM,
          );
        }
        const mime = nonEmptyString(item.mime);
        if (!mime) {
          throw new SocialMediumError(
            'rejected',
            `media item ${index} is missing a mime type`,
            INSTAGRAM_PLATFORM,
          );
        }
        return item.alt === undefined
          ? { path, mime }
          : { path, mime, alt: item.alt };
      });

      const response = await callSidecar(run, {
        op: 'post',
        session: payload,
        input: { text: input.text ?? '', media: normalized },
      });
      if (!response.ok) throw failure(response, 'post');
      return toReceipt(response.receipt, session);
    },
  };
}
