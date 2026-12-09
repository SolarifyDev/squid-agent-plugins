import { execFileSync } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const destination = resolve(process.env.SQUID_DEPLOY_PACK_DESTINATION ?? resolve(root, "dist"));

function packedFilename(output) {
  const result = JSON.parse(output);
  if (typeof result !== "object" || result === null) {
    throw new Error("pnpm pack --json returned no result object");
  }
  const filename = result.filename ?? result.path;
  if (typeof filename !== "string" || filename.length === 0) {
    throw new Error("pnpm pack --json returned no tarball filename");
  }
  return filename;
}

execFileSync("corepack", ["pnpm", "run", "build"], { cwd: root, stdio: "inherit" });
await mkdir(destination, { recursive: true });
const packOutput = execFileSync(
  "corepack",
  ["pnpm", "pack", "--json", "--pack-destination", destination],
  { cwd: root, encoding: "utf8" }
);

const artifact = resolve(destination, packedFilename(packOutput));
const artifactStat = await stat(artifact);
if (!artifactStat.isFile()) {
  throw new Error(`packed artifact is not a file: ${artifact}`);
}

console.log(`Artifact: ${artifact}`);
console.log(`Size: ${artifactStat.size} bytes`);
