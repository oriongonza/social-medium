import { SocialMediumError } from '../../types.ts';
import type {
  Account,
  Capability,
  Credentials,
  Platform,
  PostInput,
  Receipt,
  Session,
  SocialClient,
} from '../../types.ts';

const PLATFORM: Platform = 'tiktok';
const CAPABILITIES: readonly Capability[] = [
  'login',
  'verify',
  'post',
  'upload',
  'media',
];
const DEFAULT_COMMAND = 'python3';
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_SCRIPT_PATH = Bun.fileURLToPath(
  new URL('../../../sidecars/tiktok/main.py', import.meta.url),
);

const ERROR_KINDS = [
  'auth',
  'verification',
  'rate-limit',
  'rejected',
  'unsupported',
  'transport',
] as const;

type SidecarErrorKind = (typeof ERROR_KINDS)[number];

export type TikTokSidecarSession = Readonly<{
  accountId: string;
  material: Readonly<Record<string, string>>;
}>;

export type TikTokSidecarMedia = Readonly<{
  path: string;
  mime: string;
  alt?: string;
}>;

export type TikTokSidecarPost = Readonly<{
  text?: string;
  media?: readonly TikTokSidecarMedia[];
}>;

export type TikTokSidecarRequest =
  | Readonly<{ action: 'login'; credentials: Credentials }>
  | Readonly<{ action: 'verify'; session: TikTokSidecarSession }>
  | Readonly<{
      action: 'post';
      session: TikTokSidecarSession;
      post: TikTokSidecarPost;
    }>;

/** Injected transport: receives one request and resolves one parsed JSON reply. */
export type TikTokRun = (request: TikTokSidecarRequest) => Promise<unknown>;

export interface TikTokClientOptions {
  /** Replace the sidecar transport (used by tests to avoid Python/network). */
  readonly run?: TikTokRun;
  /** Python executable. Defaults to `python3`. */
  readonly command?: string;
  /** Sidecar script. Defaults to `sidecars/tiktok/main.py` next to this module. */
  readonly scriptPath?: string;
  /** Hard timeout for one sidecar call. Defaults to 5 minutes. */
  readonly timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSidecarErrorKind(value: unknown): value is SidecarErrorKind {
  return (
    typeof value === 'string' &&
    (ERROR_KINDS as readonly string[]).includes(value)
  );
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') return undefined;
    result[key] = item;
  }
  return result;
}

function failure(
  response: unknown,
  fallbackKind: SidecarErrorKind,
): SocialMediumError {
  if (isRecord(response) && response.ok === false && isRecord(response.error)) {
    const kind = isSidecarErrorKind(response.error.kind)
      ? response.error.kind
      : fallbackKind;
    const message =
      nonEmptyString(response.error.message) ?? 'TikTok sidecar request failed';
    return new SocialMediumError(kind, message, PLATFORM);
  }
  return new SocialMediumError(
    'transport',
    'TikTok sidecar returned an invalid response',
    PLATFORM,
    response,
  );
}

function parseLogin(
  response: unknown,
): { accountId: string; material: Record<string, string> } {
  if (!isRecord(response) || response.ok !== true) {
    throw failure(response, 'auth');
  }
  if (!isRecord(response.session)) {
    throw new SocialMediumError(
      'transport',
      'TikTok sidecar login reply is missing a session',
      PLATFORM,
      response,
    );
  }
  const accountId = nonEmptyString(response.session.accountId);
  const material = stringRecord(response.session.material);
  if (!accountId || !material) {
    throw new SocialMediumError(
      'transport',
      'TikTok sidecar login session is malformed',
      PLATFORM,
      response,
    );
  }
  return { accountId, material };
}

function parseAccount(response: unknown): Account {
  if (!isRecord(response) || response.ok !== true) {
    throw failure(response, 'verification');
  }
  if (!isRecord(response.account)) {
    throw new SocialMediumError(
      'transport',
      'TikTok sidecar verify reply is missing an account',
      PLATFORM,
      response,
    );
  }
  const accountId = nonEmptyString(response.account.accountId);
  if (!accountId) {
    throw new SocialMediumError(
      'transport',
      'TikTok sidecar account is missing accountId',
      PLATFORM,
      response,
    );
  }
  const handle = nonEmptyString(response.account.handle);
  const displayName = nonEmptyString(response.account.displayName);
  return {
    accountId,
    ...(handle === undefined ? {} : { handle }),
    ...(displayName === undefined ? {} : { displayName }),
  };
}

function parseReceipt(response: unknown, accountId: string): Receipt {
  if (!isRecord(response) || response.ok !== true) {
    throw failure(response, 'rejected');
  }
  if (!isRecord(response.receipt)) {
    throw new SocialMediumError(
      'transport',
      'TikTok sidecar post reply is missing a receipt',
      PLATFORM,
      response,
    );
  }
  const remoteId = nonEmptyString(response.receipt.remoteId);
  const publishedAt = nonEmptyString(response.receipt.publishedAt);
  if (!remoteId || !publishedAt) {
    throw new SocialMediumError(
      'transport',
      'TikTok sidecar receipt is malformed',
      PLATFORM,
      response,
    );
  }
  const url = nonEmptyString(response.receipt.url);
  return {
    platform: PLATFORM,
    accountId,
    remoteId,
    ...(url === undefined ? {} : { url }),
    publishedAt,
    raw: response.receipt,
  };
}

function sessionPayload(session: Session): TikTokSidecarSession {
  if (session.platform !== PLATFORM) {
    throw new SocialMediumError(
      'verification',
      `expected a ${PLATFORM} session, got ${session.platform}`,
      PLATFORM,
    );
  }
  return { accountId: session.accountId, material: { ...session.material } };
}

function postPayload(input: PostInput): TikTokSidecarPost {
  const media = input.media?.map((item) => ({
    path: item.path,
    mime: item.mime,
    ...(item.alt === undefined ? {} : { alt: item.alt }),
  }));
  return {
    ...(input.text === undefined ? {} : { text: input.text }),
    ...(media === undefined ? {} : { media }),
  };
}

function lastNonEmptyLine(stdout: string): string | undefined {
  const lines = stdout.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (line) return line;
  }
  return undefined;
}

function spawnRun(options: {
  readonly command: string;
  readonly scriptPath: string;
  readonly timeoutMs: number;
}): TikTokRun {
  return async (request) => {
    let process: Bun.Subprocess<'pipe', 'pipe', 'pipe'>;
    try {
      const signal =
        options.timeoutMs > 0 ? AbortSignal.timeout(options.timeoutMs) : undefined;
      process = Bun.spawn([options.command, options.scriptPath], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      throw new SocialMediumError(
        'transport',
        'failed to start the TikTok sidecar',
        PLATFORM,
        error,
      );
    }

    try {
      process.stdin.write(`${JSON.stringify(request)}\n`);
      process.stdin.end();
    } catch (error) {
      process.kill();
      throw new SocialMediumError(
        'transport',
        'failed to write to the TikTok sidecar',
        PLATFORM,
        error,
      );
    }

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);

    if (exitCode !== 0) {
      throw new SocialMediumError(
        'transport',
        `TikTok sidecar exited with code ${exitCode}`,
        PLATFORM,
        stderr.slice(0, 500),
      );
    }

    const line = lastNonEmptyLine(stdout);
    if (line === undefined) {
      throw new SocialMediumError(
        'transport',
        'TikTok sidecar produced no response',
        PLATFORM,
      );
    }
    try {
      return JSON.parse(line) as unknown;
    } catch (error) {
      throw new SocialMediumError(
        'transport',
        'TikTok sidecar returned invalid JSON',
        PLATFORM,
        error,
      );
    }
  };
}

/**
 * Create the TikTok adapter.
 *
 * By default each call spawns `python3 sidecars/tiktok/main.py` and exchanges
 * one JSON line over stdin/stdout. Pass `run` to inject a different transport.
 *
 * TikTok only accepts one video per post, therefore `post` requires exactly one
 * `video/*` media item and a non-empty description.
 */
export function createTikTokClient(
  options: TikTokClientOptions = {},
): SocialClient {
  const run =
    options.run ??
    spawnRun({
      command: options.command ?? DEFAULT_COMMAND,
      scriptPath: options.scriptPath ?? DEFAULT_SCRIPT_PATH,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });

  return {
    platform: PLATFORM,
    capabilities: CAPABILITIES,

    async login(credentials: Credentials): Promise<Session> {
      const response = await run({ action: 'login', credentials });
      const { accountId, material } = parseLogin(response);
      return { platform: PLATFORM, accountId, material };
    },

    async verify(session: Session): Promise<Account> {
      const response = await run({
        action: 'verify',
        session: sessionPayload(session),
      });
      return parseAccount(response);
    },

    async post(session: Session, input: PostInput): Promise<Receipt> {
      const payload = sessionPayload(session);
      if (!input.text?.trim()) {
        throw new SocialMediumError(
          'rejected',
          'TikTok posts require a non-empty description',
          PLATFORM,
        );
      }
      if (!input.media || input.media.length !== 1) {
        throw new SocialMediumError(
          'unsupported',
          'TikTok posts require exactly one video',
          PLATFORM,
        );
      }
      const video = input.media[0];
      if (!video.mime.startsWith('video/')) {
        throw new SocialMediumError(
          'unsupported',
          'TikTok posts require a video/* media item',
          PLATFORM,
        );
      }
      const response = await run({
        action: 'post',
        session: payload,
        post: postPayload(input),
      });
      return parseReceipt(response, payload.accountId);
    },
  };
}
