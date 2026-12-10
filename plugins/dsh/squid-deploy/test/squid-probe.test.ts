import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { probeSquidConnection, SquidProbeError } from "../src/host/squid-probe.ts";

interface IReceivedRequest {
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}

const activeServers: Server[] = [];

async function startFakeSquid(
  handler: (req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse) => void
): Promise<{ url: string; received: IReceivedRequest[] }> {
  const received: IReceivedRequest[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      received.push({ headers: req.headers, body });
      handler(req, body, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  activeServers.push(server);
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, received };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

describe("probeSquidConnection", () => {
  it("handshakes via JSON initialize and extracts spaces and versions from content text", async () => {
    const fake = await startFakeSquid((_req, body, res) => {
      if (body.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-11-25",
              serverInfo: { name: "squid", version: "1.9.0" }
            }
          })
        );
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  data: {
                    serverVersion: "2.4.1",
                    agentContractVersion: 3,
                    defaultSpaceId: 2,
                    spaces: [
                      { id: 1, name: "Default", slug: "default", policy: { agentAccess: "Enabled" } },
                      { id: 2, name: "Production", slug: "prod", policy: { agentAccess: "ReadOnly" } }
                    ]
                  }
                })
              }
            ]
          }
        })
      );
    });

    const result = await probeSquidConnection({
      baseUrl: `${fake.url}/mcp/`,
      apiKey: "squid-probe-secret-1",
      defaultSpaceId: 2
    });

    expect(result).toEqual({
      baseUrl: fake.url,
      serverVersion: "2.4.1",
      agentContractVersion: 3,
      defaultSpaceId: 2,
      spaces: [
        { id: 1, name: "Default", slug: "default", policy: { agentAccess: "Enabled" } },
        { id: 2, name: "Production", slug: "prod", policy: { agentAccess: "ReadOnly" } }
      ]
    });
    expect(fake.received).toHaveLength(2);
    expect(fake.received[0]?.headers["x-api-key"]).toBe("squid-probe-secret-1");
    expect(fake.received[1]?.headers["mcp-protocol-version"]).toBe("2025-11-25");
    expect(fake.received[1]?.headers["x-space-id"]).toBe("2");
  });

  it("parses SSE responses with structuredContent", async () => {
    const fake = await startFakeSquid((_req, body, res) => {
      if (body.method === "initialize") {
        const sse =
          "event: message\n" +
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-03-26", serverInfo: { version: "3.0.0" } }
          })}\n\n`;
        res.writeHead(200, { "Content-Type": "text/event-stream" }).end(sse);
        return;
      }

      const sse =
        ": keepalive\n" +
        `data: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              data: {
                agentContractVersion: 3,
                spaces: [{ id: 7, name: "Staging", slug: "staging" }]
              }
            }
          }
        })}\n\n`;
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(sse);
    });

    const result = await probeSquidConnection({
      baseUrl: fake.url,
      apiKey: "squid-probe-secret-2"
    });

    expect(result).toEqual({
      baseUrl: fake.url,
      serverVersion: "3.0.0",
      agentContractVersion: 3,
      spaces: [{ id: 7, name: "Staging", slug: "staging" }]
    });
  });

  it("falls back cleanly when squid_get_context fails after initialize succeeds", async () => {
    const fake = await startFakeSquid((_req, body, res) => {
      if (body.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-11-25", serverInfo: { version: "1.0.0" } }
          })
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32601, message: "Tool not found" }
        })
      );
    });

    const result = await probeSquidConnection({
      baseUrl: fake.url,
      apiKey: "squid-probe-secret-3"
    });

    expect(result).toEqual({
      baseUrl: fake.url,
      serverVersion: "1.0.0",
      spaces: []
    });
  });

  it("maps 401, 403, unreachable, and redacts echoed secrets", async () => {
    const secret = "squid-probe-secret-echo-999";
    const fake = await startFakeSquid((req, _body, res) => {
      const mode = req.headers["x-space-id"];
      if (mode === "1") {
        res.writeHead(401).end("Unauthorized");
        return;
      }
      if (mode === "2") {
        res.writeHead(403).end("Forbidden");
        return;
      }
      res.writeHead(500).end(`Unexpected failure for ${secret}`);
    });

    await expect(
      probeSquidConnection({ baseUrl: fake.url, apiKey: secret, defaultSpaceId: 1 })
    ).rejects.toMatchObject({ code: "unauthorized", status: 401 } satisfies Partial<SquidProbeError>);

    await expect(
      probeSquidConnection({ baseUrl: fake.url, apiKey: secret, defaultSpaceId: 2 })
    ).rejects.toMatchObject({ code: "forbidden", status: 403 } satisfies Partial<SquidProbeError>);

    let echoedError: unknown;
    try {
      await probeSquidConnection({ baseUrl: fake.url, apiKey: secret, defaultSpaceId: 3 });
    } catch (error) {
      echoedError = error;
    }
    expect(echoedError).toBeInstanceOf(SquidProbeError);
    expect((echoedError as SquidProbeError).message).not.toContain(secret);
    expect((echoedError as SquidProbeError).message).toContain("[redacted]");

    await expect(
      probeSquidConnection({ baseUrl: "http://127.0.0.1:1", apiKey: secret, timeoutMs: 1_500 })
    ).rejects.toMatchObject({ code: "unreachable" } satisfies Partial<SquidProbeError>);
  });

  it("rejects non-MCP 200 JSON responses and SSE streams lacking matching initialize id", async () => {
    const nonMcp = await startFakeSquid((_req, _body, res) => {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
    });
    await expect(
      probeSquidConnection({ baseUrl: nonMcp.url, apiKey: "squid-probe-secret-4" })
    ).rejects.toMatchObject({ code: "invalid_response", status: 502 } satisfies Partial<SquidProbeError>);

    const sseNotifyOnly = await startFakeSquid((_req, _body, res) => {
      const sse = `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/ping" })}\n\n`;
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(sse);
    });
    await expect(
      probeSquidConnection({ baseUrl: sseNotifyOnly.url, apiKey: "squid-probe-secret-5" })
    ).rejects.toMatchObject({ code: "invalid_response", status: 502 } satisfies Partial<SquidProbeError>);
  });

  it("maps body-read timeout to unreachable and redacts secret spanning 300-char boundary", async () => {
    const secret = "squid-boundary-secret-value-xyz";
    const boundaryPrefix = "x".repeat(290);
    const echoAcrossBoundary = await startFakeSquid((_req, _body, res) => {
      res.writeHead(500).end(`${boundaryPrefix}${secret}tail`);
    });

    let err: unknown;
    try {
      await probeSquidConnection({ baseUrl: echoAcrossBoundary.url, apiKey: secret });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SquidProbeError);
    expect((err as SquidProbeError).message).not.toContain("squid-boundary");

    const stalledBody = await startFakeSquid((_req, _body, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": waiting\n");
    });
    await expect(
      probeSquidConnection({ baseUrl: stalledBody.url, apiKey: secret, timeoutMs: 80 })
    ).rejects.toMatchObject({ code: "unreachable", status: 502 } satisfies Partial<SquidProbeError>);
  });

  it("resolves SSE response as soon as matching id arrives without waiting for stream close", async () => {
    const keepAliveSse = await startFakeSquid((_req, body, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (body.method === "initialize") {
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-11-25", serverInfo: { version: "4.0.0" } }
          })}\n\n`
        );
        // Intentionally do NOT call res.end() to simulate a keep-alive SSE stream.
        return;
      }
      res.write(
        `data: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { structuredContent: { data: { spaces: [{ id: 1, name: "Default" }] } } }
        })}\n\n`
      );
    });

    const result = await probeSquidConnection({
      baseUrl: keepAliveSse.url,
      apiKey: "squid-keepalive-secret",
      timeoutMs: 1_000
    });
    expect(result.serverVersion).toBe("4.0.0");
    expect(result.spaces).toEqual([{ id: 1, name: "Default" }]);
  });
});
