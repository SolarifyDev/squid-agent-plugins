// Writes harnesses/adapters/<id>/package-lock.json for the adapter each descriptor pins: the exact version of the package and everything it brings,
// each with its integrity, including the optional platform packages of every OS. Run it when an adapter version changes, then `npm run generate`.
// Usage: node scripts/adapter-locks.ts [harness-id ...]   (needs npm and the network; installs nothing, it only resolves)

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { adapterPackageJson, toolVersionsFromLock } from "../agent/adapters.ts";
import { parseAdapterTool } from "../agent/catalogue.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const harnessDir = join(root, "harnesses");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

// The temp folder is resolved first: through a symlinked one (macOS /var) npm writes the aliased platform packages under their absolute path.
function lockFor(source: any): string {
  const work = mkdtempSync(join(realpathSync(tmpdir()), "squid-adapter-lock-"));

  try {
    writeFileSync(join(work, "package.json"), adapterPackageJson(source.adapter));
    execFileSync(npm, ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", work], { stdio: "inherit", shell: process.platform === "win32" });
    return readFileSync(join(work, "package-lock.json"), "utf8");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const wanted = process.argv.slice(2);
const files = readdirSync(harnessDir).filter((f) => f.endsWith(".json"));

for (const file of files) {
  const source = JSON.parse(readFileSync(join(harnessDir, file), "utf8"));
  if (!source.adapter || (wanted.length > 0 && !wanted.includes(source.id))) continue;

  const target = join(harnessDir, "adapters", source.id);
  const lock = lockFor(source);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "package-lock.json"), lock);
  console.log(`harnesses/adapters/${source.id}/package-lock.json`);

  // The versions of the person's tool that work with the adapter, from the adapter's own dependency on it.
  const adapter = { ...source.adapter, tool: parseAdapterTool(source.id, source.adapter.tool) };
  const versions = adapter.tool?.rangePackage ? toolVersionsFromLock(adapter, lock) : undefined;
  if (adapter.tool?.rangePackage && !versions) throw new Error(`${source.id}: could not read which versions of the tool ${source.adapter.package} works with`);
  if (versions && source.versions !== versions) {
    writeFileSync(join(harnessDir, file), `${JSON.stringify({ ...source, versions }, null, 2)}\n`);
    console.log(`harnesses/${file}: versions ${versions}`);
  }
}
