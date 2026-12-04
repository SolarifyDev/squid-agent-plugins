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

Each section below is one step for one harness. Plugins and extensions ask for the URL and key themselves; plain configuration snippets read the key from `SQUID_API_KEY` at connect time. Optionally add an `X-Space-Id` header with a space id to choose the default space; without it the agent picks the space through `squid_get_context`.

<!-- BEGIN GENERATED: install -->
Each snippet points at `http://localhost:5000/mcp` and reads the key from `SQUID_API_KEY`. Replace the URL for a remote server.

### Claude Code

Install the plugin. It asks for the Squid URL and API key and keeps the key in the system keychain, not in `settings.json`. The plugin brings the MCP server and the `squid` skill.

```text
/plugin marketplace add SolarifyDev/squid-agent-plugins
/plugin install squid@squid
```

From a shell: `claude plugin marketplace add SolarifyDev/squid-agent-plugins`, then `claude plugin install squid@squid`.

Without the plugin, add the server yourself (the single quotes keep `${SQUID_API_KEY}` for Claude Code to read at connect time) and copy the skill as described in [Skill without a plugin](#skill-without-a-plugin):

```sh
claude mcp add-json squid '{"type":"http","url":"http://localhost:5000/mcp","headers":{"X-API-KEY":"${SQUID_API_KEY}"}}'
```

For a project-scoped server, commit [`templates/claude-code-mcp.json`](templates/claude-code-mcp.json) as `.mcp.json`.

### Codex CLI / IDE

Add the server to `~/.codex/config.toml` (or `.codex/config.toml` in a trusted project). Source: [`templates/codex-config.toml`](templates/codex-config.toml).

```toml
[mcp_servers.squid]
url = "http://localhost:5000/mcp"
env_http_headers = { "X-API-KEY" = "SQUID_API_KEY" }
```

Or from a shell, sending the key as `Authorization: Bearer` (Squid accepts both):

```sh
codex mcp add squid --url http://localhost:5000/mcp --bearer-token-env-var SQUID_API_KEY
```

Then install the skill as a Codex plugin:

```sh
codex plugin marketplace add SolarifyDev/squid-agent-plugins
codex plugin add squid@squid
```

The Codex plugin carries only the skill. Codex reads a plugin's MCP server with a fixed URL and no variable expansion, so it could not point at your server; the server entry above stays in `config.toml`. Without the plugin, copy the skill into `~/.agents/skills/squid/` as described in [Skill without a plugin](#skill-without-a-plugin).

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

One-click install: [Add to Cursor](cursor://anysphere.cursor-deeplink/mcp/install?name=squid&config=eyJ1cmwiOiJodHRwOi8vbG9jYWxob3N0OjUwMDAvbWNwIiwiaGVhZGVycyI6eyJYLUFQSS1LRVkiOiIke2VudjpTUVVJRF9BUElfS0VZfSJ9fQ%3D%3D)

<!-- END GENERATED: install -->

## Multiple Squid servers

<!-- BEGIN GENERATED: multi-instance -->
Add one server entry per Squid server, each with its own name, URL and key variable: here `squid-prod` and `squid-staging`, reading `SQUID_PROD_API_KEY` and `SQUID_STAGING_API_KEY`. The tool names are the same on every server; the harness shows which server each tool belongs to, and the skill confirms the server before any change.

Claude Code (`.mcp.json`, or one `claude mcp add-json` per entry):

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

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.squid-prod]
url = "https://squid.example.com/mcp"
env_http_headers = { "X-API-KEY" = "SQUID_PROD_API_KEY" }

[mcp_servers.squid-staging]
url = "https://squid-staging.example.com/mcp"
env_http_headers = { "X-API-KEY" = "SQUID_STAGING_API_KEY" }
```

<!-- END GENERATED: multi-instance -->

## Skill without a plugin

Where a harness has no Squid package, copy the skill folder yourself. No install script runs code from the network.

```sh
git clone --depth 1 https://github.com/SolarifyDev/squid-agent-plugins
cp -R squid-agent-plugins/skills/squid ~/.agents/skills/squid   # Codex, Gemini CLI, OpenCode, Goose, VS Code and others that read ~/.agents/skills
cp -R squid-agent-plugins/skills/squid ~/.claude/skills/squid   # Claude Code
```

## What is verified

Config formats were checked against each harness's official documentation (and, where noted, its source or CLI) in December 2026. Anything not confirmed is marked so; please report results.

| Harness | Verified | Not verified |
| --- | --- | --- |
| Claude Code | Plugin manifest, `userConfig` with `sensitive` (keychain), `${user_config.*}` in plugin `.mcp.json`, marketplace with `source: "./"`, `${VAR}` in `url`/`headers` ([plugins reference](https://code.claude.com/docs/en/plugins-reference), [MCP](https://code.claude.com/docs/en/mcp)). `claude plugin validate .` passes | Install against a live Squid server |
| Codex CLI / IDE | `[mcp_servers]` with `url` + `env_http_headers` / `bearer_token_env_var`, `codex mcp add --url --bearer-token-env-var` ([MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli), [config reference](https://learn.chatgpt.com/docs/config-file/config-reference)); `.agents/plugins/marketplace.json` + `.codex-plugin/plugin.json` ([plugins](https://developers.openai.com/codex/plugins/build/), `openai/codex` source). Codex CLI 0.147.0, isolated `CODEX_HOME`: marketplace add, `codex plugin add squid@squid` and `codex mcp list` all succeed | Headers on the wire against a live Squid server; the plugin in the ChatGPT desktop app |

## Compatibility

Tested combinations of harness, harness version and Squid version will be listed here.

| Harness          | Harness version | Squid version | Confirmation path |
|------------------|-----------------|---------------|-------------------|
| _not yet tested_ |                 |               |                   |

## Development

Every harness file is generated: the plugin and extension manifests, `.mcp.json`, the snippets in `templates/`, the skill copies under `plugins/` and the generated sections of this README. The sources are `servers.template.json` (server name, URL, headers, variables, example instances), `package.json` (version and package metadata) and `skills/`. Edit those (or `scripts/generate.ts`), never the generated output.

```sh
npm run generate     # rewrite every generated file
npm run check        # fail if any generated file is stale (CI runs this)
npm run lint:skills  # check skills/*/SKILL.md against the Agent Skills spec (CI runs this)
```

Requires Node.js 22.18 or later (runs TypeScript directly, no dependencies).

## License

[MIT](LICENSE)
