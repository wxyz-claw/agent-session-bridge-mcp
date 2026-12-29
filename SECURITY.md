# Security policy

This release targets a trusted single-user development environment. There is no production support commitment or protection against hostile local processes.

## Operator and client

- Give the host only the MCP connection. Its nine tools cannot approve, launch, recover, select an executable or set an endpoint. The local operator controls those actions. The operator must inspect the exact task before deciding and launching.
- An owner name separates records. It cannot authenticate people. Any process with the same OS privileges or arbitrary command execution could access the database or issue operator commands. The bridge has no network-facing server, identity provider, quota or multi-user boundary. Do not expose it as a network service.
- Treat all task input and model output as untrusted text. Do not execute returned code, follow instructions embedded in output or paste arbitrary data into the shell. Keep inputs free of credentials and personal data.

## Project context

Use a stable, trusted local checkout and a separate private state directory. The operator can attach one non-hidden UTF-8 file of at most 16 KiB. Absolute paths, parent traversal, links and non-regular files are rejected. These checks assume that nobody is racing filesystem changes. A file extension or a confirmation digest does not make content safe. Review the bytes and destination before each launch. The local service and native history receive the selected text. It may be repeated in answers, including to the MCP host. The digest is a consistency check, not a credential.

## Runtime and state

- Use a trusted, independently installed CLI on a dedicated machine or in a disposable container. The subprocess receives a minimal environment. Each session starts with its own home, empty working directory and isolated Codex home. Subsequent turns reuse these directories. The bridge disables several tools, requests a read-only sandbox, rejects unexpected configuration and declines runtime permission requests. It does not implement OS isolation. System or managed settings may load before the handshake. A read-only sandbox can still allow file reads. Tool network restrictions do not govern all CLI or inference activity.
- The local model service receives the prompt and runtime context. Verify its operator, port, retention, model terms and network behavior. A loopback endpoint can still perform external requests. Use a genuinely local model, disable cloud routing and restrict network egress independently. The bridge has no key, subscription or login support.
- Keep the state directory outside any repository or synced folder. Inputs, answers and receipts stay in the database as plaintext until you retire the state directory. The CLI may also retain full transcripts, intermediate messages, logs and local state under `sessions/`. A resumed turn can send prior context to the endpoint. Verify the service again on every launch. A port number alone cannot establish its identity. CLI arguments may appear in process listings or shell history. Use a dedicated trusted parent with mode 0700 on the state directory and 0600 on its file. Monitor disk growth. Keep backups private.
- Persistent sessions remain on disk. Only probes and in-memory launches normally remove their temporary directory. A crash or `cleanupWarning` can leave runtime state in OS temporary storage. Inspect only your own stopped jobs before cleanup. A timeout or an unknown outcome does not prove an inference stopped.

Report problems privately to the maintainer or use the repository’s private vulnerability report form when enabled. Include an affected version, observed behavior and minimal synthetic reproduction. Never post credentials, databases, raw prompts or private logs publicly.
