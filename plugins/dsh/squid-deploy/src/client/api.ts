import type { IApiError, IConnectInput, IConnectionStatus } from "../shared/types.ts";

const PATHS = {
  status: "/squid-deploy-api/status",
  connect: "/squid-deploy-api/connect",
  test: "/squid-deploy-api/test",
  space: "/squid-deploy-api/space",
  disconnect: "/squid-deploy-api/disconnect"
} as const;

const REQUEST_TIMEOUT_MS = 30_000;

export class SquidApiError extends Error implements IApiError {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SquidApiError";
    this.code = code;
  }
}

export async function getStatus(): Promise<IConnectionStatus> {
  const status = asStatus(await request(PATHS.status, "GET"));
  if (status === undefined) {
    throw new SquidApiError("invalid_response", "Host returned an unrecognized connection status.");
  }
  return status;
}

export async function connectSquid(input: IConnectInput): Promise<IConnectionStatus> {
  const status =
    asStatus(
      await request(PATHS.connect, "POST", {
        baseUrl: input.baseUrl,
        apiKey: input.apiKey,
        ...(input.defaultSpaceId === undefined ? {} : { defaultSpaceId: input.defaultSpaceId })
      })
    ) ?? (await getStatus());
  return status;
}

export async function testConnection(): Promise<IConnectionStatus> {
  return asStatus(await request(PATHS.test, "POST")) ?? (await getStatus());
}

export async function switchSpace(spaceId: number | null): Promise<IConnectionStatus> {
  return asStatus(await request(PATHS.space, "POST", { spaceId })) ?? (await getStatus());
}

export async function disconnectSquid(): Promise<IConnectionStatus> {
  return asStatus(await request(PATHS.disconnect, "POST")) ?? (await getStatus());
}

export function toApiError(cause: unknown): IApiError {
  if (cause instanceof SquidApiError) {
    return { code: cause.code, message: cause.message };
  }
  if (cause instanceof Error && cause.name === "AbortError") {
    return { code: "timeout", message: "Request timed out." };
  }
  return {
    code: "network_error",
    message: "Unable to reach the local host service."
  };
}

async function request(
  path: string,
  method: "GET" | "POST",
  body?: unknown
): Promise<unknown> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  const requestBody = method === "POST" ? (body ?? {}) : undefined;

  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers:
        method === "POST"
          ? { accept: "application/json", "content-type": "application/json" }
          : { accept: "application/json" },
      ...(requestBody === undefined ? {} : { body: JSON.stringify(requestBody) }),
      signal: controller.signal
    });
  } catch (cause) {
    if (controller.signal.aborted) {
      throw new SquidApiError("timeout", "Request timed out.");
    }
    throw new SquidApiError(
      "network_error",
      cause instanceof Error ? cause.message : "Unable to reach the local host service."
    );
  } finally {
    globalThis.clearTimeout(timer);
  }

  const payload = await readBody(response);
  if (!response.ok) {
    throw errorFromResponse(response.status, payload);
  }
  return payload;
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function errorFromResponse(status: number, payload: unknown): SquidApiError {
  if (typeof payload === "object" && payload !== null) {
    const obj = payload as Record<string, unknown>;
    const nested =
      typeof obj.error === "object" && obj.error !== null
        ? (obj.error as Record<string, unknown>)
        : obj;
    const code = typeof nested.code === "string" ? nested.code : `http_${status}`;
    const message =
      typeof nested.message === "string" && nested.message.length > 0
        ? nested.message
        : `HTTP ${status}`;
    return new SquidApiError(code, message);
  }
  return new SquidApiError(`http_${status}`, `HTTP ${status}`);
}

function asStatus(value: unknown): IConnectionStatus | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const obj = value as Record<string, unknown>;
  if (typeof obj.connected !== "boolean" || !Array.isArray(obj.spaces)) return undefined;
  return obj as unknown as IConnectionStatus;
}
