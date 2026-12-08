# Architecture

social-medium is a **client of clients**.

```
caller
  └── SocialClient (this package)
        └── maintained platform client
              └── platform
```

## Core contract

`src/types.ts` defines `SocialClient`, `Session`, `PostInput`, `Receipt` and
`SocialMediumError`. Every adapter implements the same three calls:

- `login(credentials)`
- `verify(session)`
- `post(session, input)`

## Native TypeScript clients

Bluesky, YouTube and other TypeScript-friendly clients are imported directly
inside their adapter. The adapter owns the dependency; callers never import it.

## Sidecars

Python-only clients run in `sidecars/<platform>/main.py` behind a line-delimited
JSON protocol:

```
{"op":"login","credentials":{...}}
{"op":"verify","session":{...}}
{"op":"post","session":{...},"input":{...}}
```

The TypeScript wrapper spawns `python3`, sends one request and reads one
response. Tests inject a fake `run` function; they never start Python or touch a
network.

## Credentials

`src/credentials.ts` defines a `CredentialProvider`. The package ships an
environment-based provider only. A caller can plug in a vault or password
manager without changing the adapters.

## Failure model

Every failure is a `SocialMediumError` with one of: `auth`, `verification`,
`rate-limit`, `unsupported`, `transport`, `rejected`.

## Non-goals

- No credential storage.
- No LLM in the call path.
- No universal private-API implementation where a maintained client exists.
