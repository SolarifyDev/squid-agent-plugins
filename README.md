# squid-agent-plugins

[Squid](https://github.com/SolarifyDev/Squid)'s MCP tools and the `squid` skill, packaged for AI coding agents.

## Before you start

You need two things:

1. **Your Squid URL**, for example `http://localhost:5000`.
2. **An API key of type "AI agent"**: in Squid open **My Profile & API Keys → My API Keys → New API Key** and choose **AI agent key**. The agent acts with your permissions; high-risk changes need a preview and your confirmation.

Set them in the shell your agent runs from:

```sh
export SQUID_URL=http://localhost:5000
export SQUID_API_KEY=<your AI agent key>
```

Never put the key in a file. The configs below read it from `SQUID_API_KEY` (keep that name: some harnesses blank out credential-like names such as `ANTHROPIC_API_KEY` in headers); the Claude Code plugin and Gemini CLI extension ask for it and keep it in the system keychain.

## Pick your harness

<!-- BEGIN GENERATED: install -->
| Harness | Install | Skill |
| --- | --- | --- |
| [Claude Code](#claude-code) | Plugin: `/plugin install squid@squid` | In the plugin |
| [Codex](#codex) | [`templates/codex.toml`](templates/codex.toml) | Plugin `squid@squid`, or `~/.agents/skills/squid` |
| [VS Code / Copilot](#vs-code--copilot) | [`templates/copilot.json`](templates/copilot.json) | `~/.copilot/skills/squid` |
| [Cursor](#cursor) | [Add to Cursor](cursor://anysphere.cursor-deeplink/mcp/install?name=squid&config=eyJ1cmwiOiJodHRwOi8vbG9jYWxob3N0OjUwMDAvbWNwIiwiaGVhZGVycyI6eyJYLUFQSS1LRVkiOiIke2VudjpTUVVJRF9BUElfS0VZfSJ9fQ%3D%3D) or [`templates/cursor.json`](templates/cursor.json) | `~/.cursor/skills/squid` |
| [Antigravity](#antigravity) | [`templates/antigravity.json`](templates/antigravity.json) | `~/.gemini/config/skills/squid` |
| [Gemini CLI](#gemini-cli) | Extension: `gemini extensions install https://github.com/SolarifyDev/squid-agent-plugins` | In the extension |
| [OpenCode](#opencode) | [`templates/opencode.json`](templates/opencode.json) | `~/.agents/skills/squid` |
| [Goose](#goose) | [`templates/goose.yaml`](templates/goose.yaml) | `~/.agents/skills/squid` |
| [Cline](#cline) | [`templates/cline.json`](templates/cline.json) | `~/.cline/skills/squid` |
| [Continue](#continue) | [`templates/continue.yaml`](templates/continue.yaml) | None documented |

Snippets point at `http://localhost:5000/mcp`; replace it with your `SQUID_URL`. Each reads the key from `SQUID_API_KEY` at connect time.

To add the skill by hand, copy the folder into the path the table names:

```sh
git clone --depth 1 https://github.com/SolarifyDev/squid-agent-plugins
cp -R squid-agent-plugins/skills/squid ~/.agents/skills/squid
```

### Claude Code

```text
/plugin marketplace add SolarifyDev/squid-agent-plugins
/plugin install squid@squid
```

The plugin asks for the URL and key (the key goes to the system keychain) and brings the server and the skill. From a shell: `claude plugin marketplace add SolarifyDev/squid-agent-plugins`, then `claude plugin install squid@squid`.

Without the plugin, add the server (the single quotes keep `${SQUID_API_KEY}` for Claude Code to expand at connect time) or commit [`templates/claude-code.json`](templates/claude-code.json) as `.mcp.json`, and copy the skill to `~/.claude/skills/squid`:

```sh
claude mcp add-json squid '{"type":"http","url":"http://localhost:5000/mcp","headers":{"X-API-KEY":"${SQUID_API_KEY}"}}'
```

### Codex

Add to `~/.codex/config.toml` (or `.codex/config.toml` in a trusted project), from [`templates/codex.toml`](templates/codex.toml):

```toml
[mcp_servers.squid]
url = "http://localhost:5000/mcp"
env_http_headers = { "X-API-KEY" = "SQUID_API_KEY" }
```

Or `codex mcp add squid --url http://localhost:5000/mcp --bearer-token-env-var SQUID_API_KEY` (sends the key as `Authorization: Bearer`). Then the skill:

```sh
codex plugin marketplace add SolarifyDev/squid-agent-plugins
codex plugin add squid@squid
```

The Codex plugin carries only the skill: Codex reads a plugin's MCP server with a fixed URL, so the server stays in `config.toml`.

### VS Code / Copilot

Add to `~/.copilot/mcp-config.json` (VS Code and the Copilot CLI) or a workspace `.mcp.json`, from [`templates/copilot.json`](templates/copilot.json):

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

Skill: copy to `~/.copilot/skills/squid` or `.github/skills/squid`. Unverified: the Copilot CLI expanding `${VAR}` inside `headers`. VS Code's `.vscode/mcp.json` (`servers` format) belongs to its deprecated Local harness; use the files above.

### Cursor

[Add to Cursor](cursor://anysphere.cursor-deeplink/mcp/install?name=squid&config=eyJ1cmwiOiJodHRwOi8vbG9jYWxob3N0OjUwMDAvbWNwIiwiaGVhZGVycyI6eyJYLUFQSS1LRVkiOiIke2VudjpTUVVJRF9BUElfS0VZfSJ9fQ%3D%3D), or add to `~/.cursor/mcp.json` or `.cursor/mcp.json` from [`templates/cursor.json`](templates/cursor.json):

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

Skill: copy to `~/.cursor/skills/squid` or `~/.agents/skills/squid`.

### Antigravity

Add to `~/.gemini/config/mcp_config.json` (all workspaces) or `.agents/mcp_config.json` (one workspace), from [`templates/antigravity.json`](templates/antigravity.json). Antigravity uses `serverUrl` and only Streamable HTTP.

```json
{
  "mcpServers": {
    "squid": {
      "serverUrl": "http://localhost:5000/mcp",
      "headers": {
        "X-API-KEY": "${SQUID_API_KEY}"
      }
    }
  }
}
```

Skill: copy to `~/.gemini/config/skills/squid` or `.agents/skills/squid`. Unverified: Antigravity documents headers but not variable expansion in them. If Squid answers 401, `SQUID_API_KEY` was sent as literal text; report it rather than pasting the key into the file.

### Gemini CLI

```sh
gemini extensions install https://github.com/SolarifyDev/squid-agent-plugins
```

The extension asks for the URL and key (the key goes to the system keychain) and brings the server and the skill. Without the extension, add the server (the single quotes keep `${SQUID_API_KEY}` for Gemini CLI to expand) and copy the skill to `~/.agents/skills/squid`:

```sh
gemini mcp add --scope user --transport http --header 'X-API-KEY: ${SQUID_API_KEY}' squid http://localhost:5000/mcp
```

MCP servers stay disabled in folders Gemini CLI does not trust. Google stopped serving Gemini CLI to Google AI Pro, Ultra and free individual accounts on June 18, 2026; it still runs with a paid Gemini API key ([announcement](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)).

### OpenCode

Add to `opencode.json` in the project or `~/.config/opencode/opencode.json`, from [`templates/opencode.json`](templates/opencode.json). `oauth: false` stops OpenCode trying OAuth against an API-key server.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "squid": {
        "type": "remote",
        "url": "http://localhost:5000/mcp",
        "oauth": false,
        "headers": {
          "X-API-KEY": "{env:SQUID_API_KEY}"
        }
      }
    }
  }
}
```

Or `opencode mcp add squid --url http://localhost:5000/mcp --header 'X-API-KEY={env:SQUID_API_KEY}'`, then add `"oauth": false` to the entry. Skill: copy to `~/.agents/skills/squid`.

### Goose

Add under `extensions:` in `~/.config/goose/config.yaml` from [`templates/goose.yaml`](templates/goose.yaml), or run `goose configure` and add a remote extension (Streamable HTTP).

```yaml
extensions:
  squid:
    enabled: true
    type: streamable_http
    name: squid
    uri: "http://localhost:5000/mcp"
    headers:
      "X-API-KEY": "${SQUID_API_KEY}"
    timeout: 300
```

Skill: copy to `~/.agents/skills/squid`. Unverified: Goose documents headers but not variable expansion in them. If Squid answers 401, `SQUID_API_KEY` was sent as literal text; report it rather than pasting the key into the file.

### Cline

In Cline open MCP Servers, then Configure MCP Servers, and add the entry from [`templates/cline.json`](templates/cline.json) to `cline_mcp_settings.json` (Cline CLI: `~/.cline/data/settings/cline_mcp_settings.json`). Keep `"type": "streamableHttp"`; without it Cline uses legacy SSE.

```json
{
  "mcpServers": {
    "squid": {
      "type": "streamableHttp",
      "url": "http://localhost:5000/mcp",
      "headers": {
        "X-API-KEY": "${SQUID_API_KEY}"
      },
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

Skill: copy to `~/.cline/skills/squid`. Unverified: Cline documents headers but not variable expansion in them. If Squid answers 401, `SQUID_API_KEY` was sent as literal text; report it rather than pasting the key into the file.

### Continue

Save [`templates/continue.yaml`](templates/continue.yaml) as `.continue/mcpServers/squid.yaml`. Continue reads `${{ secrets.SQUID_API_KEY }}` from a `.env` file (workspace root, `.continue/.env` or `~/.continue/.env`; only the Continue CLI also reads the shell environment); keep that file out of version control.

```yaml
name: Squid
version: 0.0.1
schema: v1
mcpServers:
  - name: squid
    type: streamable-http
    url: "http://localhost:5000/mcp"
    requestOptions:
      headers:
        "X-API-KEY": "${{ secrets.SQUID_API_KEY }}"
```

No documented skills folder. Unverified: Continue documents `requestOptions.headers` for models, not explicitly for MCP servers.

<!-- END GENERATED: install -->

## Any other harness / build your own

Any MCP client can use Squid directly:

- **Endpoint**: `POST {SQUID_URL}/mcp`, Streamable HTTP, stateless (no session; `GET` and `DELETE` answer 405).
- **Auth**: `X-API-KEY: <key>`, or `Authorization: Bearer <key>` for clients that only offer a bearer field.
- **Space**: optional `X-Space-Id: <id>` header picks the default space; without it the agent chooses through `squid_get_context`.
- **Tools**: discover them with `tools/list`; all are named `squid_*`. Call `squid_get_context` first and check `agentContractVersion` against the skill's `squid-agent-contract`.
- **Skill**: [`skills/squid`](skills/squid) is a standard [Agent Skills](https://agentskills.io/specification) folder. Without skills support, load `SKILL.md` (and the `references/` it points to when needed) as system or rules context.
- **Confirmation**: high-risk changes need a person's approval, through the harness's own tool approval or MCP elicitation.
- **Without MCP**: call the REST API under `{SQUID_URL}/api/v2` with the same key; its OpenAPI document is `GET {SQUID_URL}/api/openapi/v2.json`.

## Several Squid servers

<!-- BEGIN GENERATED: multi-instance -->
One entry per server, each with its own name, URL and key variable (here `squid-prod` and `squid-staging`, reading `SQUID_PROD_API_KEY` and `SQUID_STAGING_API_KEY`). Tool names are the same on every server; the harness shows which server a tool belongs to, and the skill confirms the server before any change. Claude Code and VS Code / Copilot:

```json
{
  "mcpServers": {
    "squid-prod": {
      "type": "http",
      "url": "https://squid.example.com/mcp",
      "headers": {
        "X-API-KEY": "${SQUID_PROD_API_KEY}"
      }
    },
    "squid-staging": {
      "type": "http",
      "url": "https://squid-staging.example.com/mcp",
      "headers": {
        "X-API-KEY": "${SQUID_STAGING_API_KEY}"
      }
    }
  }
}
```

Codex:

```toml
[mcp_servers.squid-prod]
url = "https://squid.example.com/mcp"
env_http_headers = { "X-API-KEY" = "SQUID_PROD_API_KEY" }

[mcp_servers.squid-staging]
url = "https://squid-staging.example.com/mcp"
env_http_headers = { "X-API-KEY" = "SQUID_STAGING_API_KEY" }
```

<!-- END GENERATED: multi-instance -->

## Compatibility

Config formats were checked against each harness's documentation in December 2026; anything not confirmed is marked "Unverified" above. Tested combinations of harness, harness version and Squid version will be listed here; please report yours.

| Harness          | Harness version | Squid version | Confirmation path |
|------------------|-----------------|---------------|-------------------|
| _not yet tested_ |                 |               |                   |

## Development

Every harness file is generated from `servers.template.json` (server name, URL, headers, variables, example instances), `package.json` (version, metadata) and `skills/`: the Claude Code plugin (`.claude-plugin/`), the Gemini CLI extension (`gemini-extension.json`), the Codex plugin (`plugins/codex/`, `.agents/plugins/marketplace.json`), the snippets in `templates/<harness>.<ext>` and the generated sections of this README. Edit the sources or `scripts/generate.ts`, never the output.

```sh
npm run generate     # rewrite every generated file
npm run check        # fail if any generated file is stale (CI)
npm run lint:skills  # check skills/*/SKILL.md against the Agent Skills spec (CI)
```

Requires Node.js 22.18 or later (runs TypeScript directly, no dependencies).

## License

[MIT](LICENSE)
