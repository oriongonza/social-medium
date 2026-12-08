import { describe, expect, test } from 'bun:test';
import { createRedditClient, type RedditRequest, type RedditRun } from '../src/clients/reddit/index.ts';

const session = { accountId: 'u1', material: { clientId: 'id', clientSecret: 'secret', username: 'u', password: 'p', userAgent: 'test' } };

describe('reddit client', () => {
  test('login maps the sidecar session', async () => {
    const run: RedditRun = async () => ({ ok: true, session });
    const client = createRedditClient({ run });
    await expect(client.login({})).resolves.toEqual({ platform: 'reddit', accountId: 'u1', material: session.material });
  });

  test('verify maps the account', async () => {
    const run: RedditRun = async () => ({ ok: true, account: { accountId: 'u1', handle: 'orion' } });
    await expect(createRedditClient({ run }).verify({ platform: 'reddit', ...session })).resolves.toEqual({ accountId: 'u1', handle: 'orion' });
  });

  test('post requires subreddit and title', async () => {
    const client = createRedditClient({ run: async () => { throw new Error('should not run'); } });
    await expect(client.post({ platform: 'reddit', ...session }, { text: 'hello' })).rejects.toThrow('subreddit');
  });

  test('post maps a receipt', async () => {
    let seen: unknown;
    const run: RedditRun = async (request: RedditRequest) => { seen = request; return { ok: true, receipt: { remoteId: 'abc', url: 'https://reddit.com/r/test/abc', publishedAt: '2026-12-08T00:00:00Z' } }; };
    const receipt = await createRedditClient({ run }).post(
      { platform: 'reddit', ...session },
      { text: 'hello', options: { subreddit: 'test', title: 'hello' } },
    );
    expect(receipt).toEqual({ platform: 'reddit', accountId: 'u1', remoteId: 'abc', url: 'https://reddit.com/r/test/abc', publishedAt: '2026-12-08T00:00:00Z' });
    expect((seen as { input: { options: unknown } }).input.options).toEqual({ subreddit: 'test', title: 'hello' });
  });

  test('maps sidecar errors', async () => {
    const run: RedditRun = async () => ({ ok: false, error: { kind: 'rate-limit', message: 'slow down' } });
    await expect(createRedditClient({ run }).login({})).rejects.toThrow('slow down');
  });
});
