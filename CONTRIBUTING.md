# Contributing

Use a supported Node.js release with built-in SQLite on Linux or macOS. No build or registry dependencies are required.

1. Reproduce changes with synthetic data in `test/`. Include a regression check. Never use real account or project data in fixtures.
2. Keep simulation drivers pure. For runtime changes, document the provider contract, approval boundary, submission evidence, cancellation behavior and crash recovery. Preserve concurrent independent native tasks.
3. Put shared decisions in `core/` and update the typed declarations and [regression map](docs/decisions.md). Keep persistence, identity verification and runtime configuration in adapters. For a shared decision change, bump the core version and each affected consumer. Keep the core version and bytes unchanged for an adapter-only release. Build the core archive from a checkout with `node scripts/pack-core.js /absolute/output/directory`. Pin the reviewed archive digest and version in every consumer.
4. Run `npm test`, `npm run core:check`, `npm run demo`, `npm run bench` and `npm run smoke`. Inspect work counts and package contents. For wire changes, run the optional [real CLI check](docs/codex.md#reproduce-the-wire-test) with a trusted, isolated installation and report the version.
5. Update the affected contract and changelog. Inspect `npm pack --dry-run --json` and keep the file allowlist narrow.

Contribute only material you have authority to license under the [MIT license](LICENSE). Exclude provider binaries, generated protocols, copied third-party source without clearance, credentials, personal configurations and historical fixtures. Follow [SECURITY.md](SECURITY.md) for private reports.
