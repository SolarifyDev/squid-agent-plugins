import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  IHostContext,
  ISkillCandidate,
  ISkillDefinition,
  ISkillProvider,
  ISkillRegistryLike
} from "./context.ts";

export const BUNDLED_SKILL_RANK = 600;

const PROVIDER_NAME = "squid-deploy";
const INVOCATION = { modelInvocable: true, userInvocable: true } as const;

export interface IParsedSkill {
  name: string;
  description: string;
  content: string;
}

export function parseSkillMarkdown(raw: string, filePath: string): IParsedSkill {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw);
  if (match?.[1] === undefined) {
    throw new Error(`squid-deploy: ${filePath} has no YAML frontmatter`);
  }

  const frontmatter = match[1];
  const name = extractFrontmatterScalar(frontmatter, "name");
  const description = extractFrontmatterScalar(frontmatter, "description");
  if (name === undefined || name.length === 0) {
    throw new Error(`squid-deploy: ${filePath} has no skill name`);
  }
  if (description === undefined || description.length === 0) {
    throw new Error(`squid-deploy: ${filePath} has no skill description`);
  }

  return {
    name,
    description,
    content: raw.slice(match[0].length).trim()
  };
}

export function mountSquidSkill(
  ctx: IHostContext,
  skillDirectory: string = fileURLToPath(new URL("../skills/squid", import.meta.url))
): void {
  const skillFile = join(skillDirectory, "SKILL.md");
  if (!existsSync(skillFile)) {
    console.warn(`[squid-deploy] bundled squid skill not found at ${skillFile}; skipping registration`);
    return;
  }

  let parsed: IParsedSkill;
  try {
    parsed = parseSkillMarkdown(readFileSync(skillFile, "utf8"), skillFile);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[squid-deploy] failed to parse bundled squid skill: ${message}`);
    return;
  }

  const candidate: ISkillCandidate = {
    path: skillFile,
    name: parsed.name,
    description: parsed.description,
    invocation: INVOCATION,
    provider: PROVIDER_NAME,
    source: "bundled",
    rank: BUNDLED_SKILL_RANK,
    resourceBase: { kind: "directory", path: skillDirectory },
    locator: skillFile
  };

  const provider: ISkillProvider = {
    name: PROVIDER_NAME,
    list: () => Promise.resolve([candidate]),
    async get(item, options): Promise<ISkillDefinition> {
      const locator = typeof item.locator === "string" ? item.locator : skillFile;
      const raw = await readFile(locator, {
        encoding: "utf8",
        ...(options?.signal === undefined ? {} : { signal: options.signal })
      });
      const latest = parseSkillMarkdown(raw, locator);
      const { rank: _rank, locator: _locator, ...summary } = item;
      return {
        ...summary,
        content: latest.content
      };
    }
  };

  ctx.inject(["skills"], (skillCtx) => {
    const registry = skillCtx.skills;
    if (!isSkillRegistry(registry)) {
      console.warn("[squid-deploy] skills service does not expose registerProvider");
      return;
    }

    const dispose = registry.registerProvider(() => provider);
    if (typeof dispose === "function") {
      skillCtx.effect(() => dispose, "squid-deploy: bundled squid skill");
    }
  });
}

function isSkillRegistry(value: unknown): value is ISkillRegistryLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "registerProvider" in value &&
    typeof (value as { registerProvider?: unknown }).registerProvider === "function"
  );
}

function extractFrontmatterScalar(frontmatter: string, key: string): string | undefined {
  const lines = frontmatter.split(/\r?\n/u);
  const prefix = `${key}:`;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!line.startsWith(prefix)) continue;

    const rest = line.slice(prefix.length).trim();
    if (rest === ">" || rest === "|" || rest === ">-" || rest === "|-") {
      const block: string[] = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j] ?? "";
        if (next.length > 0 && !/^\s/u.test(next)) break;
        block.push(next.trim());
      }
      return block.join(rest.startsWith(">") ? " " : "\n").trim();
    }

    return unquoteYamlScalar(rest);
  }

  return undefined;
}

function unquoteYamlScalar(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1).trim();
  }
  return value.trim();
}
