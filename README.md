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

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Status

Early. Adapters are added one at a time; see `src/clients/`.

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
