# Contributing

## Getting started

```sh
mise install      # Node.js, pnpm, and what the specifications need
pnpm install
pnpm run check    # formatting, lint, types, and unit tests
```

| Command                     | What it does                                                   |
| --------------------------- | -------------------------------------------------------------- |
| `pnpm run test`             | Unit tests. They need no backend                               |
| `pnpm run test:integration` | Integration tests and examples, on every backend that responds |
| `pnpm run spec`             | Model-checks `spec/`                                           |
| `pnpm run spec:traces`      | Regenerates the traces that the unit tests replay              |
| `pnpm run format`           | Formats everything with oxfmt                                  |

With `CONTAINERTS_BACKEND=docker` or `apple`, the integration tests only use
that backend, and fail if it does not respond. CI runs them on Docker. Run them
on Apple Container yourself when you change something about it, because hosted
runners cannot.

## Guidelines

- Keep the runtime dependencies at zero.
- Prefer the simple solution. Do not add options, fallbacks, or checks for
  situations that cannot occur.
- Comments explain why, not what.
- Use `type` for the shape of data. An `interface` is a contract to implement,
  such as `Runner` or `WaitStrategy`.
- Whatever differs between the backends belongs in a dialect. Do not guess how
  a backend words an error: record its output in `test/fixtures`.
- A change to how containers are created, shared, or deleted starts in `spec/`.
  Add an ablation for each new safeguard, and regenerate the traces.
- Unit tests use the fake backend instead of mocking single functions.
- Add user-visible changes to `CHANGELOG.md`.

## Pull requests

Keep them small, use imperative commit subjects, and say which backends you
tested.

## Releases

Set the version in `package.json` and `CHANGELOG.md` with a pull request. After
merging it, push a tag such as `v0.1.0`. Once CI has passed for the tag,
`release.yml` publishes the package to npm.
