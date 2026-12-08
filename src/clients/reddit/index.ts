import { spawn } from 'node:child_process';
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

export type RedditSession = Readonly<{ accountId: string; material: Readonly<Record<string, string>> }>;
export type RedditRequest =
  | Readonly<{ op: 'login'; credentials: Credentials }>
  | Readonly<{ op: 'verify'; session: RedditSession }>
  | Readonly<{ op: 'post'; session: RedditSession; input: Readonly<{ text: string; options: Readonly<Record<string, string>> }> }>;
export type RedditResponse =
  | Readonly<{ ok: false; error?: Readonly<{ kind?: unknown; message?: unknown }> }>
  | Readonly<{ ok: true; session?: RedditSession; account?: Account; receipt?: Omit<Receipt, 'platform' | 'accountId'> }>;
export type RedditRun = (request: RedditRequest) => Promise<RedditResponse>;
export type RedditClientOptions = Readonly<{ run?: RedditRun; command?: string; scriptPath?: string; timeoutMs?: number }>;

const PLATFORM = 'reddit' as const;
const DEFAULT_SCRIPT_PATH = fileURLToPath(new URL('../../../sidecars/reddit/main.py', import.meta.url));
const CAPABILITIES: readonly Capability[] = ['login', 'verify', 'post'];
const ERROR_KINDS = ['auth', 'verification', 'rate-limit', 'unsupported', 'transport', 'rejected'] as const;
type ErrorKind = (typeof ERROR_KINDS)[number];

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function nonEmpty(value: unknown): value is string { return typeof value === 'string' && value.length > 0; }
function errorFor(kind: string, message: string): SocialMediumError {
  const normalized: ErrorKind = (ERROR_KINDS as readonly string[]).includes(kind) ? kind as ErrorKind : 'rejected';
  return new SocialMediumError(normalized, message, PLATFORM);
}
function invalid(detail: string): SocialMediumError { return new SocialMediumError('transport', `Reddit sidecar returned an invalid ${detail}`, PLATFORM); }
function parseSession(value: unknown): RedditSession {
  if (!isRecord(value) || !nonEmpty(value.accountId) || !isRecord(value.material)) throw invalid('session');
  const material: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value.material)) { if (typeof entry !== 'string') throw invalid('session material'); material[key] = entry; }
  return { accountId: value.accountId, material };
}
function parseResponse(value: unknown): RedditResponse {
  if (!isRecord(value) || typeof value.ok !== 'boolean') throw invalid('response');
  if (!value.ok) {
    if (!isRecord(value.error) || typeof value.error.kind !== 'string' || typeof value.error.message !== 'string') throw invalid('error');
    return { ok: false, error: { kind: value.error.kind, message: value.error.message } };
  }
  const out: { ok: true; session?: RedditSession; account?: Account; receipt?: Omit<Receipt, 'platform' | 'accountId'> } = { ok: true };
  if (value.session !== undefined) out.session = parseSession(value.session);
  if (value.account !== undefined) {
    if (!isRecord(value.account) || !nonEmpty(value.account.accountId)) throw invalid('account');
    out.account = { accountId: value.account.accountId, ...(typeof value.account.handle === 'string' ? { handle: value.account.handle } : {}) };
  }
  if (value.receipt !== undefined) {
    if (!isRecord(value.receipt) || !nonEmpty(value.receipt.remoteId) || !nonEmpty(value.receipt.publishedAt)) throw invalid('receipt');
    out.receipt = { remoteId: value.receipt.remoteId, ...(typeof value.receipt.url === 'string' ? { url: value.receipt.url } : {}), publishedAt: value.receipt.publishedAt };
  }
  return out;
}

async function spawnSidecar(options: RedditClientOptions, request: RedditRequest): Promise<RedditResponse> {
  const proc = spawn(options.command ?? 'python3', [options.scriptPath ?? DEFAULT_SCRIPT_PATH], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  proc.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  proc.stdin.write(`${JSON.stringify(request)}\n`); proc.stdin.end();
  const code = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => { proc.kill(); reject(errorFor('transport', 'Reddit sidecar timed out')); }, options.timeoutMs ?? 120_000);
    proc.on('close', (value) => { clearTimeout(timer); resolve(value ?? 1); });
    proc.on('error', (error) => { clearTimeout(timer); reject(errorFor('transport', error.message)); });
  });
  if (code !== 0 && stdout.trim() === '') throw errorFor('transport', `Reddit sidecar exited ${code}: ${stderr.trim().slice(0, 200)}`);
  const line = stdout.trim().split('\n').find((entry) => entry.trim().startsWith('{'));
  if (!line) throw errorFor('transport', 'Reddit sidecar returned no response');
  return parseResponse(JSON.parse(line));
}

export function createRedditClient(options: RedditClientOptions = {}): SocialClient {
  const run = options.run ?? ((request: RedditRequest) => spawnSidecar(options, request));
  return {
    platform: PLATFORM,
    capabilities: CAPABILITIES,
    async login(credentials: Credentials): Promise<Session> {
      const response = await run({ op: 'login', credentials });
      if (!response.ok) throw errorFor(String(response.error?.kind ?? ''), String(response.error?.message ?? 'Reddit login failed'));
      if (!response.session) throw invalid('login session');
      return { platform: PLATFORM, accountId: response.session.accountId, material: response.session.material };
    },
    async verify(session: Session): Promise<Account> {
      if (session.platform !== PLATFORM) throw errorFor('rejected', 'session platform is not reddit');
      const response = await run({ op: 'verify', session: { accountId: session.accountId, material: session.material } });
      if (!response.ok) throw errorFor(String(response.error?.kind ?? ''), String(response.error?.message ?? 'Reddit verify failed'));
      if (!response.account) throw invalid('account');
      return response.account;
    },
    async post(session: Session, input: PostInput): Promise<Receipt> {
      if (session.platform !== PLATFORM) throw errorFor('rejected', 'session platform is not reddit');
      const subreddit = input.options?.subreddit; const title = input.options?.title;
      if (!subreddit || !title) throw errorFor('unsupported', 'Reddit post requires options.subreddit and options.title');
      if (input.media && input.media.length > 0) throw errorFor('unsupported', 'Reddit media posts are not implemented');
      const response = await run({ op: 'post', session: { accountId: session.accountId, material: session.material }, input: { text: input.text ?? '', options: { subreddit, title } } });
      if (!response.ok) throw errorFor(String(response.error?.kind ?? ''), String(response.error?.message ?? 'Reddit post failed'));
      if (!response.receipt) throw invalid('receipt');
      return { platform: PLATFORM, accountId: session.accountId, ...response.receipt };
    },
  };
}
