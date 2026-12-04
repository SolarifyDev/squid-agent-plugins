# Changelog

All notable changes to this project are documented here. Versions follow [Semantic Versioning](https://semver.org/) and are independent of Squid releases.

## Unreleased

- Scaffold the repository: `servers.template.json`, the `generate` script and CI.
- Add the `squid` skill (`skills/squid/`), which teaches any harness to drive Squid through its `squid_*` MCP tools, and a skill lint in CI.
- Add the Claude Code plugin and marketplace (`.claude-plugin/`): it asks for the Squid URL and API key (kept in the system keychain) and brings the MCP server and the `squid` skill. Every harness file is now generated from `servers.template.json`, `package.json` and `skills/`.
- Add the Codex plugin and marketplace (`plugins/codex/`, `.agents/plugins/marketplace.json`), which install the `squid` skill; the server stays in `config.toml`, now documented with `codex mcp add --bearer-token-env-var` as a one-line alternative.
- Add the Gemini CLI extension (`gemini-extension.json`): it asks for the Squid URL and API key (kept in the system keychain) and brings the MCP server and the `squid` skill from `skills/`.
- Add generated snippets for VS Code / Copilot (both formats), Cursor, OpenCode, Goose, Cline, Continue and Antigravity, a multi-instance example, and a README table of which config facts are verified and which are not. CI parses every YAML file and rejects API-key-shaped literals.
