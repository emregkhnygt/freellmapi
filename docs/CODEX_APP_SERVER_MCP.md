# Codex App Server MCP bridge

The MCP server can optionally delegate a bounded task to a local Codex App Server process.

## Configuration

The bridge is disabled until a workspace is configured:

- `MCP_CODEX_WORKSPACE`: absolute path to the one repository/workspace Codex may access.
- `CODEX_CLI_PATH`: optional Codex executable path; defaults to `codex`.
- `MCP_CODEX_TIMEOUT_MS`: optional task timeout, 5,000–300,000 ms; defaults to 120,000 ms.
- `MCP_CODEX_ALLOW_WORKSPACE_WRITE`: set to `1` only when workspace writes are intentionally permitted.

The FreeLLMAPI Node process and the Codex executable must run in the same operating-system environment and be able to access the configured workspace. A Codex installation inside a separate PRoot/container is not automatically visible to the Node process; in that case the bridge remains unconfigured until a compatible executable/workspace boundary is provided.

## MCP tools

- `codex_status`: reports configuration only; it does not start Codex or inspect the workspace.
- `codex_run`: starts a fresh `codex app-server` process for one task, creates an ephemeral thread, waits for the completed turn, then stops the process.

`codex_run` accepts only a prompt and a mode:

- `read_only` (default): uses Codex's read-only sandbox.
- `workspace_write`: uses the workspace-write sandbox, but only when `MCP_CODEX_ALLOW_WORKSPACE_WRITE=1` is set by the server operator.

The tool does not accept a caller-supplied executable, shell command, working directory, environment, or arbitrary sandbox path. The workspace is fixed by server configuration. The task prompt is limited to 20,000 characters and the response is bounded.

## Security notes

The MCP endpoint is protected by the existing unified API key. Treat that key as a privileged credential: anyone who can call `codex_run` can consume the local Codex account's quota, and workspace-write mode can modify files inside the configured workspace. Keep the MCP endpoint private and the key secret. Do not expose workspace-write mode through an untrusted public tunnel.

This bridge does not bypass Codex authentication, plan limits, sandboxing, or local process availability. It does not install Codex, log in, repair daemon sockets, or configure a PRoot/container boundary.
