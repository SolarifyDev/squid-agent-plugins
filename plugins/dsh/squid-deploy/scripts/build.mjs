import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const repoSkillSource = resolve(root, "..", "..", "..", "skills", "squid");
const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
const outputDirectory = resolve(root, "lib");
const bundledSkillTarget = resolve(root, "skills", "squid");

const hostExternal = ["@deepseek-ai/*"];
const browserExternal = [
  "@deepseek-ai/*",
  "react",
  "react-dom",
  "react-dom/client",
  "react/jsx-runtime"
];

function indent(source, spaces) {
  const prefix = " ".repeat(spaces);
  return source
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

await rm(outputDirectory, { recursive: true, force: true });
await rm(resolve(root, "skills"), { recursive: true, force: true });
await mkdir(outputDirectory, { recursive: true });

await build({
  entryPoints: [resolve(root, "src/host/index.ts")],
  outfile: resolve(outputDirectory, "index.js"),
  bundle: true,
  external: hostExternal,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
  legalComments: "none",
  logLevel: "warning"
});

const clientResult = await build({
  entryPoints: [resolve(root, "src/client/index.tsx")],
  bundle: true,
  external: browserExternal,
  platform: "browser",
  target: "es2022",
  format: "cjs",
  jsx: "automatic",
  write: false,
  sourcemap: false,
  legalComments: "none",
  logLevel: "warning"
});

const clientCode = clientResult.outputFiles?.[0]?.text;
if (clientCode === undefined) {
  throw new Error("esbuild produced no client bundle");
}

await writeFile(
  resolve(outputDirectory, "client.js"),
  `window.__ModuleLoader__.load({\n  id: ${JSON.stringify(manifest.name)},\n  factory: (require) => {\n    var module = { exports: {} };\n    var exports = module.exports;\n${indent(clientCode, 4)}\n    return module.exports;\n  }\n});\n`
);

const skillStat = await stat(resolve(repoSkillSource, "SKILL.md"));
if (!skillStat.isFile()) {
  throw new Error(`Expected repo skill file at ${resolve(repoSkillSource, "SKILL.md")}`);
}
await mkdir(resolve(root, "skills"), { recursive: true });
await cp(repoSkillSource, bundledSkillTarget, { recursive: true });

console.log("built lib/index.js + lib/client.js + skills/squid");
