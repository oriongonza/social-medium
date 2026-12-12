import { SocialMediumError } from '../../types.ts';
import type { ThreadsRun } from './index.ts';

export function createThreadsGraphRun(fetchImpl: typeof fetch, timeoutMs: number): ThreadsRun {
  async function request(path: string, token: string, body?: URLSearchParams) {
    let response: Response;
    try {
      response = await fetchImpl(`https://graph.threads.net/v1.0/${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        ...(body ? { body } : {}),
        ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      });
    } catch {
      throw new SocialMediumError('transport', 'Could not reach the Threads API', 'threads');
    }

    if (!response.ok) {
      let kind: 'auth' | 'rate-limit' | 'transport' | 'rejected' = 'rejected';
      if (response.status === 401 || response.status === 403) kind = 'auth';
      if (response.status === 429) kind = 'rate-limit';
      if (response.status >= 500) kind = 'transport';
      throw new SocialMediumError(kind, `Threads API returned HTTP ${response.status}`, 'threads');
    }

    const data: unknown = await response.json().catch(() => undefined);
    if (!data || typeof data !== 'object' || !('id' in data) || typeof data.id !== 'string' || !data.id) {
      throw new SocialMediumError('verification', 'Threads API did not return an ID', 'threads');
    }
    return data as { id: string; username?: unknown };
  }

  return async (input) => {
    if (input.action === 'login') {
      const { accessToken } = input.credentials;
      if (!accessToken) throw new SocialMediumError('auth', 'A Threads access token is required', 'threads');
      const profile = await request('me?fields=id,username', accessToken);
      return { ok: true, session: { accountId: profile.id, material: { accessToken } } };
    }

    const { accountId, material } = input.session;
    const token = material.accessToken;
    if (!token) throw new SocialMediumError('auth', 'A Threads access token is required', 'threads');
    if (input.action === 'verify') {
      const profile = await request('me?fields=id,username', token);
      if (profile.id !== accountId) {
        throw new SocialMediumError('verification', 'Threads token belongs to a different account', 'threads');
      }
      return { ok: true, account: { accountId, handle: profile.username } };
    }

    if (input.post.media?.length) {
      throw new SocialMediumError('unsupported', 'Threads access-token posting currently supports text only', 'threads');
    }
    const profilePath = encodeURIComponent(accountId);
    const container = await request(`${profilePath}/threads`, token, new URLSearchParams({
      media_type: 'TEXT',
      text: input.post.text ?? '',
    }));
    const published = await request(`${profilePath}/threads_publish`, token, new URLSearchParams({
      creation_id: container.id,
    }));
    return {
      ok: true,
      receipt: { remoteId: published.id, publishedAt: new Date().toISOString() },
    };
  };
}
