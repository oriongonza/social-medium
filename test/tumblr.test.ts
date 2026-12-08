import { describe, expect, test } from 'bun:test';

import {
  createTumblrClient,
  type TumblrApiClient,
  type TumblrClientConfig,
  type TumblrTextPostParams,
} from '../src/clients/tumblr/index.ts';
import { SocialMediumError } from '../src/types.ts';
import type { Credentials, Session } from '../src/types.ts';

const BLOG = 'alice';
const POST_ID = '123456789';

class FakeTumblrClient implements TumblrApiClient {
  readonly blogInfoCalls: string[] = [];
  readonly createTextPostCalls: Array<{
    blogIdentifier: string;
    params: TumblrTextPostParams;
  }> = [];

  blogInfoResult: unknown = { blog: { name: BLOG, title: 'Alice' } };
  createTextPostResult: unknown = { id: POST_ID };
  blogInfoError: unknown;
  createTextPostError: unknown;

  async blogInfo(blogIdentifier: string): Promise<unknown> {
    this.blogInfoCalls.push(blogIdentifier);
    if (this.blogInfoError !== undefined) throw this.blogInfoError;
    return this.blogInfoResult;
  }

  async createTextPost(
    blogIdentifier: string,
    params: TumblrTextPostParams,
  ): Promise<unknown> {
    this.createTextPostCalls.push({ blogIdentifier, params });
    if (this.createTextPostError !== undefined) throw this.createTextPostError;
    return this.createTextPostResult;
  }
}

interface Harness {
  readonly client: ReturnType<typeof createTumblrClient>;
  readonly fake: FakeTumblrClient;
  readonly factoryCalls: TumblrClientConfig[];
}

function harness(): Harness {
  const fake = new FakeTumblrClient();
  const factoryCalls: TumblrClientConfig[] = [];
  const client = createTumblrClient({
    clientFactory: (config) => {
      factoryCalls.push(config);
      return fake;
    },
  });
  return { client, fake, factoryCalls };
}

const CREDENTIALS: Credentials = {
  consumerKey: 'consumer-key',
  consumerSecret: 'consumer-secret',
  token: 'token-42',
  tokenSecret: 'token-secret-42',
  blogIdentifier: BLOG,
};

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    platform: 'tumblr',
    accountId: BLOG,
    material: {
      consumerKey: CREDENTIALS.consumerKey,
      consumerSecret: CREDENTIALS.consumerSecret,
      token: CREDENTIALS.token,
      tokenSecret: CREDENTIALS.tokenSecret,
      blogIdentifier: BLOG,
    },
    meta: { blogIdentifier: BLOG },
    ...overrides,
  };
}

describe('tumblr client', () => {
  test('exposes the tumblr platform and typed capabilities', () => {
    const { client } = harness();
    expect(client.platform).toBe('tumblr');
    expect(client.capabilities).toEqual(['login', 'verify', 'post']);
    expect(typeof client.login).toBe('function');
    expect(typeof client.verify).toBe('function');
    expect(typeof client.post).toBe('function');
  });

  test('login stores the supplied OAuth 1.0a material in a session', async () => {
    const { client, factoryCalls } = harness();
    const session = await client.login(CREDENTIALS);

    expect(factoryCalls).toHaveLength(0);
    expect(session).toEqual({
      platform: 'tumblr',
      accountId: BLOG,
      material: {
        consumerKey: 'consumer-key',
        consumerSecret: 'consumer-secret',
        token: 'token-42',
        tokenSecret: 'token-secret-42',
        blogIdentifier: BLOG,
      },
      meta: { blogIdentifier: BLOG },
    });
  });

  test('login rejects each missing credential with a typed auth error', async () => {
    const { client, factoryCalls } = harness();
    for (const key of [
      'consumerKey',
      'consumerSecret',
      'token',
      'tokenSecret',
      'blogIdentifier',
    ]) {
      const credentials: Record<string, string> = { ...CREDENTIALS };
      delete credentials[key];
      await expect(client.login(credentials)).rejects.toMatchObject({
        name: 'SocialMediumError',
        kind: 'auth',
        platform: 'tumblr',
      });
    }
    expect(factoryCalls).toHaveLength(0);
  });

  test('verify creates an SDK client from session material and reads the blog', async () => {
    const { client, fake, factoryCalls } = harness();
    const session = makeSession();
    const account = await client.verify(session);

    expect(factoryCalls).toEqual([
      {
        consumerKey: 'consumer-key',
        consumerSecret: 'consumer-secret',
        token: 'token-42',
        tokenSecret: 'token-secret-42',
      },
    ]);
    expect(fake.blogInfoCalls).toEqual([BLOG]);
    expect(account).toEqual({ accountId: BLOG, handle: BLOG });
  });

  test('verify accepts a raw API envelope as well as an unwrapped response', async () => {
    const { client, fake } = harness();
    fake.blogInfoResult = { response: { blog: { name: 'canonical-name' } } };
    await expect(client.verify(makeSession())).resolves.toEqual({
      accountId: 'canonical-name',
      handle: 'canonical-name',
    });
  });

  test('verify falls back to the blog identifier when the reply has no name', async () => {
    const { client, fake } = harness();
    fake.blogInfoResult = {};
    await expect(client.verify(makeSession())).resolves.toEqual({
      accountId: BLOG,
      handle: BLOG,
    });
  });

  test('verify maps HTTP failures from tumblr.js messages to typed errors', async () => {
    const { client, fake } = harness();
    fake.blogInfoError = new Error('API error: 401 Unauthorized');

    try {
      await client.verify(makeSession());
      throw new Error('expected verify to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediumError);
      const typed = error as SocialMediumError;
      expect(typed.kind).toBe('auth');
      expect(typed.platform).toBe('tumblr');
      expect(typed.message).not.toContain(CREDENTIALS.tokenSecret);
    }

    fake.blogInfoError = new Error('API error: 429 Too Many Requests');
    await expect(client.verify(makeSession())).rejects.toMatchObject({
      kind: 'rate-limit',
      platform: 'tumblr',
    });

    fake.blogInfoError = new Error('API error: 500 Server Error');
    await expect(client.verify(makeSession())).rejects.toMatchObject({
      kind: 'transport',
    });
  });

  test('verify rejects a session for another platform before creating a client', async () => {
    const { client, factoryCalls } = harness();
    await expect(
      client.verify(makeSession({ platform: 'x' })),
    ).rejects.toMatchObject({ kind: 'unsupported' });
    expect(factoryCalls).toHaveLength(0);
  });

  test('verify fails with auth when session material is missing', async () => {
    const { client, factoryCalls } = harness();
    const session = makeSession({ material: { blogIdentifier: BLOG } });
    await expect(client.verify(session)).rejects.toMatchObject({ kind: 'auth' });
    expect(factoryCalls).toHaveLength(0);
  });

  test('post publishes a text post with an explicit title and returns a receipt', async () => {
    const { client, fake } = harness();
    const receipt = await client.post(makeSession(), {
      text: 'Hello from the Tumblr adapter',
      options: { title: 'A custom title' },
    });

    expect(fake.createTextPostCalls).toEqual([
      {
        blogIdentifier: BLOG,
        params: {
          title: 'A custom title',
          body: 'Hello from the Tumblr adapter',
        },
      },
    ]);
    expect(receipt.platform).toBe('tumblr');
    expect(receipt.accountId).toBe(BLOG);
    expect(receipt.remoteId).toBe(POST_ID);
    expect(receipt.url).toBe(`https://${BLOG}.tumblr.com/post/${POST_ID}`);
    expect(Number.isNaN(Date.parse(receipt.publishedAt))).toBe(false);
    expect(receipt.raw).toEqual({ id: POST_ID });
  });

  test('post derives the title from the first line when no title is supplied', async () => {
    const { client, fake } = harness();
    const text = 'First line\nSecond line';
    await client.post(makeSession(), { text });

    expect(fake.createTextPostCalls[0]?.params).toEqual({
      title: 'First line',
      body: text,
    });
  });

  test('post prefers a URL returned by the API over the constructed one', async () => {
    const { client, fake } = harness();
    fake.createTextPostResult = { id: 99, url: 'https://example.test/post/99' };
    const receipt = await client.post(makeSession(), { text: 'Hello' });
    expect(receipt.remoteId).toBe('99');
    expect(receipt.url).toBe('https://example.test/post/99');
  });

  test('post requires text and never creates a client', async () => {
    const { client, factoryCalls } = harness();
    await expect(client.post(makeSession(), { text: '   ' })).rejects.toMatchObject({
      kind: 'rejected',
      platform: 'tumblr',
    });
    await expect(client.post(makeSession(), {})).rejects.toMatchObject({
      kind: 'rejected',
    });
    expect(factoryCalls).toHaveLength(0);
  });

  test('post rejects media and scheduling as unsupported', async () => {
    const { client, factoryCalls } = harness();
    await expect(
      client.post(makeSession(), {
        text: 'with media',
        media: [{ path: '/tmp/photo.jpg', mime: 'image/jpeg' }],
      }),
    ).rejects.toMatchObject({ kind: 'unsupported' });
    await expect(
      client.post(makeSession(), {
        text: 'scheduled',
        scheduleAt: '2030-01-01T00:00:00.000Z',
      }),
    ).rejects.toMatchObject({ kind: 'unsupported' });
    expect(factoryCalls).toHaveLength(0);
  });

  test('post maps SDK failures to typed errors without leaking secrets', async () => {
    const { client, fake } = harness();
    fake.createTextPostError = new Error('API error: 403 Forbidden');

    try {
      await client.post(makeSession(), { text: 'Hello' });
      throw new Error('expected post to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(SocialMediumError);
      const typed = error as SocialMediumError;
      expect(typed.kind).toBe('auth');
      expect(typed.message).not.toContain(CREDENTIALS.consumerSecret);
      expect(typed.message).not.toContain(CREDENTIALS.tokenSecret);
    }

    fake.createTextPostError = new TypeError('fetch failed');
    await expect(client.post(makeSession(), { text: 'Hello' })).rejects.toMatchObject({
      kind: 'transport',
    });
  });

  test('post reports a published post without an id as a verification failure', async () => {
    const { client, fake } = harness();
    fake.createTextPostResult = { display_text: 'Hello' };
    await expect(client.post(makeSession(), { text: 'Hello' })).rejects.toMatchObject({
      kind: 'verification',
      platform: 'tumblr',
    });
  });
});
