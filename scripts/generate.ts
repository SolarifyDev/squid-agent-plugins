// Renders every harness package, install snippet, skill copy and generated README section from servers.template.json, package.json and skills/.
// Usage: node scripts/generate.ts [--check]
//   --check  exit 1 if any generated file is missing, differs from what would be written, or is no longer generated.

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

type Variable = { title: string; description: string; example?: string; secret?: boolean };
type ServerTemplate = { name: string; url: string; headers: Record<string, string>; variables: Record<string, Variable>; instances: Record<string, string> };
type PackageInfo = { version: string; description: string; license: string; author: { name: string; url: string }; homepage: string; repository: string; keywords: string[] };
type Header = { name: string; envVar: string };
type Server = { name: string; url: string; headers: Header[] };
type Context = { template: ServerTemplate; pkg: PackageInfo; server: Server; instances: Server[] };
type Output = [file: string, content: string];
type Section = { marker: string; render: (ctx: Context) => string };

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const envReference = /^\$\{([A-Z][A-Z0-9_]*)\}$/;
const envPlaceholder = /\$\{([A-Z][A-Z0-9_]*)\}/g;
const keyShapedLiteral = /API-[A-Z0-9]{8,}/;
const codexPluginDir = "plugins/codex";
const codexCategory = "Coding";

// Directories whose every file is generated: a file there that the generator no longer writes is stale.
const managedDirs = ["templates", `${codexPluginDir}/skills`];

// ── Source ───────────────────────────────────────────────────────────

function readText(file: string): string {
  return readFileSync(join(root, file), "utf8");
}

function loadTemplate(): ServerTemplate {
  const template = JSON.parse(readText("servers.template.json")) as ServerTemplate;

  for (const field of ["name", "url", "headers", "variables", "instances"] as const)
    if (!template[field]) throw new Error(`servers.template.json: missing "${field}"`);

  return template;
}

function loadPackage(): PackageInfo {
  return JSON.parse(readText("package.json")) as PackageInfo;
}

function substitute(text: string, reference: (envVar: string) => string): string {
  return text.replace(envPlaceholder, (_, name: string) => reference(name));
}

function urlVariable(template: ServerTemplate): string {
  const names = [...template.url.matchAll(envPlaceholder)].map((match) => match[1]);
  if (names.length !== 1) throw new Error(`servers.template.json: url must use exactly one variable (the server's base URL), found ${names.length}`);
  return names[0];
}

function declared(template: ServerTemplate, name: string): Variable {
  const variable = template.variables[name];
  if (!variable) throw new Error(`servers.template.json: \${${name}} is used but variables.${name} is not declared`);
  return variable;
}

function exampleUrl(template: ServerTemplate): string {
  const name = urlVariable(template);
  const example = declared(template, name).example;
  if (!example) throw new Error(`servers.template.json: variables.${name}.example is required`);
  return example;
}

function resolveHeaders(template: ServerTemplate): Header[] {
  return Object.entries(template.headers).map(([name, value]) => {
    const match = envReference.exec(value);
    if (!match) throw new Error(`servers.template.json: header ${name} must be an env reference like \${VAR}, never a literal`);
    if (!declared(template, match[1]).secret) throw new Error(`servers.template.json: variables.${match[1]} carries a header credential and must set "secret": true`);
    return { name, envVar: match[1] };
  });
}

function envPrefix(serverName: string): string {
  return serverName.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

// squid-prod keeps the template's header names but reads SQUID_PROD_API_KEY instead of SQUID_API_KEY.
function buildInstance(template: ServerTemplate, base: Server, name: string, baseUrl: string): Server {
  const basePrefix = `${envPrefix(base.name)}_`;
  const rename = (envVar: string) => `${envPrefix(name)}_${envVar.startsWith(basePrefix) ? envVar.slice(basePrefix.length) : envVar}`;
  return { name, url: substitute(template.url, () => baseUrl), headers: base.headers.map((h) => ({ name: h.name, envVar: rename(h.envVar) })) };
}

function buildContext(): Context {
  const template = loadTemplate();
  const server = { name: template.name, url: substitute(template.url, () => exampleUrl(template)), headers: resolveHeaders(template) };
  const instances = Object.entries(template.instances).map(([name, url]) => buildInstance(template, server, name, url));
  return { template, pkg: loadPackage(), server, instances };
}

function repoSlug(pkg: PackageInfo): string {
  return new URL(pkg.repository).pathname.replace(/^\/|\.git$/g, "");
}

// ── Rendering helpers ────────────────────────────────────────────────

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

function headersWith(server: Server, reference: (envVar: string) => string): Record<string, string> {
  return Object.fromEntries(server.headers.map((h) => [h.name, reference(h.envVar)]));
}

function byName(servers: Server[], entry: (server: Server) => unknown): Record<string, unknown> {
  return Object.fromEntries(servers.map((server) => [server.name, entry(server)]));
}

function envVarList(server: Server): string {
  return server.headers.map((h) => `\`${h.envVar}\``).join(", ");
}

// ── Claude Code ──────────────────────────────────────────────────────

function claudeCodeEntry(server: Server): Record<string, unknown> {
  return { type: "http", url: server.url, headers: headersWith(server, (v) => `\${${v}}`) };
}

function claudeCodeMcp(servers: Server[]): string {
  return json({ mcpServers: byName(servers, claudeCodeEntry) });
}

function userConfigKey(envVar: string): string {
  return envVar.toLowerCase();
}

function userConfigOption(variable: Variable): Record<string, unknown> {
  const extra = variable.secret ? { sensitive: true } : { default: variable.example };
  return { type: "string", title: variable.title, description: variable.description, required: true, ...extra };
}

// The plugin reads the URL and key from its own user config (key kept in the system keychain), not from the shell.
// The server sits inline in plugin.json: a root .mcp.json would also load as an unresolvable project server for anyone working in this repository.
function claudePluginServers({ template }: Context): Record<string, unknown> {
  const reference = (envVar: string) => `\${user_config.${userConfigKey(envVar)}}`;
  const headers = Object.fromEntries(Object.entries(template.headers).map(([name, value]) => [name, substitute(value, reference)]));
  return { [template.name]: { type: "http", url: substitute(template.url, reference), headers } };
}

function claudePluginManifest(ctx: Context): string {
  const { template, pkg } = ctx;
  const userConfig = Object.fromEntries(Object.entries(template.variables).map(([name, variable]) => [userConfigKey(name), userConfigOption(variable)]));
  return json({ name: template.name, version: pkg.version, description: pkg.description, author: pkg.author, homepage: pkg.homepage, repository: pkg.repository, license: pkg.license, keywords: pkg.keywords, userConfig, mcpServers: claudePluginServers(ctx) });
}

function claudeMarketplace({ template, pkg }: Context): string {
  return json({ name: template.name, owner: pkg.author, description: pkg.description, plugins: [{ name: template.name, source: "./", description: pkg.description }] });
}

function claudeCodeOutputs(ctx: Context): Output[] {
  return [
    [".claude-plugin/plugin.json", claudePluginManifest(ctx)],
    [".claude-plugin/marketplace.json", claudeMarketplace(ctx)],
    ["templates/claude-code-mcp.json", claudeCodeMcp([ctx.server])]
  ];
}

function claudeCodeSection(ctx: Context): string {
  const slug = repoSlug(ctx.pkg);
  const name = ctx.template.name;
  const addJson = `claude mcp add-json ${name} '${JSON.stringify(claudeCodeEntry(ctx.server))}'`;
  return `### Claude Code

Install the plugin. It asks for the Squid URL and API key and keeps the key in the system keychain, not in \`settings.json\`. The plugin brings the MCP server and the \`${name}\` skill.

${fence("text", `/plugin marketplace add ${slug}\n/plugin install ${name}@${name}`)}
From a shell: \`claude plugin marketplace add ${slug}\`, then \`claude plugin install ${name}@${name}\`.

Without the plugin, add the server yourself (the single quotes keep \`\${${ctx.server.headers[0].envVar}}\` for Claude Code to read at connect time) and copy the skill as described in [Skill without a plugin](#skill-without-a-plugin):

${fence("sh", addJson)}
For a project-scoped server, commit [\`templates/claude-code-mcp.json\`](templates/claude-code-mcp.json) as \`.mcp.json\`.
`;
}

// ── Codex ────────────────────────────────────────────────────────────

function codexToml(servers: Server[]): string {
  return servers.map((server) => `[mcp_servers.${tomlKey(server.name)}]\nurl = "${server.url}"\nenv_http_headers = { ${server.headers.map((h) => `"${h.name}" = "${h.envVar}"`).join(", ")} }\n`).join("\n");
}

function tomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

// Codex plugin MCP files take a fixed url with no variable expansion and no per-user override, so a packaged server could only ever
// point at one address. The Codex plugin therefore carries the skill only; the server goes in config.toml, where the user sets the URL.
function codexPluginManifest({ template, pkg }: Context): string {
  const interfaceFields = { displayName: "Squid", shortDescription: "Deploy and manage applications on a Squid server", developerName: pkg.author.name, category: codexCategory, websiteURL: pkg.homepage };
  const description = "The Squid skill for Codex. Add the Squid MCP server to config.toml (see the README).";
  return json({ name: template.name, version: pkg.version, description, keywords: pkg.keywords, skills: "./skills/", interface: interfaceFields });
}

function codexMarketplace({ template }: Context): string {
  const plugin = { name: template.name, source: { source: "local", path: `./${codexPluginDir}` }, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: codexCategory };
  return json({ name: template.name, interface: { displayName: "Squid" }, plugins: [plugin] });
}

// Codex plugin paths must stay inside the plugin folder, so the skill is copied, not referenced.
function skillCopies(destination: string): Output[] {
  return listFiles("skills").map((file) => [`${destination}/${file}`, readText(file)]);
}

function codexOutputs(ctx: Context): Output[] {
  return [
    [`${codexPluginDir}/.codex-plugin/plugin.json`, codexPluginManifest(ctx)],
    [".agents/plugins/marketplace.json", codexMarketplace(ctx)],
    ...skillCopies(codexPluginDir),
    ["templates/codex-config.toml", codexToml([ctx.server])]
  ];
}

function codexSection(ctx: Context): string {
  const slug = repoSlug(ctx.pkg);
  const name = ctx.template.name;
  const bearer = ctx.server.headers[0].envVar;
  return `### Codex CLI / IDE

Add the server to \`~/.codex/config.toml\` (or \`.codex/config.toml\` in a trusted project). Source: [\`templates/codex-config.toml\`](templates/codex-config.toml).

${fence("toml", codexToml([ctx.server]))}
Or from a shell, sending the key as \`Authorization: Bearer\` (Squid accepts both):

${fence("sh", `codex mcp add ${name} --url ${ctx.server.url} --bearer-token-env-var ${bearer}`)}
Then install the skill as a Codex plugin:

${fence("sh", `codex plugin marketplace add ${slug}\ncodex plugin add ${name}@${name}`)}
The Codex plugin carries only the skill. Codex reads a plugin's MCP server with a fixed URL and no variable expansion, so it could not point at your server; the server entry above stays in \`config.toml\`. Without the plugin, copy the skill into \`~/.agents/skills/squid/\` as described in [Skill without a plugin](#skill-without-a-plugin).
`;
}

// ── VS Code / Copilot ────────────────────────────────────────────────

// The mcpServers format (workspace .mcp.json, ~/.copilot/mcp-config.json) has the same shape and ${VAR} syntax as Claude Code.
const copilotMcp = claudeCodeMcp;

function vscodeInputId(envVar: string): string {
  return envVar.toLowerCase();
}

function vscodeEditorMcp(servers: Server[]): string {
  const inputs = servers.flatMap((server) => server.headers.map((h) => ({ type: "promptString", id: vscodeInputId(h.envVar), description: `${h.name} for ${server.name}`, password: true })));
  return json({ inputs, servers: byName(servers, (server) => ({ type: "http", url: server.url, headers: headersWith(server, (v) => `\${input:${vscodeInputId(v)}}`) })) });
}

function vscodeOutputs(ctx: Context): Output[] {
  return [
    ["templates/copilot-mcp.json", copilotMcp([ctx.server])],
    ["templates/vscode-mcp.json", vscodeEditorMcp([ctx.server])]
  ];
}

function vscodeSection(ctx: Context): string {
  return `### VS Code / Copilot

User-wide in \`~/.copilot/mcp-config.json\` (read by VS Code and the Copilot CLI), or in a workspace \`.mcp.json\`. Source: [\`templates/copilot-mcp.json\`](templates/copilot-mcp.json).

${fence("json", copilotMcp([ctx.server]))}
Or use the editor format, \`.vscode/mcp.json\`, where VS Code prompts for the key once and keeps it in its secret storage. Source: [\`templates/vscode-mcp.json\`](templates/vscode-mcp.json).

${fence("json", vscodeEditorMcp([ctx.server]))}`;
}

// ── Cursor ───────────────────────────────────────────────────────────

function cursorEntry(server: Server): Record<string, unknown> {
  return { url: server.url, headers: headersWith(server, (v) => `\${env:${v}}`) };
}

function cursorMcp(servers: Server[]): string {
  return json({ mcpServers: byName(servers, cursorEntry) });
}

function cursorDeeplink(server: Server): string {
  const config = Buffer.from(JSON.stringify(cursorEntry(server))).toString("base64");
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=${encodeURIComponent(server.name)}&config=${encodeURIComponent(config)}`;
}

function cursorOutputs(ctx: Context): Output[] {
  return [["templates/cursor-mcp.json", cursorMcp([ctx.server])]];
}

function cursorSection(ctx: Context): string {
  return `### Cursor

\`.cursor/mcp.json\` or \`~/.cursor/mcp.json\`. Source: [\`templates/cursor-mcp.json\`](templates/cursor-mcp.json).

${fence("json", cursorMcp([ctx.server]))}
One-click install: [Add to Cursor](${cursorDeeplink(ctx.server)})
`;
}

// ── Gemini CLI ───────────────────────────────────────────────────────

// Gemini CLI resolves \${VAR} in the manifest from the extension's settings (sensitive ones from the keychain) before the shell environment.
function geminiSetting(name: string, variable: Variable): Record<string, unknown> {
  return { name: variable.title, description: variable.description, envVar: name, ...(variable.secret ? { sensitive: true } : {}) };
}

function geminiExtension({ template, pkg }: Context): string {
  const server = { type: "http", url: template.url, headers: template.headers };
  const settings = Object.entries(template.variables).map(([name, variable]) => geminiSetting(name, variable));
  return json({ name: template.name, version: pkg.version, description: pkg.description, mcpServers: { [template.name]: server }, settings });
}

function geminiOutputs(ctx: Context): Output[] {
  return [["gemini-extension.json", geminiExtension(ctx)]];
}

function geminiSection(ctx: Context): string {
  const header = ctx.server.headers[0];
  const name = ctx.template.name;
  return `### Gemini CLI

Install the extension. It asks for the Squid URL and API key (the key goes to the system keychain) and brings the MCP server and the \`${name}\` skill.

${fence("sh", `gemini extensions install ${ctx.pkg.homepage}`)}
Without the extension (the single quotes keep \`\${${header.envVar}}\` for Gemini CLI to resolve when it loads its settings):

${fence("sh", `gemini mcp add --scope user --transport http --header '${header.name}: \${${header.envVar}}' ${name} ${ctx.server.url}`)}
Google stopped serving Gemini CLI to Google AI Pro, Ultra and free individual accounts on June 18, 2026; it still runs with a paid Gemini API key ([announcement](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)). Its successor is [Antigravity](https://antigravity.google/docs/mcp).
`;
}

// ── Other harnesses ──────────────────────────────────────────────────

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function yamlHeaders(server: Server, indent: string, reference: (envVar: string) => string): string {
  return server.headers.map((h) => `${indent}${yamlString(h.name)}: ${yamlString(reference(h.envVar))}\n`).join("");
}

function opencodeConfig(servers: Server[]): string {
  const entry = (server: Server) => ({ type: "remote", url: server.url, oauth: false, headers: headersWith(server, (v) => `{env:${v}}`) });
  return json({ $schema: "https://opencode.ai/config.json", mcp: { servers: byName(servers, entry) } });
}

function gooseConfig(servers: Server[]): string {
  const entry = (server: Server) => `  ${server.name}:\n    enabled: true\n    type: streamable_http\n    name: ${server.name}\n    uri: ${yamlString(server.url)}\n    headers:\n${yamlHeaders(server, "      ", (v) => `\${${v}}`)}    timeout: 300\n`;
  return `extensions:\n${servers.map(entry).join("")}`;
}

function clineSettings(servers: Server[]): string {
  return json({ mcpServers: byName(servers, (server) => ({ type: "streamableHttp", url: server.url, headers: headersWith(server, (v) => `\${${v}}`), disabled: false, autoApprove: [] })) });
}

function continueBlock(servers: Server[]): string {
  const entry = (server: Server) => `  - name: ${server.name}\n    type: streamable-http\n    url: ${yamlString(server.url)}\n    requestOptions:\n      headers:\n${yamlHeaders(server, "        ", (v) => `\${{ secrets.${v} }}`)}`;
  return `name: Squid\nversion: 0.0.1\nschema: v1\nmcpServers:\n${servers.map(entry).join("")}`;
}

function antigravityConfig(servers: Server[]): string {
  return json({ mcpServers: byName(servers, (server) => ({ serverUrl: server.url, headers: headersWith(server, (v) => `\${${v}}`) })) });
}

function otherOutputs(ctx: Context): Output[] {
  return [
    ["templates/opencode.json", opencodeConfig([ctx.server])],
    ["templates/goose-config.yaml", gooseConfig([ctx.server])],
    ["templates/cline_mcp_settings.json", clineSettings([ctx.server])],
    ["templates/continue-squid.yaml", continueBlock([ctx.server])],
    ["templates/antigravity-mcp_config.json", antigravityConfig([ctx.server])]
  ];
}

// Said wherever a harness documents headers but not variable expansion inside them.
function unverifiedExpansion(harness: string, server: Server): string {
  return `${harness} does not document variable expansion in header values, so whether it sends the value of ${envVarList(server)} or the literal text is unverified. If Squid answers 401, the text was sent as is; do not paste the key into the file instead, and please report it.`;
}

function opencodeSection(ctx: Context): string {
  const header = ctx.server.headers[0];
  return `### OpenCode

Add to \`opencode.json\` in the project or to \`~/.config/opencode/opencode.json\`. \`oauth: false\` stops OpenCode from trying OAuth against an API-key server. Source: [\`templates/opencode.json\`](templates/opencode.json).

${fence("json", opencodeConfig([ctx.server]))}
Or from a shell: \`opencode mcp add ${ctx.server.name} --url ${ctx.server.url} --header '${header.name}={env:${header.envVar}}'\`, then add \`"oauth": false\` to the entry.
`;
}

function gooseSection(ctx: Context): string {
  return `### Goose

Add under \`extensions:\` in \`~/.config/goose/config.yaml\`, or run \`goose configure\` and choose a remote extension (Streamable HTTP). Source: [\`templates/goose-config.yaml\`](templates/goose-config.yaml).

${fence("yaml", gooseConfig([ctx.server]))}
${unverifiedExpansion("Goose", ctx.server)}
`;
}

function clineSection(ctx: Context): string {
  return `### Cline

In Cline, open MCP Servers, then Configure MCP Servers, and add the entry to \`cline_mcp_settings.json\` (Cline CLI: \`~/.cline/data/settings/cline_mcp_settings.json\`). Keep \`"type": "streamableHttp"\`; without it Cline uses the legacy SSE transport. Source: [\`templates/cline_mcp_settings.json\`](templates/cline_mcp_settings.json).

${fence("json", clineSettings([ctx.server]))}
${unverifiedExpansion("Cline", ctx.server)}
`;
}

function continueSection(ctx: Context): string {
  const header = ctx.server.headers[0];
  return `### Continue

Save as \`.continue/mcpServers/squid.yaml\` in the workspace. Continue resolves \`\${{ secrets.${header.envVar} }}\` from a \`.env\` file (workspace root, \`.continue/.env\` or \`~/.continue/.env\`); only the Continue CLI also reads the shell environment. Keep that \`.env\` file out of version control. Source: [\`templates/continue-squid.yaml\`](templates/continue-squid.yaml).

${fence("yaml", continueBlock([ctx.server]))}
Continue documents \`requestOptions\` for \`streamable-http\` MCP servers and \`headers\` inside \`requestOptions\` for models; that the headers apply to MCP requests is unverified.
`;
}

function antigravitySection(ctx: Context): string {
  return `### Antigravity

Add to \`~/.gemini/config/mcp_config.json\` (all workspaces) or \`.agents/mcp_config.json\` (one workspace). Antigravity uses \`serverUrl\` and supports only Streamable HTTP. Source: [\`templates/antigravity-mcp_config.json\`](templates/antigravity-mcp_config.json).

${fence("json", antigravityConfig([ctx.server]))}
${unverifiedExpansion("Antigravity", ctx.server)}
`;
}

// ── README sections ──────────────────────────────────────────────────

function fence(language: string, body: string): string {
  return `\`\`\`${language}\n${body}${body.endsWith("\n") ? "" : "\n"}\`\`\`\n`;
}

function installSection(ctx: Context): string {
  const intro = `Each snippet points at \`${ctx.server.url}\` and reads the key from ${envVarList(ctx.server)}. Replace the URL for a remote server.\n`;
  return [intro, claudeCodeSection(ctx), codexSection(ctx), vscodeSection(ctx), cursorSection(ctx), geminiSection(ctx), opencodeSection(ctx), gooseSection(ctx), clineSection(ctx), continueSection(ctx), antigravitySection(ctx)].join("\n");
}

function multiInstanceSection(ctx: Context): string {
  const names = ctx.instances.map((s) => `\`${s.name}\``).join(" and ");
  const keys = ctx.instances.map(envVarList).join(" and ");
  return `Add one server entry per Squid server, each with its own name, URL and key variable: here ${names}, reading ${keys}. The tool names are the same on every server; the harness shows which server each tool belongs to, and the skill confirms the server before any change.

Claude Code (\`.mcp.json\`, or one \`claude mcp add-json\` per entry):

${fence("json", claudeCodeMcp(ctx.instances))}
VS Code / Copilot (\`mcpServers\` format) takes the same entries. Codex (\`~/.codex/config.toml\`):

${fence("toml", codexToml(ctx.instances))}`;
}

const sections: Section[] = [
  { marker: "install", render: installSection },
  { marker: "multi-instance", render: multiInstanceSection }
];

function spliceSection(readme: string, marker: string, body: string): string {
  const begin = `<!-- BEGIN GENERATED: ${marker} -->`;
  const end = `<!-- END GENERATED: ${marker} -->`;
  const from = readme.indexOf(begin);
  const to = readme.indexOf(end);
  if (from < 0 || to < from) throw new Error(`README.md: missing ${begin} / ${end} markers`);
  return `${readme.slice(0, from)}${begin}\n${body}\n${readme.slice(to)}`;
}

function readmeOutput(ctx: Context): Output {
  return ["README.md", sections.reduce((readme, section) => spliceSection(readme, section.marker, section.render(ctx)), readText("README.md"))];
}

// ── Output ───────────────────────────────────────────────────────────

function buildOutputs(ctx: Context): Map<string, string> {
  return new Map([...claudeCodeOutputs(ctx), ...codexOutputs(ctx), ...vscodeOutputs(ctx), ...cursorOutputs(ctx), ...geminiOutputs(ctx), ...otherOutputs(ctx), readmeOutput(ctx)]);
}

function ensureWellFormed(outputs: Map<string, string>): void {
  for (const [file, content] of outputs) {
    if (keyShapedLiteral.test(content)) throw new Error(`${file}: contains an API-key-shaped literal`);
    if (file.endsWith(".json")) JSON.parse(content);
  }
}

function listFiles(dir: string): string[] {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1));
}

function findOrphans(outputs: Map<string, string>): string[] {
  return managedDirs.flatMap(listFiles).filter((file) => !outputs.has(file));
}

function findStale(outputs: Map<string, string>): string[] {
  const changed = [...outputs].filter(([file, content]) => !existsSync(join(root, file)) || readText(file) !== content).map(([file]) => file);
  return [...changed, ...findOrphans(outputs)];
}

function writeOutputs(outputs: Map<string, string>): void {
  for (const file of findOrphans(outputs)) rmSync(join(root, file));

  for (const [file, content] of outputs) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
}

function main(): void {
  const outputs = buildOutputs(buildContext());
  ensureWellFormed(outputs);

  if (!process.argv.includes("--check")) return writeOutputs(outputs);

  const stale = findStale(outputs);
  if (stale.length === 0) return console.log("Generated files are up to date.");

  console.error(`Stale generated files (run \`npm run generate\`):\n  ${stale.join("\n  ")}`);
  process.exit(1);
}

main();
