# squid-deploy

Squid deployment server plugin for **DSH**.

English | [简体中文](README.zh-CN.md)

`squid-deploy` connects your DSH agent to a [Squid](https://github.com/SolarifyDev/Squid) server with:

- **Secure API key storage**: stores your AI Agent API key in the macOS Keychain (`squid-deploy`) on macOS or in the DSH `credentials` service on other platforms. Metadata in `connection.json` never stores the API key in plaintext.
- **Native Streamable HTTP MCP mounting**: automatically mounts `@deepseek-ai/dsh-mcp-client` (`transport: "streamable-http"`, `serverName: "squid"`) pointing at `${SQUID_URL}/mcp` with `X-API-KEY` and optional `X-Space-Id`. Re-mounts cleanly whenever you update credentials or switch default Space.
- **Bundled `squid` skill**: packages this repository's `skills/squid/` (single source of truth) and registers it on `ctx.skills`.
- **Bilingual Settings UI (`zh` / `en`)**: registers `settings.section` and `plugins.bundle.config`, syncing with DSH `ctx.locale`.

## Prerequisites

- Node.js `>= 22.19.0` with Corepack (`pnpm@9`)
- A DSH host with the `dsh` CLI (or DSH plugin loader)
- A reachable Squid server and an **AI agent** API key

## Build and Pack

```sh
cd plugins/dsh/squid-deploy
corepack pnpm install --frozen-lockfile
corepack pnpm run pack:artifact
```

The tarball is written to `plugins/dsh/squid-deploy/dist/squid-deploy-0.1.0.tgz`.

## Install Locally

```sh
dsh plugin --profile web add ./plugins/dsh/squid-deploy/dist/squid-deploy-0.1.0.tgz
dsh web
```

Replace `web` with your target profile name (for example `desktop` when installing into the desktop app). Then open **Settings → Squid Deploy** (or **设置 → Squid Deploy**) to enter your Squid URL and AI Agent API key, test the connection, and optionally choose a default Space.

## Headless / Environment Configuration

When no local credentials are saved, `squid-deploy` also supports read-only fallback configuration via `cordis.yml` (`baseUrl`, `apiKey`, `defaultSpaceId`, `skills`) or environment variables:

```sh
export SQUID_URL=http://localhost:5000
export SQUID_API_KEY=<your-ai-agent-key>
export SQUID_SPACE_ID=1
```

## Development

```sh
cd plugins/dsh/squid-deploy
corepack pnpm run typecheck
corepack pnpm test
corepack pnpm run build
```
