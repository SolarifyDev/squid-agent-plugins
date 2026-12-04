// Checks every skills/<name>/SKILL.md against the Agent Skills specification (https://agentskills.io/specification) and this repo's rules.
// Usage: node scripts/lint-skills.ts
//   Exits 1 and lists every problem found.

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

type Frontmatter = { fields: Map<string, string>; metadata: Map<string, string> };
type Skill = { folder: string; dir: string; file: string; text: string };

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const skillsDir = join(root, "skills");

const allowedFields = new Set(["name", "description", "license", "compatibility", "metadata", "allowed-tools"]);
const requiredFields = ["name", "description"];
const namePattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const maxNameChars = 64;
const maxDescriptionChars = 1024;
const maxCompatibilityChars = 500;
const maxSkillLines = 500;
const nonStringScalar = /^(-?\d+(\.\d+)?|true|false|yes|no|on|off|null|~)$/i;

// The skill gets URLs, ports, REST paths and operation ids from the tools at run time, never from its text.
const bannedContent: { label: string; pattern: RegExp }[] = [
  { label: "a URL", pattern: /\b[a-z][a-z0-9+.-]*:\/\/\S+/i },
  { label: "a host or port", pattern: /\blocalhost\b|\b\d{1,3}(\.\d{1,3}){3}\b|:\d{2,5}\b/ },
  { label: "a REST path", pattern: /\bapi\/v\d+\b/i },
  { label: "an operation id", pattern: /\b[A-Z][A-Za-z0-9]*_[A-Z][A-Za-z0-9]*\b/ },
  { label: "an API-key-shaped literal", pattern: /API-[A-Z0-9]{8,}/ }
];

// ── Discovery ────────────────────────────────────────────────────────

function listSkills(): Skill[] {
  return readdirSync(skillsDir).filter((folder) => statSync(join(skillsDir, folder)).isDirectory()).map((folder) => {
    const dir = join(skillsDir, folder);
    const file = join(dir, "SKILL.md");
    return { folder, dir, file, text: existsSync(file) ? readFileSync(file, "utf8") : "" };
  });
}

function listMarkdown(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".md")).map((path) => join(dir, path));
}

// ── Frontmatter ──────────────────────────────────────────────────────

function splitFrontmatter(text: string): { yaml: string[]; body: string } {
  const lines = text.split("\n");
  const end = lines.indexOf("---", 1);
  if (lines[0] !== "---" || end < 0) throw new Error("must start with a --- delimited YAML frontmatter block");
  return { yaml: lines.slice(1, end), body: lines.slice(end + 1).join("\n") };
}

function unquote(value: string): string {
  const quoted = /^"(.*)"$|^'(.*)'$/.exec(value);
  return quoted ? (quoted[1] ?? quoted[2]) : value;
}

function readEntry(line: string): [string, string] {
  const match = /^([A-Za-z0-9_-]+):(?:\s+(.*))?$/.exec(line.trim());
  if (!match) throw new Error(`frontmatter line is not a simple "key: value": ${line}`);
  return [match[1], (match[2] ?? "").trim()];
}

// Supports the subset the spec needs: single-line scalars plus one level of string map under `metadata`.
function parseFrontmatter(yaml: string[]): Frontmatter {
  const fields = new Map<string, string>();
  const metadata = new Map<string, string>();
  let parent = "";

  for (const line of yaml.filter((l) => l.trim() !== "")) {
    const nested = line.startsWith(" ");
    const [key, value] = readEntry(line);

    if (nested && parent !== "metadata") throw new Error(`indented line outside metadata: ${line}`);
    if (nested && nonStringScalar.test(value)) throw new Error(`metadata.${key} must be a string; quote it`);
    if (nested) metadata.set(key, unquote(value));
    else fields.set((parent = key), unquote(value));
  }

  return { fields, metadata };
}

// ── Rules ────────────────────────────────────────────────────────────

function checkFields({ fields }: Frontmatter): string[] {
  const unknown = [...fields.keys()].filter((key) => !allowedFields.has(key)).map((key) => `frontmatter field "${key}" is not in the Agent Skills spec`);
  const missing = requiredFields.filter((key) => !fields.get(key)).map((key) => `frontmatter field "${key}" is required`);
  return [...unknown, ...missing];
}

function checkName(skill: Skill, name: string): string[] {
  const problems: string[] = [];
  if (!namePattern.test(name)) problems.push(`name "${name}" must be lower-case letters, digits and single hyphens`);
  if (name.length > maxNameChars) problems.push(`name is longer than ${maxNameChars} characters`);
  if (name !== skill.folder) problems.push(`name "${name}" must match its folder "${skill.folder}"`);
  return problems;
}

function checkLengths({ fields, metadata }: Frontmatter): string[] {
  const problems: string[] = [];
  if ((fields.get("description") ?? "").length > maxDescriptionChars) problems.push(`description is longer than ${maxDescriptionChars} characters`);
  if (fields.has("compatibility") && !between(fields.get("compatibility")!.length, 1, maxCompatibilityChars)) problems.push(`compatibility must be 1-${maxCompatibilityChars} characters`);
  if (fields.has("metadata") && (fields.get("metadata") !== "" || metadata.size === 0)) problems.push("metadata must be a non-empty map of strings");
  return problems;
}

function between(value: number, min: number, max: number): boolean {
  return value >= min && value <= max;
}

function checkSize(skill: Skill): string[] {
  const lines = skill.text.split("\n").length;
  return lines > maxSkillLines ? [`SKILL.md has ${lines} lines; keep it under ${maxSkillLines} and move detail to references/`] : [];
}

function checkContent(file: string): string[] {
  const text = readFileSync(file, "utf8");
  return bannedContent.filter(({ pattern }) => pattern.test(text)).map(({ label, pattern }) => `${relative(root, file)} contains ${label}: "${pattern.exec(text)![0]}"`);
}

function checkLinks(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const targets = [...text.matchAll(/\]\(([^)#\s]+)(#[^)]*)?\)/g)].map((match) => match[1]);
  return targets.filter((target) => !existsSync(join(dirname(file), target))).map((target) => `${relative(root, file)} links to missing file ${target}`);
}

function lintSkill(skill: Skill): string[] {
  if (!skill.text) return ["SKILL.md is missing"];

  try {
    const frontmatter = parseFrontmatter(splitFrontmatter(skill.text).yaml);
    const files = listMarkdown(skill.dir);
    return [...checkFields(frontmatter), ...checkName(skill, frontmatter.fields.get("name") ?? ""), ...checkLengths(frontmatter), ...checkSize(skill), ...files.flatMap(checkContent), ...files.flatMap(checkLinks)];
  } catch (error) {
    return [(error as Error).message];
  }
}

// ── Output ───────────────────────────────────────────────────────────

function main(): void {
  const skills = listSkills();
  if (skills.length === 0) throw new Error("skills/: no skill folders found");

  const problems = skills.flatMap((skill) => lintSkill(skill).map((problem) => `skills/${skill.folder}: ${problem}`));
  if (problems.length === 0) return console.log(`Skills are valid (${skills.map((s) => s.folder).join(", ")}).`);

  console.error(`Skill lint failed:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}

main();
