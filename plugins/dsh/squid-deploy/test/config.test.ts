import { describe, expect, it } from "vitest";
import {
  ConfigError,
  normalizeBaseUrl,
  resolveDataDir,
  resolveHostConfig,
  resolveHostDataDir,
  validateBaseUrl
} from "../src/host/config.ts";

describe("config", () => {
  it("strips trailing slashes and trailing /mcp from baseUrl", () => {
    expect(normalizeBaseUrl("https://squid.example.com/")).toBe("https://squid.example.com");
    expect(normalizeBaseUrl("https://squid.example.com/mcp/")).toBe("https://squid.example.com");
    expect(normalizeBaseUrl("  http://localhost:5000/mcp  ")).toBe("http://localhost:5000");
  });

  it("rejects non-http(s) URLs with invalid_url", () => {
    expect(() => validateBaseUrl("ftp://squid.example.com")).toThrow(ConfigError);
    expect(() => validateBaseUrl("not-a-url")).toThrow(ConfigError);
    expect(() => validateBaseUrl("   ")).toThrow(ConfigError);
    expect(validateBaseUrl("http://localhost:5000/mcp")).toBe("http://localhost:5000");
    expect(validateBaseUrl("https://squid.example.com/")).toBe("https://squid.example.com");
  });

  it("uses DSH_HOME when set and falls back to ~/.dsh", () => {
    expect(resolveDataDir({ DSH_HOME: "/tmp/dsh" }, "/home/u")).toBe(
      "/tmp/dsh/plugins/squid-deploy"
    );
    expect(resolveDataDir({ DSH_HOME: "~/custom-dsh" }, "/home/u")).toBe(
      "/home/u/custom-dsh/plugins/squid-deploy"
    );
    expect(resolveDataDir({}, "/home/u")).toBe("/home/u/.dsh/plugins/squid-deploy");
  });

  it("prefers explicit dataDir, then host @deepseek-ai/dsh-home-paths, then fallback", async () => {
    expect(
      await resolveHostDataDir(
        "~/explicit-dir",
        {},
        "/home/u",
        async () => ({ dshHomePath: () => "/host/plugins/squid-deploy" })
      )
    ).toBe("/home/u/explicit-dir");

    expect(
      await resolveHostDataDir(
        undefined,
        {},
        "/home/u",
        async () => ({
          dshHomePath: (...segments: string[]) => `/host-root/${segments.join("/")}`
        })
      )
    ).toBe("/host-root/plugins/squid-deploy");

    expect(
      await resolveHostDataDir(
        undefined,
        {},
        "/home/u",
        async () => ({ resolveDshHome: () => "/host-alt" })
      )
    ).toBe("/host-alt/plugins/squid-deploy");

    expect(
      await resolveHostDataDir(
        undefined,
        { DSH_HOME: "/tmp/fallback-dsh" },
        "/home/u",
        async () => {
          throw new Error("not installed");
        }
      )
    ).toBe("/tmp/fallback-dsh/plugins/squid-deploy");
  });

  it("resolves env and config fallbacks and defaults skills to true", () => {
    const resolved = resolveHostConfig(
      { baseUrl: "http://config.local/mcp/", apiKey: "cfg-secret-key", defaultSpaceId: 3 },
      { SQUID_URL: "http://env.local/mcp", SQUID_API_KEY: "env-secret-key", SQUID_SPACE_ID: "2" },
      "/home/u"
    );
    expect(resolved.configFallback).toEqual({
      baseUrl: "http://config.local",
      apiKey: "cfg-secret-key",
      defaultSpaceId: 3
    });
    expect(resolved.envFallback).toEqual({
      baseUrl: "http://env.local",
      apiKey: "env-secret-key",
      defaultSpaceId: 2
    });
    expect(resolved.skills).toBe(true);
  });
});
