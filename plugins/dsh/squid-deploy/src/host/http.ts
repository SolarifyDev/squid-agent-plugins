import type { IncomingMessage, ServerResponse } from "node:http";
import type { IConnectInput, IConnectionStatus, ISwitchSpaceInput } from "../shared/types.ts";
import { ConfigError } from "./config.ts";
import type {
  IConnectionGuard,
  IHostContext,
  IWebRoute,
  IWebServerLike
} from "./context.ts";
import { CredentialError } from "./credentials.ts";
import { SquidProbeError } from "./squid-probe.ts";
import { SquidServiceError, toApiError } from "./service.ts";

export const SQUID_DEPLOY_API_PREFIX = "/squid-deploy-api";

const MAX_BODY_BYTES = 64 * 1024;

export interface ISquidServiceLike {
  status(): Promise<IConnectionStatus>;
  connect(input: IConnectInput): Promise<IConnectionStatus>;
  testConnection(): Promise<IConnectionStatus>;
  switchSpace(input: ISwitchSpaceInput): Promise<IConnectionStatus>;
  disconnect(): Promise<IConnectionStatus>;
}

export interface ISquidRequestHandlerOptions {
  service: ISquidServiceLike;
  getConnectionGuard?: () => IConnectionGuard | undefined;
}

export type SquidRequestHandler = (
  request: IncomingMessage,
  response: ServerResponse
) => Promise<void>;

export function createSquidRequestHandler(
  options: ISquidRequestHandlerOptions
): SquidRequestHandler {
  const getGuard = options.getConnectionGuard ?? (() => undefined);
  return (request, response) => handleRequest(options.service, getGuard, request, response);
}

export function registerSquidRoutes(ctx: IHostContext, service: ISquidServiceLike): void {
  const initialConnection = ctx.reflect?.get("connection");
  let connectionGuard = isConnectionGuard(initialConnection) ? initialConnection : undefined;

  ctx.inject(["connection"], (connectionCtx) => {
    const connection = connectionCtx.connection;
    if (!isConnectionGuard(connection)) return;
    connectionGuard = connection;
    connectionCtx.effect(
      () => () => {
        if (connectionGuard === connection) connectionGuard = undefined;
      },
      "squid-deploy: browser connection guard"
    );
  });

  const handler = createSquidRequestHandler({
    service,
    getConnectionGuard: () => connectionGuard
  });

  ctx.inject(["webServer"], (webCtx) => {
    const webServer = webCtx.webServer;
    if (!isWebServer(webServer)) {
      console.error("[squid-deploy] webServer is unavailable; settings routes were not registered");
      return;
    }

    const route: IWebRoute = {
      auth: "required",
      kind: "prefix",
      path: SQUID_DEPLOY_API_PREFIX,
      handler
    };
    webCtx.effect(() => webServer.register(route), "squid-deploy: settings routes");
  });
}

async function handleRequest(
  service: ISquidServiceLike,
  getConnectionGuard: () => IConnectionGuard | undefined,
  request: IncomingMessage,
  response: ServerResponse
): Promise<void> {
  const guard = getConnectionGuard();
  if (guard === undefined) {
    sendJson(response, 503, {
      error: {
        code: "host_guard_unavailable",
        message: "Host connection guard is not ready yet."
      }
    });
    return;
  }

  const rejection = guard.requestRejection({ headers: request.headers });
  if (rejection === 401 || rejection === 403) {
    sendJson(response, rejection, {
      error: {
        code: rejection === 401 ? "host_unauthorized" : "host_forbidden",
        message: rejection === 401 ? "Host authentication required." : "Host request forbidden."
      }
    });
    return;
  }

  const pathname = extractSubPath(request.url);
  const method = (request.method ?? "GET").toUpperCase();

  if (method === "POST" && !isJsonContentType(request.headers["content-type"])) {
    sendJson(response, 415, {
      error: {
        code: "unsupported_media_type",
        message: "Content-Type must be application/json."
      }
    });
    return;
  }

  try {
    if (method === "GET" && pathname === "/status") {
      sendJson(response, 200, await service.status());
      return;
    }

    if (method === "POST" && pathname === "/connect") {
      const body = await readJsonObject(request);
      const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl : "";
      const apiKey = typeof body.apiKey === "string" ? body.apiKey : "";
      const defaultSpaceId =
        typeof body.defaultSpaceId === "number" ? body.defaultSpaceId : undefined;
      const next = await service.connect({
        baseUrl,
        apiKey,
        ...(defaultSpaceId === undefined ? {} : { defaultSpaceId })
      });
      sendJson(response, 200, next);
      return;
    }

    if (method === "POST" && pathname === "/test") {
      sendJson(response, 200, await service.testConnection());
      return;
    }

    if (method === "POST" && pathname === "/space") {
      const body = await readJsonObject(request);
      const rawSpace = body.spaceId;
      if (rawSpace !== null && typeof rawSpace !== "number") {
        throw new SquidServiceError(
          "invalid_space_id",
          "spaceId must be a positive integer or null.",
          400
        );
      }
      sendJson(response, 200, await service.switchSpace({ spaceId: rawSpace }));
      return;
    }

    if (method === "POST" && pathname === "/disconnect") {
      sendJson(response, 200, await service.disconnect());
      return;
    }

    sendJson(response, 404, {
      error: { code: "not_found", message: `Unknown route: ${method} ${pathname}` }
    });
  } catch (error) {
    const status = errorStatusOf(error);
    sendJson(response, status, { error: toApiError(error) });
  }
}

function extractSubPath(rawUrl: string | undefined): string {
  const parsed = new URL(rawUrl ?? "/", "http://127.0.0.1");
  const full = parsed.pathname;
  if (full.startsWith(SQUID_DEPLOY_API_PREFIX)) {
    const rest = full.slice(SQUID_DEPLOY_API_PREFIX.length);
    return rest.length === 0 ? "/" : rest;
  }
  return full;
}

async function readJsonObject(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new SquidServiceError("payload_too_large", "Request body exceeds 64 KiB limit.", 413);
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text.length === 0) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SquidServiceError("invalid_json", "Request body must be valid JSON.", 400);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SquidServiceError("invalid_json", "Request body must be a JSON object.", 400);
  }
  return parsed as Record<string, unknown>;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  response.end(JSON.stringify(body));
}

function errorStatusOf(error: unknown): number {
  if (
    error instanceof SquidServiceError ||
    error instanceof SquidProbeError ||
    error instanceof CredentialError ||
    error instanceof ConfigError
  ) {
    return error.status;
  }
  return 500;
}

function isJsonContentType(raw: string | string[] | undefined): boolean {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return false;
  const essence = value.split(";")[0]?.trim().toLowerCase();
  return essence === "application/json";
}

function isWebServer(value: unknown): value is IWebServerLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "register" in value &&
    typeof (value as { register?: unknown }).register === "function"
  );
}

function isConnectionGuard(value: unknown): value is IConnectionGuard {
  return (
    typeof value === "object" &&
    value !== null &&
    "requestRejection" in value &&
    typeof (value as { requestRejection?: unknown }).requestRejection === "function"
  );
}
