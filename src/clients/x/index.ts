/**
 * X (Twitter) adapter.
 *
 * The network-facing work is delegated to the maintained Python client
 * `twikit` 2.3.3 through `sidecars/x/main.py`. The sidecar speaks a tiny
 * line-oriented JSON protocol; this module owns the translation to
 * `SocialClient` types and the error normalization.
 *
 * The default runner starts one short-lived `python3` process per request.
 * Each operation carries everything it needs (credentials or session
 * material), so no state has to survive between lines. Tests inject `run`
 * and never start Python or touch the network.
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { SocialMediumError } from '../../types.ts';
import type {
  Account,
  Capability,
  Credentials,
  PostInput,
  Receipt,
  Session,
  SocialClient,
} from '../../types.ts';

/** Session material as produced by the sidecar (opaque to this module). */
export type XSidecarSession = Readonly<{
  accountId: string;
  material: Readonly<Record<string, string>>;
  expiresAt?: string;
}>;

export type XSidecarErrorPayload = Readonly<{
  kind: string;
  message: string;
}>;

export type XSidecarRequest =
  | Readonly<{
      op: 'login';
      credentials: Readonly<Record<string, string>>;
    }>
  | Readonly<{
      op: 'verify';
      session: XSidecarSession;
    }>
  | Readonly<{
      op: 'post';
      session: XSidecarSession;
      input: Readonly<{ text: string }>;
    }>;

export type XSidecarAccount = Readonly<{
  accountId: string;
  handle?: string;
}>;

export type XSidecarReceipt = Readonly<{
  remoteId: string;
  url?: string;
  publishedAt: string;
}>;

export type XSidecarResponse =
  | Readonly<{ ok: false; error: XSidecarErrorPayload }>
  | Readonly<{
      ok: true;
      session?: XSidecarSession;
      account?: XSidecarAccount;
      receipt?: XSidecarReceipt;
    }>;

/**
 * Transport hook. It receives one protocol request and resolves with one
 * protocol response. Throwing is allowed; it becomes a typed transport error.
 */
export type XRunner = (request: XSidecarRequest) => Promise<XSidecarResponse>;

export type XClientOptions = Readonly<{
  /** Replaces the Python process runner, primarily for tests. */
  run?: XRunner;
  /** Python executable for the default runner (default: `python3`). */
  python?: string;
  /** Sidecar script path for the default runner. */
  scriptPath?: string;
  /** Working directory for the default runner. */
  cwd?: string;
  /** Per-request timeout for the default runner (default: 120s). */
  timeoutMs?: number;
}>;

const DEFAULT_SCRIPT_PATH = fileURLToPath(
  new URL('../../../sidecars/x/main.py', import.meta.url),
);
const DEFAULT_TIMEOUT_MS = 120_000;
const CAPABILITIES: readonly Capability[] = ['login', 'verify', 'post'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  );
}

function invalidResponse(detail: string): SocialMediumError {
  return new SocialMediumError(
    'transport',
    `X sidecar returned an invalid ${detail}`,
    'x',
  );
}

function parseSession(value: unknown): XSidecarSession {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.accountId) ||
    !isStringRecord(value.material)
  ) {
    throw invalidResponse('session');
  }
  if (value.expiresAt !== undefined && typeof value.expiresAt !== 'string') {
    throw invalidResponse('session expiry');
  }
  return {
    accountId: value.accountId,
    material: { ...value.material },
    ...(typeof value.expiresAt === 'string'
      ? { expiresAt: value.expiresAt }
      : {}),
  };
}

function parseAccount(value: unknown): XSidecarAccount {
  if (!isRecord(value) || !isNonEmptyString(value.accountId)) {
    throw invalidResponse('account');
  }
  if (value.handle !== undefined && typeof value.handle !== 'string') {
    throw invalidResponse('account handle');
  }
  return {
    accountId: value.accountId,
    ...(typeof value.handle === 'string' ? { handle: value.handle } : {}),
  };
}

function parseReceipt(value: unknown): XSidecarReceipt {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.remoteId) ||
    !isNonEmptyString(value.publishedAt)
  ) {
    throw invalidResponse('receipt');
  }
  if (value.url !== undefined && typeof value.url !== 'string') {
    throw invalidResponse('receipt url');
  }
  return {
    remoteId: value.remoteId,
    ...(typeof value.url === 'string' ? { url: value.url } : {}),
    publishedAt: value.publishedAt,
  };
}

/** Runtime-validates a protocol response before the typed mapping runs. */
function parseResponse(value: unknown): XSidecarResponse {
  if (!isRecord(value) || typeof value.ok !== 'boolean') {
    throw invalidResponse('response');
  }
  if (!value.ok) {
    if (
      !isRecord(value.error) ||
      typeof value.error.kind !== 'string' ||
      typeof value.error.message !== 'string'
    ) {
      throw invalidResponse('error');
    }
    return {
      ok: false,
      error: { kind: value.error.kind, message: value.error.message },
    };
  }

  const response: {
    ok: true;
    session?: XSidecarSession;
    account?: XSidecarAccount;
    receipt?: XSidecarReceipt;
  } = { ok: true };
  if (value.session !== undefined) {
    response.session = parseSession(value.session);
  }
  if (value.account !== undefined) {
    response.account = parseAccount(value.account);
  }
  if (value.receipt !== undefined) {
    response.receipt = parseReceipt(value.receipt);
  }
  return response;
}

const ERROR_KINDS: ReadonlySet<string> = new Set([
  'auth',
  'verification',
  'rate-limit',
  'unsupported',
  'transport',
  'rejected',
]);

/** Sidecar failures become typed SocialMediumErrors on the X platform. */
function toSocialMediumError(error: XSidecarErrorPayload): SocialMediumError {
  const kind = ERROR_KINDS.has(error.kind)
    ? (error.kind as SocialMediumError['kind'])
    : 'rejected';
  const message = error.message.trim() || 'X sidecar request failed';
  return new SocialMediumError(kind, message, 'x');
}

function toSidecarSession(session: Session): XSidecarSession {
  return {
    accountId: session.accountId,
    material: { ...session.material },
    ...(session.expiresAt !== undefined
      ? { expiresAt: session.expiresAt }
      : {}),
  };
}

function assertXSession(session: Session): void {
  if (session.platform !== 'x') {
    throw new SocialMediumError(
      'unsupported',
      `Expected an X session, received ${session.platform}`,
      'x',
    );
  }
}

/**
 * Default runner: one sidecar process per request. The sidecar is stateless
 * across lines because sessions travel in `material`, so this keeps process
 * and stream lifecycle out of the adapter while still matching the protocol.
 */
function createProcessRunner(options: XClientOptions): XRunner {
  const python = options.python ?? 'python3';
  const scriptPath = options.scriptPath ?? DEFAULT_SCRIPT_PATH;
  const timeoutMs =
    options.timeoutMs !== undefined &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;

  return (request) =>
    new Promise<XSidecarResponse>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let stdout = '';

      const succeed = (value: XSidecarResponse): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve(value);
      };
      const fail = (error: SocialMediumError): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        reject(error);
      };

      let child;
      try {
        child = spawn(python, [scriptPath], {
          cwd: options.cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (error) {
        fail(
          new SocialMediumError(
            'transport',
            'Failed to start the X sidecar',
            'x',
            error,
          ),
        );
        return;
      }

      timer = setTimeout(() => {
        fail(
          new SocialMediumError(
            'transport',
            `X sidecar timed out after ${timeoutMs}ms`,
            'x',
          ),
        );
        child.kill('SIGKILL');
      }, timeoutMs);

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      // Library output is diagnostic only; never surface it as a response.
      child.stderr.resume();

      child.on('error', (error) => {
        fail(
          new SocialMediumError(
            'transport',
            'Failed to start the X sidecar',
            'x',
            error,
          ),
        );
      });

      child.on('close', (code) => {
        if (settled) return;
        if (code !== 0) {
          fail(
            new SocialMediumError(
              'transport',
              `X sidecar exited with code ${code ?? 'unknown'}`,
              'x',
            ),
          );
          return;
        }
        const line = stdout
          .split(/\r?\n/)
          .map((part) => part.trim())
          .filter((part) => part.length > 0)
          .at(-1);
        if (line === undefined) {
          fail(
            new SocialMediumError(
              'transport',
              'X sidecar returned no response',
              'x',
            ),
          );
          return;
        }
        try {
          succeed(parseResponse(JSON.parse(line)));
        } catch (error) {
          fail(
            error instanceof SocialMediumError
              ? error
              : new SocialMediumError(
                  'transport',
                  'X sidecar returned invalid JSON',
                  'x',
                  error,
                ),
          );
        }
      });

      // A closed child may reject this write; `close`/`error` report the cause.
      child.stdin.on('error', () => {});
      child.stdin.end(`${JSON.stringify(request)}\n`);
    });
}

export function createXClient(options: XClientOptions = {}): SocialClient {
  const run = options.run ?? createProcessRunner(options);

  async function invoke(
    request: XSidecarRequest,
  ): Promise<XSidecarResponse> {
    try {
      return parseResponse(await run(request));
    } catch (error) {
      if (error instanceof SocialMediumError) throw error;
      throw new SocialMediumError(
        'transport',
        'X sidecar failed to run',
        'x',
        error,
      );
    }
  }

  return {
    platform: 'x',
    capabilities: CAPABILITIES,

    async login(credentials: Credentials): Promise<Session> {
      const response = await invoke({
        op: 'login',
        credentials: { ...credentials },
      });
      if (!response.ok) throw toSocialMediumError(response.error);
      if (response.session === undefined) {
        throw invalidResponse('login response');
      }
      const session = response.session;
      return {
        platform: 'x',
        accountId: session.accountId,
        material: { ...session.material },
        ...(session.expiresAt !== undefined
          ? { expiresAt: session.expiresAt }
          : {}),
      };
    },

    async verify(session: Session): Promise<Account> {
      assertXSession(session);
      const response = await invoke({
        op: 'verify',
        session: toSidecarSession(session),
      });
      if (!response.ok) throw toSocialMediumError(response.error);
      if (response.account === undefined) {
        throw invalidResponse('verify response');
      }
      return {
        accountId: response.account.accountId,
        ...(response.account.handle !== undefined
          ? { handle: response.account.handle }
          : {}),
      };
    },

    async post(session: Session, input: PostInput): Promise<Receipt> {
      assertXSession(session);
      if (input.media !== undefined && input.media.length > 0) {
        throw new SocialMediumError(
          'unsupported',
          'The X sidecar does not support media uploads',
          'x',
        );
      }
      if (input.scheduleAt !== undefined) {
        throw new SocialMediumError(
          'unsupported',
          'The X sidecar does not support scheduled posts',
          'x',
        );
      }
      if (input.text === undefined || input.text.trim().length === 0) {
        throw new SocialMediumError(
          'rejected',
          'An X post requires non-empty text',
          'x',
        );
      }

      const response = await invoke({
        op: 'post',
        session: toSidecarSession(session),
        input: { text: input.text },
      });
      if (!response.ok) throw toSocialMediumError(response.error);
      if (response.receipt === undefined) {
        throw invalidResponse('post response');
      }
      const receipt = response.receipt;
      return {
        platform: 'x',
        accountId: session.accountId,
        remoteId: receipt.remoteId,
        ...(receipt.url !== undefined ? { url: receipt.url } : {}),
        publishedAt: receipt.publishedAt,
      };
    },
  };
}
