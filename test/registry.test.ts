import { describe, expect, test } from 'bun:test';
import {
  createBlueskyClient,
  createInstagramClient,
  createThreadsClient,
  createTikTokClient,
  createXClient,
  createYouTubeClient,
  createRedditClient,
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
    ];
    expect(clients.map((client) => client.platform).sort()).toEqual([
      'bluesky', 'instagram', 'reddit', 'threads', 'tiktok', 'x', 'youtube',
    ]);
    for (const client of clients) {
      expect(client.capabilities.length).toBeGreaterThan(0);
      expect(typeof client.login).toBe('function');
      expect(typeof client.verify).toBe('function');
      expect(typeof client.post).toBe('function');
    }
  });
});
