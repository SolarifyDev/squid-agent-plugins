// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IConnectionStatus } from "../src/shared/types.ts";
import { attachLocaleRuntime, type ILocaleRuntimeLike } from "../src/client/i18n.ts";
import { BundleSummary } from "../src/client/components/bundle-summary.tsx";
import { SettingsSection } from "../src/client/components/settings-section.tsx";
import { apply as applyClient } from "../src/client/index.tsx";

const disconnectedStatus: IConnectionStatus = {
  connected: false,
  baseUrl: "http://localhost:5000",
  spaces: [],
  credentialSource: "none",
  mcpMounted: false,
  storage: "keychain",
  keychainAvailable: true,
  credentialStoreAvailable: false
};

const connectedStatus: IConnectionStatus = {
  connected: true,
  baseUrl: "https://squid.example.com",
  defaultSpaceId: 1,
  spaces: [
    { id: 1, name: "Default", slug: "default", policy: { agentAccess: "Enabled" } },
    { id: 2, name: "Production", slug: "prod", policy: { agentAccess: "ReadOnly" } }
  ],
  serverVersion: "2.5.0",
  agentContractVersion: 3,
  credentialSource: "stored",
  mcpMounted: true,
  storage: "keychain",
  keychainAvailable: true,
  credentialStoreAvailable: false
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mockFetch(routes: Record<string, (init?: RequestInit) => IConnectionStatus>): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const handler = routes[url];
      if (handler === undefined) {
        return new Response(JSON.stringify({ error: { code: "not_found", message: "Not found" } }), {
          status: 404,
          headers: { "content-type": "application/json" }
        });
      }
      const body = handler(init);
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    })
  );
}

describe("SettingsSection and BundleSummary", () => {
  it("connects, switches space, disconnects, and reacts to locale changes", async () => {
    let activeLocale = "zh-CN";
    const localeListeners = new Set<() => void>();
    const runtime: ILocaleRuntimeLike = {
      getSnapshot: () => ({ active: activeLocale }),
      subscribe: (fn) => {
        localeListeners.add(fn);
        return () => localeListeners.delete(fn);
      }
    };
    const detachLocale = attachLocaleRuntime(runtime);

    let current: IConnectionStatus = { ...disconnectedStatus };
    mockFetch({
      "/squid-deploy-api/status": () => current,
      "/squid-deploy-api/connect": () => {
        current = { ...connectedStatus };
        return current;
      },
      "/squid-deploy-api/space": (init) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { spaceId: number | null };
        current = {
          ...current,
          ...(parsed.spaceId === null ? {} : { defaultSpaceId: parsed.spaceId })
        };
        return current;
      },
      "/squid-deploy-api/disconnect": () => {
        current = { ...disconnectedStatus };
        return current;
      }
    });

    try {
      render(
        <div>
          <SettingsSection />
          <BundleSummary />
        </div>
      );

      await waitFor(() => {
        expect(screen.getByLabelText("Squid 服务器地址")).toBeTruthy();
      });

      fireEvent.change(screen.getByLabelText("Squid 服务器地址"), {
        target: { value: "https://squid.example.com" }
      });
      fireEvent.change(screen.getByLabelText("AI Agent API Key"), {
        target: { value: "squid-ui-secret-1" }
      });
      fireEvent.click(screen.getByRole("button", { name: "连接并保存" }));

      await waitFor(() => {
        expect(screen.getByText("https://squid.example.com")).toBeTruthy();
        expect(screen.getByText("MCP 已挂载")).toBeTruthy();
      });

      fireEvent.change(screen.getByLabelText("默认 Space"), {
        target: { value: "2" }
      });

      await waitFor(() => {
        expect((screen.getByLabelText("默认 Space") as HTMLSelectElement).value).toBe("2");
      });

      act(() => {
        activeLocale = "en-US";
        for (const fn of localeListeners) fn();
      });

      expect(screen.getByText("MCP Mounted")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Connect & Save" })).toBeTruthy();
      });
    } finally {
      detachLocale();
    }
  });

  it("disables disconnect and space select for env-managed connections", async () => {
    const detachLocale = attachLocaleRuntime({
      getSnapshot: () => ({ active: "en-US" }),
      subscribe: () => () => undefined
    });

    mockFetch({
      "/squid-deploy-api/status": () => ({
        ...connectedStatus,
        credentialSource: "env"
      })
    });

    try {
      render(<SettingsSection />);
      await waitFor(() => {
        expect(screen.getByText("Managed by Environment")).toBeTruthy();
      });

      expect((screen.getByRole("button", { name: "Disconnect" }) as HTMLButtonElement).disabled).toBe(
        true
      );
      expect((screen.getByLabelText("Default Space") as HTMLSelectElement).disabled).toBe(true);
      expect(screen.getByRole("button", { name: "Override Locally" })).toBeTruthy();
    } finally {
      detachLocale();
    }
  });

  it("allows numeric Space ID input when spaces list is empty and shows unknown defaultSpaceId option", async () => {
    const detachLocale = attachLocaleRuntime({
      getSnapshot: () => ({ active: "en-US" }),
      subscribe: () => () => undefined
    });

    const { defaultSpaceId: _ignored, ...withoutSpace } = connectedStatus;
    let current: IConnectionStatus = {
      ...withoutSpace,
      spaces: []
    };
    mockFetch({
      "/squid-deploy-api/status": () => current,
      "/squid-deploy-api/space": (init) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { spaceId: number | null };
        const { defaultSpaceId: _prev, ...rest } = current;
        current = parsed.spaceId === null ? rest : { ...rest, defaultSpaceId: parsed.spaceId };
        return current;
      }
    });

    try {
      render(<SettingsSection />);
      await waitFor(() => {
        expect(screen.getByLabelText("Default Space ID")).toBeTruthy();
      });

      fireEvent.change(screen.getByLabelText("Default Space ID"), { target: { value: "9" } });
      fireEvent.click(screen.getByRole("button", { name: "Save Space" }));

      await waitFor(() => {
        expect((screen.getByLabelText("Default Space ID") as HTMLInputElement).value).toBe("9");
      });

      // Updating API key on the same URL preserves defaultSpaceId.
      let connectBody: Record<string, unknown> | undefined;
      mockFetch({
        "/squid-deploy-api/status": () => current,
        "/squid-deploy-api/connect": (init) => {
          connectBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return { ...current, mcpMounted: false };
        }
      });

      fireEvent.click(screen.getByRole("button", { name: "Update Config" }));
      fireEvent.change(screen.getByLabelText("AI Agent API Key"), {
        target: { value: "squid-rotated-secret" }
      });
      fireEvent.click(screen.getByRole("button", { name: "Connect & Save" }));

      await waitFor(() => {
        expect(connectBody?.defaultSpaceId).toBe(9);
        expect(
          screen.getByText("Saved Squid connection, but failed to mount MCP client.")
        ).toBeTruthy();
      });
    } finally {
      detachLocale();
    }
  });

  it("registers only settings.section and plugins.bundle.config in client apply() without touching un-injected ctx.locale", () => {
    const registeredSlots: string[] = [];
    const strictCtx = {
      slots: {
        inject: (_name: string, callback: () => unknown) => callback(),
        register: (options: { name: string }) => {
          registeredSlots.push(options.name);
          return () => undefined;
        }
      },
      get locale(): unknown {
        throw new Error("Cordis strict service access: locale is not injected");
      },
      inject: (names: string[], cb: (child: { locale?: unknown }) => void) => {
        if (names.includes("locale")) {
          cb({
            locale: {
              getSnapshot: () => ({ active: "zh-CN" }),
              subscribe: () => () => undefined
            }
          });
        }
      }
    };

    expect(() => applyClient(strictCtx)).not.toThrow();
    expect(registeredSlots).toEqual(["settings.section", "plugins.bundle.config"]);
    expect(registeredSlots).not.toContain("sidebar.panellist");
    expect(registeredSlots).not.toContain("main");
  });
});
