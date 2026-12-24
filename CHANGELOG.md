# Changelog

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-24

### Added

- `run`, `Client`, and `Container` for throwaway containers on Apple Container
  and Docker.
- Readiness strategies in `@hirokazumiyaji/container-ts/wait`.
- Containers shared between processes with `reuse`, and `pruneReuseGroup`.
- Docker networks with `createNetwork`.
- A reaper that cleans up after killed processes, and `prune` for the rest.
