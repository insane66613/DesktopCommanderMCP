# Optional local HTTP MCP transport

The maintained stdio MCP server can also be accessed through an opt-in JSON-response Streamable HTTP bridge. The historical `remote-dc` HTTP feature is selectively implemented without sharing MCP Server instances across clients.

## Start

From a checked-out source tree:

```powershell
npm run build
npm run start:http
```

After installation, the package exposes `desktop-commander-http` as a separate executable. It uses `dist/index.js` from the same package, not a second installed service.

Defaults: `127.0.0.1:3032/mcp` and `127.0.0.1:3032/health`. Configuration is via `DESKCOMMAND_HTTP_HOST`, `DESKCOMMAND_HTTP_PORT`, `DESKCOMMAND_HTTP_MAX_SESSIONS`, `DESKCOMMAND_HTTP_REQUEST_TIMEOUT_MS`, `DESKCOMMAND_HTTP_IDLE_MS`, and comma-separated exact `DESKCOMMAND_HTTP_ALLOWED_ORIGINS`. Browser requests with an Origin are rejected unless their Origin matches the listener or the explicit allowlist; non-browser MCP SDK clients generally omit Origin. The host defaults to loopback; no reverse proxy, tunnel, or service restart is needed.

## Capabilities and limitations

Each HTTP session owns a separate stdio child process and its own MCP client identity. The adapter forwards the original JSON-RPC initialize, tool and prompt messages, retaining the existing 29-tool behavior. This is a sessionful JSON-response-only compatibility subset tested against MCP protocol 2025-03-26 using TypeScript SDK 1.32.x. It supports POST /mcp, DELETE /mcp and a JSON health endpoint. GET /mcp returns 405: server-initiated SSE, backend-to-client sampling/elicitation requests, resumable event streams, and full OAuth are not implemented. Any backend-initiated JSON-RPC request is rejected rather than mistaken for a client response. Clients must support this JSON mode. This is not a general-purpose WebSocket or older SSE adapter.

This process-per-session implementation trades memory and startup cost for isolation from the maintained singleton server. The default cap is eight live backend children including those still closing; an expired or timed-out session is invalidated, direct child exits are observed before capacity is released, and idle sessions expire after completed activity. Backend process cleanup does not imply termination of arbitrary OS descendants launched by tools. Keep the bridge on loopback. If external access is needed, use a separately managed authenticated proxy and validate client interoperability before exposure.

## Acceptance

```powershell
npm run test:http
```

The SDK-client test launches an isolated ephemeral port, initializes two independent clients, verifies distinct backend PIDs, discovers all 29 tools, exercises parallel environment calls, tests invalid-session and capacity handling, and verifies cleanup. A separate deterministic fake-backend test checks late-response ID reuse after timeouts, closing-child capacity accounting, Origin handling, malformed JSON and idle expiry after response completion. It does not modify the protected production runtime on ports 3020/3022.

This is a new selective transport implementation, not a wholesale merge of the historical OAuth or tunnel prototype files.
