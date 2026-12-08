# Contributing

- One platform, one maintained client, one wrapper.
- Official clients first. Unofficial clients must document the ban/rate risk.
- Keep credentials out of the repo and out of tests.
- Tests use fake transports and never call a live platform.
- Add the adapter to `src/clients/index.ts` only after its tests pass.
- Do not add an LLM to the call path; adapters are deterministic.

## Adding a client

1. Add the dependency at an exact version.
2. Create `src/clients/<platform>/index.ts` implementing `SocialClient`.
3. Add a fake-transport test under `test/<platform>.test.ts`.
4. Update the platform list in `README.md`.
5. Run `bun test` and `bunx tsc --noEmit`.

Python-only clients use a JSON sidecar under `sidecars/<platform>/` and a thin
TypeScript wrapper. The sidecar speaks one JSON request per line and one JSON
response per line.
