# social-medium

A **client of clients**: one maintained client per social platform, behind one
small TypeScript interface.

The goal is to unify authentication, verification and posting without
reimplementing every platform's private API. Each platform lives in its own
adapter; official clients are preferred.

```ts
const client = clients.bluesky;
const session = await client.login({ identifier, password });
await client.verify(session);
const receipt = await client.post(session, { text: 'hello world' });
```

## Install

```sh
bun add github:oriongonza/social-medium
```

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Adapters

| Platform | Maintained client | Transport |
|---|---|---|
| Bluesky | `@atproto/api` 0.33.3 (official) | TypeScript |
| YouTube | `googleapis` 191.0.0 (official) | TypeScript |
| X | `twikit` 2.3.3 | Python sidecar |
| Instagram | `instagrapi` 3.2.26 | Python sidecar |
| Threads | Threads API v1.0 (official REST) or `threads-api` 1.2.0 | TypeScript or Python sidecar |
| TikTok | `tiktok-uploader` 1.2.0 | Python sidecar / Playwright |
| Reddit | `praw` 8.0.3 | Python sidecar |
| Facebook | Graph API v23.0 (official REST) | TypeScript |
| LinkedIn | Posts API `202601` (official REST) | TypeScript |
| Pinterest | API v5 (official REST) | TypeScript |
| Tumblr | `tumblr.js` 5.0.1 | TypeScript |
| Dailymotion | `dailymotion-sdk` 0.1.13 | TypeScript |
| Vimeo | `@vimeo/vimeo` 3.0.3 | TypeScript |

Install each Python sidecar's `requirements.txt` in its own virtual environment
and pass that environment's Python executable as the client's `python` option.
The Instagram and Threads sidecars pin incompatible versions of `instagrapi`.
TikTok also needs `playwright install chromium`. Threads text posts can use
`createThreadsClient().login({ accessToken })` with a Threads user token
granted `threads_basic` and `threads_content_publish`. The legacy Threads
sidecar currently requires **Python 3.12/3.13**
(pydantic v1); Python 3.14 is not supported by its `threads-api` dependency.

## Status

The thirteen adapters above have fake-transport tests. Live credentials are supplied
by the caller and are never stored in this repository.

Live receipts: Bluesky, Instagram and YouTube have published `hello world`
([receipts](docs/LIVE-RECEIPTS.md)). YouTube uploads default to **private**;
set `options.privacyStatus` to `unlisted` or `public` explicitly. X, Threads,
TikTok and the newest six adapters have not been live-published yet.

## YouTube privacy

`post()` defaults to `privacyStatus: 'private'`. Pass
`options: { privacyStatus: 'public' | 'unlisted' }` to override.

## Known limitations

- `twikit` 2.3.3 currently fails against X's frontend with
  `Couldn't get KEY_BYTE indices`; it needs an upstream fix or a fork.
- The legacy Threads sidecar needs Python 3.12/3.13 and the pinned pydantic v1 stack.
  Cookie sessions use the private Threads/Instagram API directly; a captured
  session can verify, but posting currently returns `login_required` once the
  Threads session expires. Re-login on threads.com is required.
- Facebook has no adapter yet; a browser session is not a Graph API token.
- Reddit has an adapter (`praw`) but no live account/session has been tested yet.
- Facebook, LinkedIn, Pinterest, Tumblr, Dailymotion and Vimeo are code-complete
  with fake transports; live tokens/accounts have not been exercised yet.
- TikTok's uploader returns only a boolean; a fallback local receipt id is used
  when the post-success scrape cannot find the video id.

## Principles

- One platform, one maintained client, one wrapper.
- Official clients first.
- Credentials are supplied by the caller; this package never stores them.
- No LLM in the loop: deterministic calls, typed failures.
- Tests use fake transports; live credentials are never committed.

## Unofficial clients

Some adapters wrap unofficial clients. They can break when a platform changes,
and they may violate the platform's terms. Use them at your own risk.

## License

MIT
