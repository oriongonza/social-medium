import { SocialMediumError } from '../../types.ts';
import { createThreadsGraphRun } from './graph.ts';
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

const PLATFORM: Platform = 'threads';
const CAPABILITIES: readonly Capability[] = ['login', 'verify', 'post', 'media'];
const DEFAULT_COMMAND = 'python3';
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_SCRIPT_PATH = Bun.fileURLToPath(
  new URL('../../../sidecars/threads/main.py', import.meta.url),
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

export type ThreadsSidecarSession = Readonly<{
  accountId: string;
  material: Readonly<Record<string, string>>;
}>;

export type ThreadsSidecarMedia = Readonly<{
  path: string;
  mime: string;
  alt?: string;
}>;

export type ThreadsSidecarPost = Readonly<{
  text?: string;
  media?: readonly ThreadsSidecarMedia[];
}>;

export type ThreadsSidecarRequest =
  | Readonly<{ action: 'login'; credentials: Credentials }>
  | Readonly<{ action: 'verify'; session: ThreadsSidecarSession }>
  | Readonly<{
      action: 'post';
      session: ThreadsSidecarSession;
      post: ThreadsSidecarPost;
    }>;

/** Injected transport: receives one request and resolves one parsed JSON reply. */
export type ThreadsRun = (request: ThreadsSidecarRequest) => Promise<unknown>;

export interface ThreadsClientOptions {
  /** Replace the sidecar transport (used by tests to avoid Python/network). */
  readonly run?: ThreadsRun;
  /** Fetch implementation for the official access-token transport. */
  readonly fetch?: typeof fetch;
  /** Python executable. Defaults to `python3`. */
  readonly command?: string;
  /** Sidecar script. Defaults to `sidecars/threads/main.py` next to this module. */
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
      nonEmptyString(response.error.message) ?? 'Threads sidecar request failed';
    return new SocialMediumError(kind, message, PLATFORM);
  }
  return new SocialMediumError(
    'transport',
    'Threads sidecar returned an invalid response',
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
      'Threads sidecar login reply is missing a session',
      PLATFORM,
      response,
    );
  }
  const accountId = nonEmptyString(response.session.accountId);
  const material = stringRecord(response.session.material);
  if (!accountId || !material) {
    throw new SocialMediumError(
      'transport',
      'Threads sidecar login session is malformed',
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
      'Threads sidecar verify reply is missing an account',
      PLATFORM,
      response,
    );
  }
  const accountId = nonEmptyString(response.account.accountId);
  if (!accountId) {
    throw new SocialMediumError(
      'transport',
      'Threads sidecar account is missing accountId',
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
      'Threads sidecar post reply is missing a receipt',
      PLATFORM,
      response,
    );
  }
  const remoteId = nonEmptyString(response.receipt.remoteId);
  const publishedAt = nonEmptyString(response.receipt.publishedAt);
  if (!remoteId || !publishedAt) {
    throw new SocialMediumError(
      'transport',
      'Threads sidecar receipt is malformed',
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

function sessionPayload(session: Session): ThreadsSidecarSession {
  if (session.platform !== PLATFORM) {
    throw new SocialMediumError(
      'verification',
      `expected a ${PLATFORM} session, got ${session.platform}`,
      PLATFORM,
    );
  }
  return { accountId: session.accountId, material: { ...session.material } };
}

function postPayload(input: PostInput): ThreadsSidecarPost {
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
}): ThreadsRun {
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
        'failed to start the Threads sidecar',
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
        'failed to write to the Threads sidecar',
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
        `Threads sidecar exited with code ${exitCode}`,
        PLATFORM,
        stderr.slice(0, 500),
      );
    }

    const line = lastNonEmptyLine(stdout);
    if (line === undefined) {
      throw new SocialMediumError(
        'transport',
        'Threads sidecar produced no response',
        PLATFORM,
      );
    }
    try {
      return JSON.parse(line) as unknown;
    } catch (error) {
      throw new SocialMediumError(
        'transport',
        'Threads sidecar returned invalid JSON',
        PLATFORM,
        error,
      );
    }
  };
}

/**
 * Create the Threads adapter.
 *
 * Access-token sessions use the official Threads API. Cookie and password
 * sessions use the legacy sidecar. Pass `run` to inject a different transport.
 */
export function createThreadsClient(
  options: ThreadsClientOptions = {},
): SocialClient {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const graphRun = createThreadsGraphRun(options.fetch ?? fetch, timeoutMs);
  const legacyRun = spawnRun({
    command: options.command ?? DEFAULT_COMMAND,
    scriptPath: options.scriptPath ?? DEFAULT_SCRIPT_PATH,
    timeoutMs,
  });
  const run: ThreadsRun = options.run ?? ((request) => {
    const material = request.action === 'login' ? request.credentials : request.session.material;
    return Object.hasOwn(material, 'accessToken') ? graphRun(request) : legacyRun(request);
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
      if (Object.hasOwn(payload.material, 'accessToken') && input.scheduleAt) {
        throw new SocialMediumError('unsupported', 'Threads access-token posting does not support scheduling', PLATFORM);
      }
      const post = postPayload(input);
      if (!post.text?.trim() && (post.media ?? []).length === 0) {
        throw new SocialMediumError(
          'rejected',
          'Threads posts require text or media',
          PLATFORM,
        );
      }
      const response = await run({ action: 'post', session: payload, post });
      return parseReceipt(response, payload.accountId);
    },
  };
}
