import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { IConnectionStatus } from "../src/shared/types.ts";
import { createSquidRequestHandler, type ISquidServiceLike } from "../src/host/http.ts";
import { SquidServiceError } from "../src/host/service.ts";

const servers: Server[] = [];

async function startTestHttp(
  service: ISquidServiceLike,
  rejection?: 401 | 403 | "missing_guard"
): Promise<string> {
  const handler = createSquidRequestHandler({
    service,
    getConnectionGuard: () => {
      if (rejection === "missing_guard") return undefined;
      return {
        requestRejection: () => rejection
      };
    }
  });
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

const baseStatus: IConnectionStatus = {
  connected: false,
  spaces: [],
  credentialSource: "none",
  mcpMounted: false,
  storage: "keychain",
  keychainAvailable: true,
  credentialStoreAvailable: false
};

describe("Squid HTTP routes", () => {
  it("enforces connectionGuard rejections", async () => {
    const service: ISquidServiceLike = {
      status: async () => baseStatus,
      connect: async () => baseStatus,
      testConnection: async () => baseStatus,
      switchSpace: async () => baseStatus,
      disconnect: async () => baseStatus
    };

    const url = await startTestHttp(service, 401);
    const res = await fetch(`${url}/squid-deploy-api/status`);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: "host_unauthorized" } });

    const missingGuardUrl = await startTestHttp(service, "missing_guard");
    const missingGuardRes = await fetch(`${missingGuardUrl}/squid-deploy-api/status`);
    expect(missingGuardRes.status).toBe(503);
    expect(await missingGuardRes.json()).toMatchObject({
      error: { code: "host_guard_unavailable" }
    });
  });

  it("rejects POST requests without application/json Content-Type with 415", async () => {
    const service: ISquidServiceLike = {
      status: async () => baseStatus,
      connect: async () => baseStatus,
      testConnection: async () => baseStatus,
      switchSpace: async () => baseStatus,
      disconnect: async () => baseStatus
    };

    const url = await startTestHttp(service);

    const formRes = await fetch(`${url}/squid-deploy-api/connect`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "baseUrl=http://evil.local"
    });
    expect(formRes.status).toBe(415);
    expect(await formRes.json()).toMatchObject({
      error: { code: "unsupported_media_type" }
    });

    const textRes = await fetch(`${url}/squid-deploy-api/disconnect`, {
      method: "POST",
      headers: { "content-type": "text/plain" }
    });
    expect(textRes.status).toBe(415);
  });

  it("handles status, connect, space, test, disconnect, and error codes with no-store", async () => {
    let current: IConnectionStatus = { ...baseStatus };
    const service: ISquidServiceLike = {
      status: async () => current,
      connect: async (input) => {
        current = {
          ...baseStatus,
          connected: true,
          baseUrl: input.baseUrl,
          credentialSource: "stored",
          mcpMounted: true
        };
        return current;
      },
      testConnection: async () => current,
      switchSpace: async (input) => {
        if (input.spaceId === 999) {
          throw new SquidServiceError("managed_by_environment", "Managed by env", 409);
        }
        current = {
          ...current,
          ...(input.spaceId === null ? {} : { defaultSpaceId: input.spaceId })
        };
        return current;
      },
      disconnect: async () => {
        current = { ...baseStatus };
        return current;
      }
    };

    const url = await startTestHttp(service);

    const statusRes = await fetch(`${url}/squid-deploy-api/status`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get("cache-control")).toBe("no-store");
    expect(await statusRes.json()).toEqual(baseStatus);

    const connectRes = await fetch(`${url}/squid-deploy-api/connect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseUrl: "http://localhost:5000", apiKey: "squid-http-secret" })
    });
    expect(connectRes.status).toBe(200);
    const connectBody = (await connectRes.json()) as Record<string, unknown>;
    expect(connectBody.connected).toBe(true);
    expect(JSON.stringify(connectBody)).not.toContain("squid-http-secret");

    const conflictRes = await fetch(`${url}/squid-deploy-api/space`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ spaceId: 999 })
    });
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toMatchObject({
      error: { code: "managed_by_environment" }
    });

    const badJsonRes = await fetch(`${url}/squid-deploy-api/connect`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad-json"
    });
    expect(badJsonRes.status).toBe(400);

    const missingRes = await fetch(`${url}/squid-deploy-api/unknown`);
    expect(missingRes.status).toBe(404);
  });
});
