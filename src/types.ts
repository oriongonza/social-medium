export type Platform = 'bluesky' | 'x' | 'youtube' | 'instagram' | 'threads' | 'tiktok' | 'reddit' | 'facebook' | 'pinterest' | 'linkedin' | 'tumblr' | 'dailymotion' | 'vimeo';

export type Capability = 'login' | 'verify' | 'post' | 'upload' | 'media' | 'schedule';

export type Credentials = Readonly<Record<string, string>>;

export type Session = Readonly<{
  platform: Platform;
  accountId: string;
  material: Readonly<Record<string, string>>;
  expiresAt?: string;
  meta?: Readonly<Record<string, string>>;
}>;

export type MediaInput = Readonly<{
  path: string;
  mime: string;
  alt?: string;
}>;

export type PostInput = Readonly<{
  text?: string;
  media?: readonly MediaInput[];
  scheduleAt?: string;
  /** Platform-specific fields (e.g. Reddit subreddit/title). */
  options?: Readonly<Record<string, string>>;
}>;

export type Account = Readonly<{
  accountId: string;
  handle?: string;
  displayName?: string;
}>;

export type Receipt = Readonly<{
  platform: Platform;
  accountId: string;
  remoteId: string;
  url?: string;
  publishedAt: string;
  raw?: unknown;
}>;

export type SocialClient = Readonly<{
  platform: Platform;
  capabilities: readonly Capability[];
  login(credentials: Credentials): Promise<Session>;
  verify(session: Session): Promise<Account>;
  post(session: Session, input: PostInput): Promise<Receipt>;
}>;

export class SocialMediumError extends Error {
  constructor(
    readonly kind: 'auth' | 'verification' | 'rate-limit' | 'unsupported' | 'transport' | 'rejected',
    message: string,
    readonly platform?: Platform,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'SocialMediumError';
  }
}
