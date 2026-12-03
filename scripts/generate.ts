// Renders per-harness MCP config snippets and the README install section from servers.template.json.
// Usage: node scripts/generate.ts [--check]
//   --check  exit 1 if any generated file is missing or differs from what would be written.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

type ServerTemplate = { name: string; url: string; headers: Record<string, string>; examples: Record<string, string> };
type Server = { name: string; url: string; headers: { name: string; envVar: string }[] };
type Snippet = { harness: string; file: string; render: (server: Server) => string; note: string; extra?: (server: Server) => string };

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const readmeBegin = "<!-- BEGIN GENERATED: install -->";
const readmeEnd = "<!-- END GENERATED: install -->";
const envReference = /^\$\{([A-Z][A-Z0-9_]*)\}$/;
const keyShapedLiteral = /API-[A-Z0-9]{8,}/;

// ── Source ───────────────────────────────────────────────────────────

function loadTemplate(): ServerTemplate {
  const template = JSON.parse(readFileSync(join(root, "servers.template.json"), "utf8")) as ServerTemplate;

  for (const field of ["name", "url", "headers", "examples"] as const)
    if (!template[field]) throw new Error(`servers.template.json: missing "${field}"`);

  return template;
}

function resolveUrl(template: ServerTemplate): string {
  return template.url.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (_, name: string) => {
    const example = template.examples[name];
    if (!example) throw new Error(`servers.template.json: url uses \${${name}} but examples.${name} is not set`);
    return example;
  });
}

function resolveHeaders(template: ServerTemplate): Server["headers"] {
  return Object.entries(template.headers).map(([name, value]) => {
    const match = envReference.exec(value);
    if (!match) throw new Error(`servers.template.json: header ${name} must be an env reference like \${VAR}, never a literal`);
    return { name, envVar: match[1] };
  });
}

function buildServer(template: ServerTemplate): Server {
  return { name: template.name, url: resolveUrl(template), headers: resolveHeaders(template) };
}

// ── Harness renderers ────────────────────────────────────────────────

function headersWith(server: Server, reference: (envVar: string) => string): Record<string, string> {
  return Object.fromEntries(server.headers.map((h) => [h.name, reference(h.envVar)]));
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

function claudeCode(server: Server): string {
  return json({ mcpServers: { [server.name]: { type: "http", url: server.url, headers: headersWith(server, (v) => `\${${v}}`) } } });
}

function codex(server: Server): string {
  const headers = server.headers.map((h) => `"${h.name}" = "${h.envVar}"`).join(", ");
  return `[mcp_servers.${server.name}]\nurl = "${server.url}"\nenv_http_headers = { ${headers} }\n`;
}

function vscode(server: Server): string {
  const inputs = server.headers.map((h) => ({ type: "promptString", id: h.envVar.toLowerCase(), description: `${h.name} for ${server.name}`, password: true }));
  const headers = Object.fromEntries(server.headers.map((h) => [h.name, `\${input:${h.envVar.toLowerCase()}}`]));
  return json({ inputs, servers: { [server.name]: { type: "http", url: server.url, headers } } });
}

function cursorConfig(server: Server): Record<string, unknown> {
  return { url: server.url, headers: headersWith(server, (v) => `\${env:${v}}`) };
}

function cursor(server: Server): string {
  return json({ mcpServers: { [server.name]: cursorConfig(server) } });
}

function cursorDeeplink(server: Server): string {
  const config = Buffer.from(JSON.stringify(cursorConfig(server))).toString("base64");
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=${server.name}&config=${config}`;
}

const snippets: Snippet[] = [
  { harness: "Claude Code", file: "templates/claude-code-mcp.json", render: claudeCode, note: "Project `.mcp.json`, or pass the inner server object to `claude mcp add-json squid '<json>'`." },
  { harness: "Codex CLI / IDE", file: "templates/codex-config.toml", render: codex, note: "Append to `~/.codex/config.toml`." },
  { harness: "VS Code / Copilot", file: "templates/vscode-mcp.json", render: vscode, note: "Workspace `.vscode/mcp.json`; VS Code prompts for the key and stores it securely." },
  { harness: "Cursor", file: "templates/cursor-mcp.json", render: cursor, note: "`.cursor/mcp.json` or `~/.cursor/mcp.json`.", extra: (server) => `One-click install: [Add to Cursor](${cursorDeeplink(server)})` }
];

// ── README section ───────────────────────────────────────────────────

function fenceLanguage(file: string): string {
  return file.endsWith(".toml") ? "toml" : "json";
}

function renderSnippetSection(snippet: Snippet, server: Server): string {
  const extra = snippet.extra ? `\n${snippet.extra(server)}\n` : "";
  return `### ${snippet.harness}\n\n${snippet.note} Source: [\`${snippet.file}\`](${snippet.file}).\n\n\`\`\`${fenceLanguage(snippet.file)}\n${snippet.render(server)}\`\`\`\n${extra}`;
}

function renderReadmeSection(server: Server): string {
  const envVars = server.headers.map((h) => `\`${h.envVar}\``).join(", ");
  const intro = `Each snippet points at \`${server.url}\` and reads the key from ${envVars}. Replace the URL for a remote server.\n`;
  return [readmeBegin, intro, ...snippets.map((s) => renderSnippetSection(s, server)), readmeEnd].join("\n");
}

function spliceReadme(readme: string, section: string): string {
  const begin = readme.indexOf(readmeBegin);
  const end = readme.indexOf(readmeEnd);
  if (begin < 0 || end < begin) throw new Error(`README.md: missing ${readmeBegin} / ${readmeEnd} markers`);
  return readme.slice(0, begin) + section + readme.slice(end + readmeEnd.length);
}

// ── Output ───────────────────────────────────────────────────────────

function buildOutputs(server: Server): Map<string, string> {
  const outputs = new Map(snippets.map((s) => [s.file, s.render(server)]));
  outputs.set("README.md", spliceReadme(readFileSync(join(root, "README.md"), "utf8"), renderReadmeSection(server)));
  return outputs;
}

function ensureNoKeyShapedLiterals(outputs: Map<string, string>): void {
  for (const [file, content] of outputs)
    if (keyShapedLiteral.test(content)) throw new Error(`${file}: contains an API-key-shaped literal`);
}

function findStale(outputs: Map<string, string>): string[] {
  return [...outputs].filter(([file, content]) => !existsSync(join(root, file)) || readFileSync(join(root, file), "utf8") !== content).map(([file]) => file);
}

function writeOutputs(outputs: Map<string, string>): void {
  for (const [file, content] of outputs) writeFileSync(join(root, file), content);
}

function main(): void {
  const outputs = buildOutputs(buildServer(loadTemplate()));
  ensureNoKeyShapedLiterals(outputs);

  if (!process.argv.includes("--check")) return writeOutputs(outputs);

  const stale = findStale(outputs);
  if (stale.length === 0) return console.log("Generated files are up to date.");

  console.error(`Stale generated files (run \`npm run generate\`):\n  ${stale.join("\n  ")}`);
  process.exit(1);
}

main();
