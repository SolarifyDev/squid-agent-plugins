import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { IHostContext, ISkillProvider, ISkillRegistryLike } from "../src/host/context.ts";
import { BUNDLED_SKILL_RANK, mountSquidSkill } from "../src/host/mount-skills.ts";

const REPO_SKILL_DIR = resolve(fileURLToPath(new URL("../../../../skills/squid", import.meta.url)));

describe("mountSquidSkill", () => {
  it("registers the bundled squid skill and loads SKILL.md without frontmatter", async () => {
    const providers: ISkillProvider[] = [];
    const skillsRegistry: ISkillRegistryLike = {
      registerProvider: (factory) => {
        providers.push(factory());
      }
    };

    const ctx: IHostContext = {
      inject: (deps, callback) => {
        if (deps.includes("skills")) {
          callback({ ...ctx, skills: skillsRegistry });
        }
      },
      effect: () => undefined,
      plugin: () => undefined
    };

    mountSquidSkill(ctx, REPO_SKILL_DIR);
    expect(providers).toHaveLength(1);

    const provider = providers[0]!;
    expect(provider.name).toBe("squid-deploy");

    const list = await provider.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      name: "squid",
      provider: "squid-deploy",
      source: "bundled",
      rank: BUNDLED_SKILL_RANK,
      invocation: { modelInvocable: true, userInvocable: true },
      resourceBase: { kind: "directory", path: REPO_SKILL_DIR }
    });
    expect(list[0]!.description.length).toBeGreaterThan(20);

    const definition = await provider.get(list[0]!);
    expect(definition.content.startsWith("# Squid")).toBe(true);
    expect(definition.content).not.toContain("squid-agent-contract:");
  });

  it("does not throw when skill directory is missing", () => {
    let registered = 0;
    const ctx: IHostContext = {
      inject: (_deps, callback) => {
        callback({
          ...ctx,
          skills: {
            registerProvider: () => {
              registered += 1;
            }
          } satisfies ISkillRegistryLike
        });
      },
      effect: () => undefined,
      plugin: () => undefined
    };

    expect(() => mountSquidSkill(ctx, "/nonexistent/squid-skill-dir")).not.toThrow();
    expect(registered).toBe(0);
  });
});
