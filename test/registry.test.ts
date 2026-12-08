import { describe, expect, test } from 'bun:test';
import {
  createBlueskyClient,
  createInstagramClient,
  createThreadsClient,
  createTikTokClient,
  createXClient,
  createYouTubeClient,
  createRedditClient,
  createFacebookClient,
  createLinkedInClient,
  createPinterestClient,
  createDailymotionClient,
  createTumblrClient,
  createVimeoClient,
} from '../src/clients/index.ts';

describe('client registry', () => {
  test('every adapter exposes its platform and capabilities', () => {
    const clients = [
      createBlueskyClient(),
      createYouTubeClient(),
      createXClient(),
      createInstagramClient(),
      createThreadsClient(),
      createTikTokClient(),
      createRedditClient(),
      createFacebookClient(),
      createLinkedInClient(),
      createPinterestClient(),
      createDailymotionClient(),
      createTumblrClient(),
      createVimeoClient(),
    ];
    expect(clients.map((client) => client.platform).sort()).toEqual([
      'bluesky', 'dailymotion', 'facebook', 'instagram', 'linkedin', 'pinterest', 'reddit', 'threads', 'tiktok', 'tumblr', 'vimeo', 'x', 'youtube',
    ]);
    for (const client of clients) {
      expect(client.capabilities.length).toBeGreaterThan(0);
      expect(typeof client.login).toBe('function');
      expect(typeof client.verify).toBe('function');
      expect(typeof client.post).toBe('function');
    }
  });
});
