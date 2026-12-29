# Agent Session Bridge MCP

Ask for a review of a code snippet from your MCP host. Approve each turn in a local terminal, keep working, then reconnect to read the answer or ask a follow-up in the same session.

**Source preview 0.3.0-rc.2** · Linux or macOS · Node.js 24.14+ with built-in SQLite · npm · no registry dependencies

The stdio server records tasks and operation receipts in SQLite. You can check status, wait, cancel and recover after a lost reply. If a submission has an unknown outcome, inspect the receipt before taking another action. Never replay uncertain work automatically.

Three simulations run offline. The experimental adapter is compatible with the [Codex CLI App Server](https://developers.openai.com/codex/app-server/). For model-backed turns you need a separately installed CLI and a trusted, keyless local server with a model that supports streaming `POST /v1/responses`. Follow the [runtime guide](docs/codex.md) before submitting a task. Each session uses an empty isolated working directory. Workspace labels grant no repository access. Supply only the snippet you want reviewed.

An earlier adapter revision exercised Codex CLI 0.173.0 with synthetic replies. The full standalone two-process native path, real model inference and end-to-end latency remain unverified for this preview. The offline tests use synthetic inputs. This independent project provides no account or subscription access and is not affiliated with or endorsed by OpenAI.

## Try it in a checkout

Use Linux or macOS with Node.js 24.14+ and npm. The package has no runtime dependencies. Some Node builds emit a SQLite warning on stderr.

```sh
npm run demo
```

The in-memory demo counts three words. It retries the request, approves it once and advances two simulated ticks. To check an installed Codex CLI without running a model, use `node src/cli.js probe local-test --codex "$(command -v codex)"`. See the [runtime guide](docs/codex.md) for a real task and the optional end-to-end fixture.

## Install from the reviewed source

Pack a local archive and install it in an empty consumer project. Nothing is fetched from a registry. This example uses a temporary folder. For a persistent setup, replace the `work=` line with `work="$(mktemp -d "$HOME/bridge-XXXXXXXX")"` and keep that private directory and its contents across restarts.

```sh
archive="$PWD/$(npm pack --offline --ignore-scripts --silent)"
work="$(mktemp -d)"
cd "$work"
printf '{"name":"example","private":true}\n' > package.json
npm install --offline --ignore-scripts --no-audit --no-fund "$archive"
bin="$PWD/node_modules/.bin/agent-session-bridge-mcp"
state="$PWD/tasks"
"$bin" demo
```

## Connect your MCP host

Use the absolute paths printed by `printf '%s\n' "$bin" "$state"` from the consumer project. Use a fresh private state directory outside the checkout. The server creates it under an existing private parent. The database filename changed for this preview. Keep earlier state directories separate and never resubmit work merely because an old receipt is missing. Adapt the outer key to your host.

```json
{
  "mcpServers": {
    "agent-session-bridge-mcp": {
      "command": "/absolute/path/to/node_modules/.bin/agent-session-bridge-mcp",
      "args": ["serve", "--state", "/absolute/path/to/tasks", "--owner", "sample"]
    }
  }
}
```

Ask the host to use `task_start` with this example. Replace `local-model` with a model your local service actually serves.

```json
{
  "operation": "review-1",
  "workspace": "example",
  "driver": "codex",
  "model": "local-model",
  "input": "Review this JavaScript function for empty input: const first = xs => xs[0]"
}
```

Use the [operator walkthrough](docs/codex.md#review-and-run) to inspect, approve and run it. The host can use `task_wait` or `task_status`, read the session with `session_read` and ask another question with `task_continue`. Pass the session’s `latestId` as the new request’s `id` and choose a fresh operation key. The operator reviews and launches each turn separately.

Use `task_list` to find tasks, `operation_status` to recover receipts and `task_cancel` to request an interrupt. Only simulations use `task_step`.

The bridge provides application-level tools over [MCP stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports). SQLite stores tasks and operation receipts. The CLI persists native thread history under the same state directory. No [ACP editor session](https://agentclientprotocol.com/get-started/introduction) or optional [MCP Tasks extension](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks) is required or implemented.

## Exercise receipts without a model

From the consumer project, run this simulation and inspect the result before deciding.

```sh
bridge_sample_call() { "$bin" call "$1" "$2" --state "$state" --owner sample; }
receipt=$(bridge_sample_call task_start '{"operation":"request-1","driver":"echo","workspace":"docs","input":"hello"}')
id=$(node -p 'JSON.parse(process.argv[1]).task.id' "$receipt")
bridge_sample_call task_status "{\"id\":\"$id\"}"
```

```sh
bridge_sample_call task_decide "{\"id\":\"$id\",\"operation\":\"approve-1\",\"decision\":\"approve\"}"
bridge_sample_call task_step "{\"id\":\"$id\",\"operation\":\"step-1\"}"
bridge_sample_call operation_status '{"operation":"request-1"}'
bridge_sample_call task_status "{\"id\":\"$id\"}"
```

The original receipt still shows `pending`. Current status shows `completed` with result `hello`. See the [contract](docs/contract.md) for idempotency, concurrency, timeouts and recovery. Check [security and data handling](SECURITY.md) before using real input.

## Verify from source

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run bench
npm run core:check
npm run smoke
```

The tests use synthetic subprocesses. The benchmark checks fixed amounts of simulation work and reports five warm samples. The smoke test packs and installs into a fresh empty consumer. The server uses the [control core](core/README.md) directly. Its version is independent of the CLI. Use `node scripts/pack-core.js /absolute/output/directory` from source to build the shared archive with its license. From source, see `docs/decisions.md` for the regression map and `CONTRIBUTING.md` for development guidelines. [MIT license](LICENSE).
