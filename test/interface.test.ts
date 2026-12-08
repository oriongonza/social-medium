import { describe, expect, test } from 'bun:test';
import { SocialMediumError } from '../src/types.ts';

describe('social-medium interface', () => {
  test('typed error carries kind and platform', () => {
    const error = new SocialMediumError('rate-limit', 'slow down', 'x');
    expect(error.kind).toBe('rate-limit');
    expect(error.platform).toBe('x');
  });
});
