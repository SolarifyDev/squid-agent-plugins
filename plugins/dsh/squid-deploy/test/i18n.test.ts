import { describe, expect, it } from "vitest";
import {
  attachLocaleRuntime,
  localizeError,
  resolveLocale,
  translate,
  type ILocaleRuntimeLike
} from "../src/client/i18n.ts";

describe("client i18n", () => {
  it("resolves zh and en locales from BCP-47 tags", () => {
    expect(resolveLocale("zh-CN")).toBe("zh");
    expect(resolveLocale("zh-Hans")).toBe("zh");
    expect(resolveLocale("en-US")).toBe("en");
    expect(resolveLocale("fr-FR")).toBe("en");
  });

  it("switches translations reactively when DSH LocaleRuntime changes", () => {
    let active = "zh-CN";
    const listeners = new Set<() => void>();
    const runtime: ILocaleRuntimeLike = {
      getSnapshot: () => ({ active }),
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      }
    };

    const detach = attachLocaleRuntime(runtime);
    try {
      expect(translate("statusConnected")).toBe("已连接");
      expect(translate("summaryConnectedWithUrl", { url: "http://localhost:5000" })).toBe(
        "Squid Deploy · 已连接 · http://localhost:5000"
      );

      active = "en-US";
      for (const listener of listeners) listener();

      expect(translate("statusConnected")).toBe("Connected");
      expect(translate("summaryConnectedWithUrl", { url: "http://localhost:5000" })).toBe(
        "Squid Deploy · Connected · http://localhost:5000"
      );
    } finally {
      detach();
    }
  });

  it("localizes known host error codes and falls back to raw message for unknown codes", () => {
    expect(
      localizeError({ code: "unauthorized", message: "HTTP 401" }, "zh")
    ).toContain("API Key");
    expect(
      localizeError({ code: "unauthorized", message: "HTTP 401" }, "en")
    ).toContain("API key");
    expect(
      localizeError({ code: "managed_by_environment", message: "env" }, "zh")
    ).toContain("环境变量");
    expect(
      localizeError({ code: "managed_by_environment", message: "env" }, "en")
    ).toContain("environment");
    expect(
      localizeError({ code: "host_unauthorized", message: "HTTP 401" }, "zh")
    ).toContain("宿主");
    expect(
      localizeError({ code: "mcp_mount_failed", message: "mount fail" }, "zh")
    ).toContain("MCP");
    expect(
      localizeError({ code: "invalid_space_id", message: "bad space" }, "zh")
    ).toContain("正整数");
    expect(
      localizeError({ code: "custom_code", message: "Custom backend message" }, "en")
    ).toBe("Custom backend message");
  });
});
