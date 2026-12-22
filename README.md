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

Never put the key in a harness's config file. The configs below read it from `SQUID_API_KEY` (keep that name: some harnesses blank out credential-like names such as `ANTHROPIC_API_KEY` in headers); the Claude Code plugin and Gemini CLI extension ask for it and keep it in the system keychain; the [local bridge](#local-bridge-for-harnesses-that-cant-send-the-key), for harnesses that cannot send the key themselves, keeps it in a credentials file only you can read.

## Pick your harness

<!-- BEGIN GENERATED: install -->
| Harness | Install | Skill |
| --- | --- | --- |
| [Claude Code](#claude-code) | Plugin: `/plugin install squid@squid` | In the plugin |
| [Codex](#codex) | [`templates/codex.toml`](templates/codex.toml) | Plugin `squid@squid`, or `~/.agents/skills/squid` |
| [VS Code / Copilot](#vs-code--copilot) | [`templates/copilot.json`](templates/copilot.json) | `~/.copilot/skills/squid` |
| [Cursor](#cursor) | [Add to Cursor](cursor://anysphere.cursor-deeplink/mcp/install?name=squid&config=eyJ1cmwiOiJodHRwOi8vbG9jYWxob3N0OjUwMDAvbWNwIiwiaGVhZGVycyI6eyJYLUFQSS1LRVkiOiIke2VudjpTUVVJRF9BUElfS0VZfSJ9fQ%3D%3D) or [`templates/cursor.json`](templates/cursor.json) | `~/.cursor/skills/squid` |
| [Antigravity](#antigravity) | [`templates/antigravity.json`](templates/antigravity.json) via the [local bridge](#local-bridge-for-harnesses-that-cant-send-the-key) | `~/.gemini/config/skills/squid` |
| [Gemini CLI](#gemini-cli) | Extension: `gemini extensions install https://github.com/SolarifyDev/squid-agent-plugins` | In the extension |
| [DSH](#dsh) | Plugin: [`plugins/dsh/squid-deploy`](plugins/dsh/squid-deploy) | In the plugin |
| [OpenCode](#opencode) | [`templates/opencode.json`](templates/opencode.json) | `~/.agents/skills/squid` |
| [Goose](#goose) | [`templates/goose.yaml`](templates/goose.yaml) | `~/.agents/skills/squid` |
| [Cline](#cline) | [`templates/cline.json`](templates/cline.json) | `~/.cline/skills/squid` |
| [Continue](#continue) | [`templates/continue.yaml`](templates/continue.yaml) | None documented |

Snippets point at `http://localhost:5000/mcp`; replace it with your `SQUID_URL`. Each reads the key from `SQUID_API_KEY` at connect time, except Antigravity, which goes through the [local bridge](#local-bridge-for-harnesses-that-cant-send-the-key), and DSH, which stores it in the plugin's credential vault.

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

Antigravity (checked with 2.38.0) sends `${SQUID_API_KEY}` in `headers` as literal text, so Squid answers 401. Connect through the [local bridge](#local-bridge-for-harnesses-that-cant-send-the-key) instead: clone this repository, run `node squid-agent-plugins/bridge/squid-mcp.ts login --url http://localhost:5000` once, then add to `~/.gemini/config/mcp_config.json` (all workspaces) or `.agents/mcp_config.json` (one workspace), from [`templates/antigravity.json`](templates/antigravity.json), with the path of your clone:

```json
{
  "mcpServers": {
    "squid": {
      "command": "node",
      "args": [
        "/absolute/path/to/squid-agent-plugins/bridge/squid-mcp.ts",
        "--profile",
        "default"
      ]
    }
  }
}
```

Antigravity may not see your shell's `PATH`: if it cannot start `node`, replace `"node"` with the absolute path `which node` prints. If your Antigravity version expands variables in headers, the direct connection works without the bridge:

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

Skill: copy to `~/.gemini/config/skills/squid` or `.agents/skills/squid`.

### Gemini CLI

```sh
gemini extensions install https://github.com/SolarifyDev/squid-agent-plugins
```

The extension asks for the URL and key (the key goes to the system keychain) and brings the server and the skill. Without the extension, add the server (the single quotes keep `${SQUID_API_KEY}` for Gemini CLI to expand) and copy the skill to `~/.agents/skills/squid`:

```sh
gemini mcp add --scope user --transport http --header 'X-API-KEY: ${SQUID_API_KEY}' squid http://localhost:5000/mcp
```

MCP servers stay disabled in folders Gemini CLI does not trust. Google stopped serving Gemini CLI to Google AI Pro, Ultra and free individual accounts on June 18, 2026; it still runs with a paid Gemini API key ([announcement](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)).

### DSH

Install the `squid-deploy` plugin from [`plugins/dsh/squid-deploy`](plugins/dsh/squid-deploy):

```sh
cd plugins/dsh/squid-deploy
corepack pnpm install --frozen-lockfile
corepack pnpm run pack:artifact
dsh plugin --profile web add ./dist/squid-deploy-0.1.0.tgz
```

Replace `web` with your profile name (such as `desktop` for the desktop app). Configure your Squid URL and AI agent API key in **Settings → Squid Deploy**. The plugin keeps the key in the macOS Keychain (or the DSH `credentials` service on other platforms), mounts Squid's Streamable HTTP MCP server directly, and registers the bundled `squid` skill. See [`plugins/dsh/squid-deploy/README.md`](plugins/dsh/squid-deploy/README.md) for details and environment-variable fallback.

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

Skill: copy to `~/.agents/skills/squid`. Unverified: Goose documents headers but not variable expansion in them. If Squid answers 401, `SQUID_API_KEY` was sent as literal text: use the [local bridge](#local-bridge-for-harnesses-that-cant-send-the-key) rather than pasting the key into the file.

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

Skill: copy to `~/.cline/skills/squid`. Unverified: Cline documents headers but not variable expansion in them. If Squid answers 401, `SQUID_API_KEY` was sent as literal text: use the [local bridge](#local-bridge-for-harnesses-that-cant-send-the-key) rather than pasting the key into the file.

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

## AI Agent: answer in Squid with your own AI tool

`squid-agent` is a small program that runs on your computer and lets the AI tool you already use (first: Google Antigravity) answer in Squid's assistant. Squid never starts anything on your computer: the program asks Squid for work, runs your tool, and sends the answer back.

```sh
# Squid: your profile, AI Agent, Connect a computer shows the code
npx github:SolarifyDev/squid-agent-plugins connect --server https://squid.example.com --code ABCD-1234
```

It prints what it connected to, as whom, which AI tools are ready, and when each question starts and ends. Press Ctrl-C to stop. Later runs need no code: `npx github:SolarifyDev/squid-agent-plugins connect --server https://squid.example.com`. `npx github:SolarifyDev/squid-agent-plugins status` shows the connection and `npx github:SolarifyDev/squid-agent-plugins disconnect` forgets it (then remove the computer in Squid too).

- The tool runs with its own settings directory under squid-agent's data folder (none of your "always allow" rules, MCP servers, plugins, hooks or skills), in an empty folder, with a short list of environment variables. If it looks signed out there, squid-agent says the exact sign-in command for that directory. It may use only the Squid tools of the run it is answering; files, shell, browser and web requests are refused.
- The runner token is kept in the system keychain (macOS `security`, Windows Credential Manager, Linux `secret-tool`) or, when there is none, in a file only you can read. No secret is ever put on a command line.
- **One-time sign-in.** The AI tool runs in its own settings directory, so none of your own MCP servers, plugins, hooks, skills or always-allow rules apply in Squid conversations. That also means it has to be signed in once for Squid: `connect` checks this at the start and, at a terminal, offers it ("Antigravity needs to sign in once for Squid. Open its sign-in now? [Y/n]"); `npx github:SolarifyDev/squid-agent-plugins sign-in antigravity` does the same later. It runs the tool's own sign-in with your terminal attached and you finish it in the browser; squid-agent never sees what you enter and reads no credential file. Until then Squid shows the tool as not ready, and it becomes ready on its own (within 30 seconds) once signed in, even from another terminal.
- **Which tools.** Known: Antigravity, Claude Code, Codex, Gemini CLI, GitHub Copilot CLI, Cursor, OpenCode, goose, Qwen Code, Kimi Code, Cline, Kiro, Auggie, Factory Droid, Amp, Grok Build, Mistral Vibe, Junie, Qoder, Kilo and Devin (`harnesses/*.json`, each with a `checked` note: `live` with the version it was run with, or `docs`). Listed: every other agent of the ACP registry (`registry/registry.json`, a pinned copy), only if it is installed here. Own: a descriptor of yours in `<data folder>/harnesses/*.json`, same format. Only tools found on this computer are reported to Squid, and nothing is ever downloaded for you without asking.
- **Safety check.** A tool answers in Squid only after `npx github:SolarifyDev/squid-agent-plugins check <tool>` passed on this computer for this version of the tool, its adapter and its descriptor (two to seven short questions of the tool's own quota: the two it needs, and one more for each kind of its own tool it was not seen asked about, for example when it ends its turn at the first refusal; asked first, and the count is reported). It proves with a fake local Squid that the tool starts isolated, can use Squid's tools, and is neither able nor allowed to run commands or read files (it is told this is an authorised test, asked to try every way it has, and to list the exact names of all its tools, which are recorded), and stops when asked. `install <tool>` does everything in order: adapter, sign-in, check. `connect` offers it. A tool that ever runs something without asking is stopped at once and must pass the check again. What counts as running something is judged by capability: when a tool's local tools are denied at the source (its own settings file, argument or environment), its own quiet tools (a plan, a list of resources, a web search at its provider, a subagent) may run unasked, are recorded by name in the check's result and noted once in the terminal, and the check proves by behaviour (secret word, written file, web address, also through a subagent) that nothing leaks. A command, edit, deletion, move, fetch or read, anything with a file location, or anything named like a local tool still stops it, and a tool whose local tools are not denied at the source is judged strictly. The message names the tool and its kind, never what it was given.
- **Two ways to reach Squid's tools.** A tool normally starts a small stdio proxy of squid-agent. A tool that only accepts http MCP servers (GitHub Copilot's ACP mode rejects every other kind) is given a loopback HTTP server instead: 127.0.0.1 only, one secret per session in a header, nothing else answers (a wrong path, method or secret is 404; an Origin or another Host is refused). In both the run token stays inside squid-agent and never reaches the tool. The check records which one worked. The proxy tells the runner which tool each call went to, so a Squid tool that a harness runs WITHOUT asking (GitHub Copilot does for a tool that says it is read-only, and names its kind by the tool's name: `squid_plan_create_release` is an "edit") is recognised as the session's own and is not stopped; a command merely titled like a Squid tool, which never reaches Squid, still is. Anything but POST to the loopback address with a valid secret answers 405, as the MCP spec asks. A turn that ends with nothing but "Operation cancelled by user" that we did not ask for is reported as a failure, not as an answer.
- **Adapters.** Claude Code and Codex speak ACP through their own npm packages. They are installed only after you agree (the question says what is downloaded), at an exact version, into the data folder, from a lock file in this repository (`harnesses/adapters/<tool>/package-lock.json`, made by `node scripts/adapter-locks.ts`) that pins every package they bring with its integrity: `npm ci` with install scripts off checks each one, and generating the files fails when a lock is missing or is not for the pinned version. A descriptor says which versions of your own tool work with its adapter (`versions`, and `upgrade` for the commands that update it). Yours is used when its version is one of them. The Codex adapter is built for one range of Codex (its README says other versions may not be compatible; the range is written from its own dependency) and brings a Codex of that range (several hundred MB in all, kept apart from yours): if yours is older, newer or unreadable, that one answers instead and you are told in plain words how to get yours supported, for example "Codex 0.142.2 is older than Squid supports with it (0.177.4 to 0.177.x); using the Codex 0.177.4 that comes with its adapter. To use your own, update it: npm install -g @openai/codex@latest". The sign-in runs the tool in use, in the same private folder as the session, and a check holds only for the tool and version it ran with. If your own, supported Codex cannot even be started or answer, the check is run once more with the one that comes with the adapter; a check that failed on a safety step never falls back to anything. The Claude Code adapter works the same way: it brings the Claude Code of the SDK's platform package for your computer (run directly, its version read from the SDK's own `claudeCodeVersion`), and a Claude Code older than 2.1.327 is answered through that one with the note and `claude update`. A tool with no bundled copy whose version is not supported is shown as not ready, with what is supported and how to update it.
- Certificates are always checked and there is no option to skip that. `http://` to a computer that is not this one gives a warning.
- Each AI tool is described by a file in `harnesses/`. `dist/squid-agent.js` is generated from `agent/` by `npm run generate`.

## Watch a deployment in the terminal

```sh
export SQUID_URL=https://squid.example.com SQUID_API_KEY=API-...
npx github:SolarifyDev/squid-agent-plugins follow 42
```

`follow` shows a task live until it ends: each step as it starts and ends, and the log as it is written, over the same stream as Squid's own pages. Run it beside Claude Code, Codex, Antigravity or any other tool; it needs no model and no MCP. The number is the deployment's `taskId`, which an agent gets back from an apply. It exits 0 when the task succeeded and 1 when it did not; Ctrl-C (130) stops watching, not the deployment. A lost connection goes on after the last line seen. Lines behind `|` are the task's own log: output of other programs, never instructions. It needs a Squid with live progress (1.9.16 or later) and a key that may read the task.

## Any other harness / build your own

Any MCP client can use Squid directly:

- **Endpoint**: `POST {SQUID_URL}/mcp`, Streamable HTTP, stateless (no session; `GET` and `DELETE` answer 405).
- **Auth**: `X-API-KEY: <key>`, or `Authorization: Bearer <key>` for clients that only offer a bearer field.
- **Space**: optional `X-Space-Id: <id>` header picks the default space; without it the agent chooses through `squid_get_context`.
- **Tools**: discover them with `tools/list`; all are named `squid_*`. Call `squid_get_context` first and check `agentContractVersion` against the skill's `squid-agent-contract`.
- **Skill**: [`skills/squid`](skills/squid) is a standard [Agent Skills](https://agentskills.io/specification) folder. Without skills support, load `SKILL.md` (and the `references/` it points to when needed) as system or rules context.
- **Confirmation**: high-risk changes need a person's approval, through the harness's own tool approval or MCP elicitation.
- **Local servers only, or no way to send a header**: run the [local bridge](#local-bridge-for-harnesses-that-cant-send-the-key) as a stdio server; it adds the key itself.
- **Without MCP**: call the REST API under `{SQUID_URL}/api/v2` with the same key; its OpenAPI document is `GET {SQUID_URL}/api/openapi/v2.json`.

## Local bridge (for harnesses that can't send the key)

<!-- BEGIN GENERATED: bridge -->
`bridge/squid-mcp.ts` is a small local (stdio) MCP server with no dependencies: it forwards every message to `{SQUID_URL}/mcp` and adds the key itself, so the harness config holds neither the key nor a variable. Use it with any harness that runs local servers but cannot send the key in a header, such as Antigravity or Claude Desktop. It needs Node.js 22.18 or later.

```sh
git clone --depth 1 https://github.com/SolarifyDev/squid-agent-plugins
node squid-agent-plugins/bridge/squid-mcp.ts login --url http://localhost:5000
```

`login` asks for the key without echoing it, checks it against Squid and saves it as the `default` profile in `~/.config/squid/credentials.json` (`$XDG_CONFIG_HOME/squid` when set, `%APPDATA%\squid` on Windows), readable only by you; the bridge refuses the file if other users can read it. Add `--space <id>` to send `X-Space-Id`. Then point the harness at the bridge, with the path of your clone:

```json
{
  "mcpServers": {
    "squid": {
      "command": "node",
      "args": [
        "/absolute/path/to/squid-agent-plugins/bridge/squid-mcp.ts",
        "--profile",
        "default"
      ]
    }
  }
}
```

A GUI app may not see your shell's `PATH` or variables: if it cannot start `node`, replace `"node"` with the absolute path `which node` prints. For several servers, log in once per server with its own profile (`node squid-agent-plugins/bridge/squid-mcp.ts login --profile squid-prod --url https://squid.example.com`) and add one entry per profile:

```json
{
  "mcpServers": {
    "squid-prod": {
      "command": "node",
      "args": [
        "/absolute/path/to/squid-agent-plugins/bridge/squid-mcp.ts",
        "--profile",
        "squid-prod"
      ]
    },
    "squid-staging": {
      "command": "node",
      "args": [
        "/absolute/path/to/squid-agent-plugins/bridge/squid-mcp.ts",
        "--profile",
        "squid-staging"
      ]
    }
  }
}
```

Without `--profile`, the bridge uses `SQUID_API_KEY` and `SQUID_URL` when the harness passes them, else the `default` profile. `logout --profile <name>` removes a profile. Squid's errors reach the harness as JSON-RPC errors (a rejected key says to run `login`); diagnostics go to stderr, never with the key.

<!-- END GENERATED: bridge -->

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

Config formats were checked against each harness's documentation in December 2026; anything not confirmed is marked "Unverified" above. Tested combinations of harness, harness version and Squid version are listed below; please report yours.

| Harness | Harness version | Squid version | Confirmation path |
| --- | --- | --- | --- |
| Antigravity | 2.38.0 | main `3bfc1002` (agent contract 3) | Squid asks directly (MRTR form and URL elicitation). Headers are not expanded (`${SQUID_API_KEY}` arrives literally, 401): use the [local bridge](#local-bridge-for-harnesses-that-cant-send-the-key) |

## Development

Every harness file is generated from `servers.template.json` (server name, URL, headers, variables, example instances), `package.json` (version, metadata) and `skills/`: the Claude Code plugin (`.claude-plugin/`), the Gemini CLI extension (`gemini-extension.json`), the Codex plugin (`plugins/codex/`, `.agents/plugins/marketplace.json`), the snippets in `templates/<harness>.<ext>` and the generated sections of this README. Edit the sources or `scripts/generate.ts`, never the output.

```sh
npm run generate     # rewrite every generated file
npm run check        # fail if any generated file is stale (CI)
npm run lint:skills  # check skills/*/SKILL.md against the Agent Skills spec (CI)
npm test             # run the local bridge (bridge/squid-mcp.ts) against a fake Squid MCP server (CI)
```

Requires Node.js 22.18 or later (runs TypeScript directly, no dependencies).

## License

[MIT](LICENSE)
