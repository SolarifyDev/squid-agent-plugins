# Changelog

All notable changes to this project are documented here. Versions follow [Semantic Versioning](https://semver.org/) and are independent of Squid releases.

## Unreleased

- Scaffold the repository: `servers.template.json`, the `generate` script and CI.
- Add the `squid` skill (`skills/squid/`), which teaches any harness to drive Squid through its `squid_*` MCP tools, and a skill lint in CI.
- Add the Claude Code plugin and marketplace (`.claude-plugin/`): it asks for the Squid URL and API key (kept in the system keychain) and brings the MCP server and the `squid` skill. Every harness file is now generated from `servers.template.json`, `package.json` and `skills/`.
- Add the Codex plugin and marketplace (`plugins/codex/`, `.agents/plugins/marketplace.json`), which install the `squid` skill; the server stays in `config.toml`, now documented with `codex mcp add --bearer-token-env-var` as a one-line alternative.
- Add the Gemini CLI extension (`gemini-extension.json`): it asks for the Squid URL and API key (kept in the system keychain) and brings the MCP server and the `squid` skill from `skills/`.
- Add generated snippets for VS Code / Copilot (both formats), Cursor, OpenCode, Goose, Cline, Continue and Antigravity, a multi-instance example, and a README table of which config facts are verified and which are not. CI parses every YAML file and rejects API-key-shaped literals.
- Teach the `squid` skill the step-type catalog (`squid_list_step_types`, `squid_describe_step_type`), building a process from a repository, editing a person's step without disturbing it, secret slots (`{"$secret": …}`, `secretsNeeded`, `previewAgainWith`), uploading a build and publishing it in one narrated conversation (`squid_prepare_package_upload`, `squid_recommend_recipes`, `squid_plan_publish`), following tasks with `squid_wait_task`, and the error kinds and preview blocker codes those bring. The skill now needs agent contract 2 for these (contract 1 keeps reads, plans and deployments), places each step setting by its `commonProperties` location, uses secret markers directly in secret step properties, sends a person without a shell to the upload `pageUrl`, finds fields by their JSON-pointer `path`, and always follows `nextStep` first.
