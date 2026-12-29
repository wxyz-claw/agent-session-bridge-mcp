# Changelog

## 0.3.0-rc.4 — Opt-in CLI login

- Add a dedicated ChatGPT login option for Codex CLI 0.173.0. Local loopback stays the default. No credentials are supplied or exported by the bridge.
- Require a local identity check, explicit destination review and per-turn consent. Reject changed routes and detected changes of account.
- Request no execution environments on thread creation and every turn. Cover login behavior with synthetic data and test the signed-out path with the official CLI.
- Preserve the control core, nine MCP tools, SQLite schema and local project format.

## 0.3.0-rc.3 — Local installation

- Add a packaged stdio self-test, version reporting and absolute host configuration.
- Bind new installations to a local project and require explicit review of each native prompt and optional bounded file. Preserve existing unconfigured commands and SQLite schema 3.
- Prevent CLI lookups from silently creating a missing store. Document upgrades and rollback.
- Add isolated native interoperability checks with synthetic loopback responses, including concurrent sessions and targeted cancellation.
- Keep the 0.3.0-rc.1 control core and MIT license unchanged.

## 0.3.0-rc.2 — Source preview

- Introduce the Agent Session Bridge MCP name and `agent-session-bridge-mcp` executable. Start with a fresh state directory for this preview.
- Preserve history confirmation when a completion precedes its start reply and a cancellation races it.
- Keep the prior native turn available after a confirmed pre-send timeout. An unknown outcome still blocks continuation.
- Clarify model inheritance, durable setup and receipt recovery. The shared core keeps the same 0.3.0-rc.1 implementation and type declarations. Its package name and README have changed.

## 0.3.0-rc.1 — Local release candidate

- Added disk-backed native sessions, explicit follow-ups, bounded waits and session pagination.
- Added optional model selection and verified native history before resume.
- Extracted a separately packaged control library and added core and session regressions.
- Upgraded SQLite to version 3. Stop old clients and back up the entire state directory first. Existing one-turn tasks retain their receipts.

## 0.2.0 — Unreleased

- Added one-turn local Codex App Server support, a no-turn probe and a loopback integration check with synthetic model responses.
- Added separate approval, launch and expired-worker recovery. Record uncertain submissions as unknown and verify cancellation against runtime events.
- Allowed independent native threads under the same workspace label. Simulation behavior is unchanged.
- Upgraded SQLite state to version 2. Stop old clients and back up the database before first use.
- Added the MIT license. Registry publication remains disabled.

## 0.1.0 — Local preview

- Introduced a stdio MCP server, operator CLI, synchronous task API and deterministic simulations.
- Added SQLite receipts, pagination, replay checks, a fixed-work benchmark and offline installation smoke tests.
