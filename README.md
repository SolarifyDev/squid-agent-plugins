# squid-agent-plugins

Skills, plugins and MCP configuration that connect AI coding agents to a [Squid](https://github.com/SolarifyDev/Squid) server. Squid serves its tools over MCP at `/mcp`; this repository tells each agent harness how to reach it.

## Before you start

Set two environment variables in the shell your agent runs from. Use a Squid-specific name for the key: some harnesses blank out credential-like names such as `ANTHROPIC_API_KEY` in remote headers.

```sh
export SQUID_URL=http://localhost:5000
export SQUID_API_KEY=<your Squid API key>
```

Create an API key in Squid for the user the agent acts as. Never commit it.

## Install

Plugin and extension packages (Claude Code marketplace, Codex plugin, Gemini CLI extension) are not published yet. Until then, add the server to your harness by hand with the snippets below.

<!-- BEGIN GENERATED: install -->
Each snippet points at `http://localhost:5000/mcp` and reads the key from `SQUID_API_KEY`. Replace the URL for a remote server.

### Claude Code

Project `.mcp.json`, or pass the inner server object to `claude mcp add-json squid '<json>'`. Source: [`templates/claude-code-mcp.json`](templates/claude-code-mcp.json).

```json
{
  "mcpServers": {
    "squid": {
      "type": "http",
      "url": "http://localhost:5000/mcp",
      "headers": {
        "X-API-KEY": "${SQUID_API_KEY}"
      }
    }
  }
}
```

### Codex CLI / IDE

Append to `~/.codex/config.toml`. Source: [`templates/codex-config.toml`](templates/codex-config.toml).

```toml
[mcp_servers.squid]
url = "http://localhost:5000/mcp"
env_http_headers = { "X-API-KEY" = "SQUID_API_KEY" }
```

### VS Code / Copilot

Workspace `.vscode/mcp.json`; VS Code prompts for the key and stores it securely. Source: [`templates/vscode-mcp.json`](templates/vscode-mcp.json).

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "squid_api_key",
      "description": "X-API-KEY for squid",
      "password": true
    }
  ],
  "servers": {
    "squid": {
      "type": "http",
      "url": "http://localhost:5000/mcp",
      "headers": {
        "X-API-KEY": "${input:squid_api_key}"
      }
    }
  }
}
```

### Cursor

`.cursor/mcp.json` or `~/.cursor/mcp.json`. Source: [`templates/cursor-mcp.json`](templates/cursor-mcp.json).

```json
{
  "mcpServers": {
    "squid": {
      "url": "http://localhost:5000/mcp",
      "headers": {
        "X-API-KEY": "${env:SQUID_API_KEY}"
      }
    }
  }
}
```

One-click install: [Add to Cursor](cursor://anysphere.cursor-deeplink/mcp/install?name=squid&config=eyJ1cmwiOiJodHRwOi8vbG9jYWxob3N0OjUwMDAvbWNwIiwiaGVhZGVycyI6eyJYLUFQSS1LRVkiOiIke2VudjpTUVVJRF9BUElfS0VZfSJ9fQ==)

<!-- END GENERATED: install -->

## Compatibility

Tested combinations of harness, harness version and Squid version will be listed here.

| Harness          | Harness version | Squid version | Confirmation path |
|------------------|-----------------|---------------|-------------------|
| _not yet tested_ |                 |               |                   |

## Development

The install snippets in `templates/` and the generated section of this README are rendered from `servers.template.json`. Edit that file (or `scripts/generate.ts`), never the generated output.

```sh
npm run generate     # rewrite templates/ and the README install section
npm run check        # fail if any generated file is stale (CI runs this)
npm run lint:skills  # check skills/*/SKILL.md against the Agent Skills spec (CI runs this)
```

Requires Node.js 22.18 or later (runs TypeScript directly, no dependencies).

## License

[MIT](LICENSE)
