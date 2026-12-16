// Renders every harness package, install snippet, skill copy and generated README section from servers.template.json, package.json and skills/.
// Usage: node scripts/generate.ts [--check]
//   --check  exit 1 if any generated file is missing, differs from what would be written, or is no longer generated.

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { agentOutputs } from "./bundle-agent.ts";

type Variable = { title: string; description: string; example?: string; secret?: boolean };
type ServerTemplate = { name: string; url: string; headers: Record<string, string>; variables: Record<string, Variable>; instances: Record<string, string> };
type PackageInfo = { version: string; description: string; license: string; author: { name: string; url: string }; homepage: string; repository: string; keywords: string[] };
type Header = { name: string; envVar: string };
type Server = { name: string; url: string; headers: Header[] };
type Context = { template: ServerTemplate; pkg: PackageInfo; server: Server; instances: Server[] };
type Output = [file: string, content: string];
type Harness = { title: string; install: string; skill: string; section: string };
type Section = { marker: string; render: (ctx: Context) => string };

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const envReference = /^\$\{([A-Z][A-Z0-9_]*)\}$/;
const envPlaceholder = /\$\{([A-Z][A-Z0-9_]*)\}/g;
const keyShapedLiteral = /API-[A-Z0-9]{8,}/;
const codexPluginDir = "plugins/codex";
const codexCategory = "Coding";

// Directories whose every file is generated: a file there that the generator no longer writes is stale.
const managedDirs = ["templates", codexPluginDir];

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

function fence(language: string, body: string): string {
  return `\`\`\`${language}\n${body}${body.endsWith("\n") ? "" : "\n"}\`\`\`\n`;
}

// Every plain-config snippet lives at templates/<harness>.<ext>, one file per harness.
function templatePath(harness: string, extension: string): string {
  return `templates/${harness}.${extension}`;
}

function templateLink(file: string): string {
  return `[\`${file}\`](${file})`;
}

function skillFolder(root: string): string {
  return `\`${root}/squid\``;
}

// Said wherever a harness documents headers but not variable expansion inside them.
function unverifiedExpansion(harness: string, server: Server): string {
  return `Unverified: ${harness} documents headers but not variable expansion in them. If Squid answers 401, ${envVarList(server)} was sent as literal text: use the ${bridgeLink("local bridge")} rather than pasting the key into the file.`;
}

// ── Claude Code ──────────────────────────────────────────────────────

const claudeCodeTemplate = templatePath("claude-code", "json");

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
    [claudeCodeTemplate, claudeCodeMcp([ctx.server])]
  ];
}

function claudeCodeHarness(ctx: Context): Harness {
  const slug = repoSlug(ctx.pkg);
  const name = ctx.template.name;
  const addJson = `claude mcp add-json ${name} '${JSON.stringify(claudeCodeEntry(ctx.server))}'`;
  const section = `${fence("text", `/plugin marketplace add ${slug}\n/plugin install ${name}@${name}`)}
The plugin asks for the URL and key (the key goes to the system keychain) and brings the server and the skill. From a shell: \`claude plugin marketplace add ${slug}\`, then \`claude plugin install ${name}@${name}\`.

Without the plugin, add the server (the single quotes keep \`\${${ctx.server.headers[0].envVar}}\` for Claude Code to expand at connect time) or commit ${templateLink(claudeCodeTemplate)} as \`.mcp.json\`, and copy the skill to ${skillFolder("~/.claude/skills")}:

${fence("sh", addJson)}`;
  return { title: "Claude Code", install: `Plugin: \`/plugin install ${name}@${name}\``, skill: "In the plugin", section };
}

// ── Codex ────────────────────────────────────────────────────────────

const codexTemplate = templatePath("codex", "toml");
const agentPluginsSchema = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";

function codexToml(servers: Server[]): string {
  return servers.map((server) => `[mcp_servers.${tomlKey(server.name)}]\nurl = "${server.url}"\nenv_http_headers = { ${server.headers.map((h) => `"${h.name}" = "${h.envVar}"`).join(", ")} }\n`).join("\n");
}

function tomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

// A portable Agent Plugins manifest at the plugin root, OpenAI presentation under extensions["com.openai"]; skills come from the root skills/.
// Codex plugin MCP files take a fixed url with no variable expansion and no per-user override, so a packaged server could only ever
// point at one address. The Codex plugin therefore carries the skill only; the server goes in config.toml, where the user sets the URL.
function codexPluginManifest({ template, pkg }: Context): string {
  const interfaceFields = { displayName: "Squid", shortDescription: "Deploy and manage applications on a Squid server", developerName: pkg.author.name, category: codexCategory, websiteURL: pkg.homepage };
  const description = "The Squid skill for Codex. Add the Squid MCP server to config.toml (see the README).";
  return json({ $schema: agentPluginsSchema, name: template.name, version: pkg.version, description, author: pkg.author, homepage: pkg.homepage, repository: pkg.repository, license: pkg.license, keywords: pkg.keywords, extensions: { "com.openai": { interface: interfaceFields } } });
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
    [`${codexPluginDir}/plugin.json`, codexPluginManifest(ctx)],
    [".agents/plugins/marketplace.json", codexMarketplace(ctx)],
    ...skillCopies(codexPluginDir),
    [codexTemplate, codexToml([ctx.server])]
  ];
}

function codexHarness(ctx: Context): Harness {
  const slug = repoSlug(ctx.pkg);
  const name = ctx.template.name;
  const section = `Add to \`~/.codex/config.toml\` (or \`.codex/config.toml\` in a trusted project), from ${templateLink(codexTemplate)}:

${fence("toml", codexToml([ctx.server]))}
Or \`codex mcp add ${name} --url ${ctx.server.url} --bearer-token-env-var ${ctx.server.headers[0].envVar}\` (sends the key as \`Authorization: Bearer\`). Then the skill:

${fence("sh", `codex plugin marketplace add ${slug}\ncodex plugin add ${name}@${name}`)}
The Codex plugin carries only the skill: Codex reads a plugin's MCP server with a fixed URL, so the server stays in \`config.toml\`.
`;
  return { title: "Codex", install: templateLink(codexTemplate), skill: `Plugin \`${name}@${name}\`, or ${skillFolder("~/.agents/skills")}`, section };
}

// ── VS Code / Copilot ────────────────────────────────────────────────

// The mcpServers format (workspace .mcp.json, ~/.copilot/mcp-config.json) has the same shape and ${VAR} syntax as Claude Code.
// .vscode/mcp.json (the "servers" format) belongs to VS Code's deprecated Local harness, so it is not offered.
const copilotTemplate = templatePath("copilot", "json");
const copilotMcp = claudeCodeMcp;

function copilotOutputs(ctx: Context): Output[] {
  return [[copilotTemplate, copilotMcp([ctx.server])]];
}

function copilotHarness(ctx: Context): Harness {
  const section = `Add to \`~/.copilot/mcp-config.json\` (VS Code and the Copilot CLI) or a workspace \`.mcp.json\`, from ${templateLink(copilotTemplate)}:

${fence("json", copilotMcp([ctx.server]))}
Skill: copy to ${skillFolder("~/.copilot/skills")} or \`.github/skills/squid\`. Unverified: the Copilot CLI expanding \`\${VAR}\` inside \`headers\`. VS Code's \`.vscode/mcp.json\` (\`servers\` format) belongs to its deprecated Local harness; use the files above.
`;
  return { title: "VS Code / Copilot", install: templateLink(copilotTemplate), skill: skillFolder("~/.copilot/skills"), section };
}

// ── Cursor ───────────────────────────────────────────────────────────

const cursorTemplate = templatePath("cursor", "json");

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
  return [[cursorTemplate, cursorMcp([ctx.server])]];
}

function cursorHarness(ctx: Context): Harness {
  const section = `[Add to Cursor](${cursorDeeplink(ctx.server)}), or add to \`~/.cursor/mcp.json\` or \`.cursor/mcp.json\` from ${templateLink(cursorTemplate)}:

${fence("json", cursorMcp([ctx.server]))}
Skill: copy to ${skillFolder("~/.cursor/skills")} or ${skillFolder("~/.agents/skills")}.
`;
  return { title: "Cursor", install: `[Add to Cursor](${cursorDeeplink(ctx.server)}) or ${templateLink(cursorTemplate)}`, skill: skillFolder("~/.cursor/skills"), section };
}

// ── Local bridge ─────────────────────────────────────────────────────

// bridge/squid-mcp.ts runs as a local stdio server and adds the key itself, for harnesses that send "${SQUID_API_KEY}" in a header literally.
const bridgeTitle = "Local bridge (for harnesses that can't send the key)";
const bridgeScript = "bridge/squid-mcp.ts";
const bridgeCheckout = "/absolute/path/to/squid-agent-plugins";
const bridgeDefaultProfile = "default";

function bridgeLink(text: string): string {
  return `[${text}](#${anchor(bridgeTitle)})`;
}

function bridgeEntry(profile: string): Record<string, unknown> {
  return { command: "node", args: [`${bridgeCheckout}/${bridgeScript}`, "--profile", profile] };
}

// Each entry is [server name, profile].
function bridgeConfig(entries: [string, string][]): string {
  return json({ mcpServers: Object.fromEntries(entries.map(([name, profile]) => [name, bridgeEntry(profile)])) });
}

function bridgeLogin(url: string, profile?: string): string {
  return `node squid-agent-plugins/${bridgeScript} login${profile ? ` --profile ${profile}` : ""} --url ${url}`;
}

function bridgeSection(ctx: Context): string {
  const name = ctx.template.name;
  const [first] = ctx.instances;
  const instances = ctx.instances.map((s): [string, string] => [s.name, s.name]);
  return `\`${bridgeScript}\` is a small local (stdio) MCP server with no dependencies: it forwards every message to \`{${urlVariable(ctx.template)}}/mcp\` and adds the key itself, so the harness config holds neither the key nor a variable. Use it with any harness that runs local servers but cannot send the key in a header, such as Antigravity or Claude Desktop. It needs Node.js 22.18 or later.

${fence("sh", `git clone --depth 1 ${ctx.pkg.repository}\n${bridgeLogin(exampleUrl(ctx.template))}`)}
\`login\` asks for the key without echoing it, checks it against Squid and saves it as the \`${bridgeDefaultProfile}\` profile in \`~/.config/squid/credentials.json\` (\`$XDG_CONFIG_HOME/squid\` when set, \`%APPDATA%\\squid\` on Windows), readable only by you; the bridge refuses the file if other users can read it. Add \`--space <id>\` to send \`X-Space-Id\`. Then point the harness at the bridge, with the path of your clone:

${fence("json", bridgeConfig([[name, bridgeDefaultProfile]]))}
A GUI app may not see your shell's \`PATH\` or variables: if it cannot start \`node\`, replace \`"node"\` with the absolute path \`which node\` prints. For several servers, log in once per server with its own profile (\`${bridgeLogin(ctx.template.instances[first.name], first.name)}\`) and add one entry per profile:

${fence("json", bridgeConfig(instances))}
Without \`--profile\`, the bridge uses ${envVarList(ctx.server)} and \`${urlVariable(ctx.template)}\` when the harness passes them, else the \`${bridgeDefaultProfile}\` profile. \`logout --profile <name>\` removes a profile. Squid's errors reach the harness as JSON-RPC errors (a rejected key says to run \`login\`); diagnostics go to stderr, never with the key.
`;
}

// ── Antigravity ──────────────────────────────────────────────────────

const antigravityTemplate = templatePath("antigravity", "json");

// Antigravity 2.38.0 sends \${VAR} in headers literally, so the template runs the local bridge; the direct form is kept for versions that expand it.
function antigravityHttpConfig(servers: Server[]): string {
  return json({ mcpServers: byName(servers, (server) => ({ serverUrl: server.url, headers: headersWith(server, (v) => `\${${v}}`) })) });
}

function antigravityOutputs(ctx: Context): Output[] {
  return [[antigravityTemplate, bridgeConfig([[ctx.server.name, bridgeDefaultProfile]])]];
}

function antigravityHarness(ctx: Context): Harness {
  const section = `Antigravity (checked with 2.38.0) sends \`\${${ctx.server.headers[0].envVar}}\` in \`headers\` as literal text, so Squid answers 401. Connect through the ${bridgeLink("local bridge")} instead: clone this repository, run \`${bridgeLogin(exampleUrl(ctx.template))}\` once, then add to \`~/.gemini/config/mcp_config.json\` (all workspaces) or \`.agents/mcp_config.json\` (one workspace), from ${templateLink(antigravityTemplate)}, with the path of your clone:

${fence("json", bridgeConfig([[ctx.server.name, bridgeDefaultProfile]]))}
Antigravity may not see your shell's \`PATH\`: if it cannot start \`node\`, replace \`"node"\` with the absolute path \`which node\` prints. If your Antigravity version expands variables in headers, the direct connection works without the bridge:

${fence("json", antigravityHttpConfig([ctx.server]))}
Skill: copy to ${skillFolder("~/.gemini/config/skills")} or \`.agents/skills/squid\`.
`;
  return { title: "Antigravity", install: `${templateLink(antigravityTemplate)} via the ${bridgeLink("local bridge")}`, skill: skillFolder("~/.gemini/config/skills"), section };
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

function geminiHarness(ctx: Context): Harness {
  const header = ctx.server.headers[0];
  const name = ctx.template.name;
  const section = `${fence("sh", `gemini extensions install ${ctx.pkg.homepage}`)}
The extension asks for the URL and key (the key goes to the system keychain) and brings the server and the skill. Without the extension, add the server (the single quotes keep \`\${${header.envVar}}\` for Gemini CLI to expand) and copy the skill to ${skillFolder("~/.agents/skills")}:

${fence("sh", `gemini mcp add --scope user --transport http --header '${header.name}: \${${header.envVar}}' ${name} ${ctx.server.url}`)}
MCP servers stay disabled in folders Gemini CLI does not trust. Google stopped serving Gemini CLI to Google AI Pro, Ultra and free individual accounts on June 18, 2026; it still runs with a paid Gemini API key ([announcement](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)).
`;
  return { title: "Gemini CLI", install: `Extension: \`gemini extensions install ${ctx.pkg.homepage}\``, skill: "In the extension", section };
}

// ── OpenCode ─────────────────────────────────────────────────────────

const opencodeTemplate = templatePath("opencode", "json");

function opencodeConfig(servers: Server[]): string {
  const entry = (server: Server) => ({ type: "remote", url: server.url, oauth: false, headers: headersWith(server, (v) => `{env:${v}}`) });
  return json({ $schema: "https://opencode.ai/config.json", mcp: { servers: byName(servers, entry) } });
}

function opencodeOutputs(ctx: Context): Output[] {
  return [[opencodeTemplate, opencodeConfig([ctx.server])]];
}

function opencodeHarness(ctx: Context): Harness {
  const header = ctx.server.headers[0];
  const section = `Add to \`opencode.json\` in the project or \`~/.config/opencode/opencode.json\`, from ${templateLink(opencodeTemplate)}. \`oauth: false\` stops OpenCode trying OAuth against an API-key server.

${fence("json", opencodeConfig([ctx.server]))}
Or \`opencode mcp add ${ctx.server.name} --url ${ctx.server.url} --header '${header.name}={env:${header.envVar}}'\`, then add \`"oauth": false\` to the entry. Skill: copy to ${skillFolder("~/.agents/skills")}.
`;
  return { title: "OpenCode", install: templateLink(opencodeTemplate), skill: skillFolder("~/.agents/skills"), section };
}

// ── Goose ────────────────────────────────────────────────────────────

const gooseTemplate = templatePath("goose", "yaml");

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function yamlHeaders(server: Server, indent: string, reference: (envVar: string) => string): string {
  return server.headers.map((h) => `${indent}${yamlString(h.name)}: ${yamlString(reference(h.envVar))}\n`).join("");
}

function gooseConfig(servers: Server[]): string {
  const entry = (server: Server) => `  ${server.name}:\n    enabled: true\n    type: streamable_http\n    name: ${server.name}\n    uri: ${yamlString(server.url)}\n    headers:\n${yamlHeaders(server, "      ", (v) => `\${${v}}`)}    timeout: 300\n`;
  return `extensions:\n${servers.map(entry).join("")}`;
}

function gooseOutputs(ctx: Context): Output[] {
  return [[gooseTemplate, gooseConfig([ctx.server])]];
}

function gooseHarness(ctx: Context): Harness {
  const section = `Add under \`extensions:\` in \`~/.config/goose/config.yaml\` from ${templateLink(gooseTemplate)}, or run \`goose configure\` and add a remote extension (Streamable HTTP).

${fence("yaml", gooseConfig([ctx.server]))}
Skill: copy to ${skillFolder("~/.agents/skills")}. ${unverifiedExpansion("Goose", ctx.server)}
`;
  return { title: "Goose", install: templateLink(gooseTemplate), skill: skillFolder("~/.agents/skills"), section };
}

// ── Cline ────────────────────────────────────────────────────────────

const clineTemplate = templatePath("cline", "json");

function clineSettings(servers: Server[]): string {
  return json({ mcpServers: byName(servers, (server) => ({ type: "streamableHttp", url: server.url, headers: headersWith(server, (v) => `\${${v}}`), disabled: false, autoApprove: [] })) });
}

function clineOutputs(ctx: Context): Output[] {
  return [[clineTemplate, clineSettings([ctx.server])]];
}

function clineHarness(ctx: Context): Harness {
  const section = `In Cline open MCP Servers, then Configure MCP Servers, and add the entry from ${templateLink(clineTemplate)} to \`cline_mcp_settings.json\` (Cline CLI: \`~/.cline/data/settings/cline_mcp_settings.json\`). Keep \`"type": "streamableHttp"\`; without it Cline uses legacy SSE.

${fence("json", clineSettings([ctx.server]))}
Skill: copy to ${skillFolder("~/.cline/skills")}. ${unverifiedExpansion("Cline", ctx.server)}
`;
  return { title: "Cline", install: templateLink(clineTemplate), skill: skillFolder("~/.cline/skills"), section };
}

// ── Continue ─────────────────────────────────────────────────────────

const continueTemplate = templatePath("continue", "yaml");

function continueBlock(servers: Server[]): string {
  const entry = (server: Server) => `  - name: ${server.name}\n    type: streamable-http\n    url: ${yamlString(server.url)}\n    requestOptions:\n      headers:\n${yamlHeaders(server, "        ", (v) => `\${{ secrets.${v} }}`)}`;
  return `name: Squid\nversion: 0.0.1\nschema: v1\nmcpServers:\n${servers.map(entry).join("")}`;
}

function continueOutputs(ctx: Context): Output[] {
  return [[continueTemplate, continueBlock([ctx.server])]];
}

function continueHarness(ctx: Context): Harness {
  const header = ctx.server.headers[0];
  const section = `Save ${templateLink(continueTemplate)} as \`.continue/mcpServers/squid.yaml\`. Continue reads \`\${{ secrets.${header.envVar} }}\` from a \`.env\` file (workspace root, \`.continue/.env\` or \`~/.continue/.env\`; only the Continue CLI also reads the shell environment); keep that file out of version control.

${fence("yaml", continueBlock([ctx.server]))}
No documented skills folder. Unverified: Continue documents \`requestOptions.headers\` for models, not explicitly for MCP servers.
`;
  return { title: "Continue", install: templateLink(continueTemplate), skill: "None documented", section };
}

// ── DSH ──────────────────────────────────────────────────────────────

const dshPluginDir = "plugins/dsh/squid-deploy";

function dshHarness(): Harness {
  const version = (JSON.parse(readText(`${dshPluginDir}/package.json`)) as { version: string }).version;
  const tarball = `squid-deploy-${version}.tgz`;
  const section = `Install the \`squid-deploy\` plugin from [\`${dshPluginDir}\`](${dshPluginDir}):

${fence("sh", `cd ${dshPluginDir}\ncorepack pnpm install --frozen-lockfile\ncorepack pnpm run pack:artifact\ndsh plugin --profile web add ./dist/${tarball}`)}
Replace \`web\` with your profile name (such as \`desktop\` for the desktop app). Configure your Squid URL and AI agent API key in **Settings → Squid Deploy**. The plugin keeps the key in the macOS Keychain (or the DSH \`credentials\` service on other platforms), mounts Squid's Streamable HTTP MCP server directly, and registers the bundled \`squid\` skill. See [\`${dshPluginDir}/README.md\`](${dshPluginDir}/README.md) for details and environment-variable fallback.
`;
  return { title: "DSH", install: `Plugin: [\`${dshPluginDir}\`](${dshPluginDir})`, skill: "In the plugin", section };
}

// ── README sections ──────────────────────────────────────────────────

// Lead with the most used harnesses; the table and the sections follow this order.
const harnesses: ((ctx: Context) => Harness)[] = [claudeCodeHarness, codexHarness, copilotHarness, cursorHarness, antigravityHarness, geminiHarness, dshHarness, opencodeHarness, gooseHarness, clineHarness, continueHarness];

// GitHub's heading anchor: lowercase, punctuation dropped, each space a hyphen ("VS Code / Copilot" → "vs-code--copilot").
function anchor(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-");
}

function harnessTable(rendered: Harness[]): string {
  const rows = rendered.map((h) => `| [${h.title}](#${anchor(h.title)}) | ${h.install} | ${h.skill} |`);
  return ["| Harness | Install | Skill |", "| --- | --- | --- |", ...rows].join("\n") + "\n";
}

function skillByHand(ctx: Context): string {
  return `To add the skill by hand, copy the folder into the path the table names:

${fence("sh", `git clone --depth 1 ${ctx.pkg.repository}\ncp -R squid-agent-plugins/skills/squid ~/.agents/skills/squid`)}`;
}

function installSection(ctx: Context): string {
  const rendered = harnesses.map((harness) => harness(ctx));
  const intro = `Snippets point at \`${ctx.server.url}\`; replace it with your \`${urlVariable(ctx.template)}\`. Each reads the key from ${envVarList(ctx.server)} at connect time, except Antigravity, which goes through the ${bridgeLink("local bridge")}, and DSH, which stores it in the plugin's credential vault.\n`;
  const sections = rendered.map((h) => `### ${h.title}\n\n${h.section}`);
  return [harnessTable(rendered), intro, skillByHand(ctx), ...sections].join("\n");
}

function multiInstanceSection(ctx: Context): string {
  const names = ctx.instances.map((s) => `\`${s.name}\``).join(" and ");
  const keys = ctx.instances.map(envVarList).join(" and ");
  return `One entry per server, each with its own name, URL and key variable (here ${names}, reading ${keys}). Tool names are the same on every server; the harness shows which server a tool belongs to, and the skill confirms the server before any change. Claude Code and VS Code / Copilot:

${fence("json", claudeCodeMcp(ctx.instances))}
Codex:

${fence("toml", codexToml(ctx.instances))}`;
}

const sections: Section[] = [
  { marker: "install", render: installSection },
  { marker: "multi-instance", render: multiInstanceSection },
  { marker: "bridge", render: bridgeSection }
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
  return new Map([...claudeCodeOutputs(ctx), ...codexOutputs(ctx), ...copilotOutputs(ctx), ...cursorOutputs(ctx), ...antigravityOutputs(ctx), ...geminiOutputs(ctx), ...opencodeOutputs(ctx), ...gooseOutputs(ctx), ...clineOutputs(ctx), ...continueOutputs(ctx), readmeOutput(ctx), ...agentOutputs()]);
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
