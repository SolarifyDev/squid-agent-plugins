import type { ISquidSpace } from "../shared/types.ts";
import { ConfigError, validateBaseUrl } from "./config.ts";

const LATEST_PROTOCOL_VERSION = "2025-11-25";
const DEFAULT_TIMEOUT_MS = 15_000;
const CLIENT_NAME = "squid-deploy";
const CLIENT_VERSION = "0.1.0";

export type SquidProbeErrorCode =
  | "unauthorized"
  | "forbidden"
  | "unreachable"
  | "invalid_response"
  | "invalid_url";

export class SquidProbeError extends Error {
  readonly code: SquidProbeErrorCode;
  readonly status: number;

  constructor(code: SquidProbeErrorCode, message: string, status = 502) {
    super(message);
    this.name = "SquidProbeError";
    this.code = code;
    this.status = status;
  }
}

export interface ISquidProbeInput {
  baseUrl: string;
  apiKey: string;
  defaultSpaceId?: number;
  timeoutMs?: number;
}

export interface ISquidProbeResult {
  baseUrl: string;
  serverVersion?: string;
  agentContractVersion?: number;
  defaultSpaceId?: number;
  spaces: ISquidSpace[];
}

export function redactSecret(text: string, secret?: string): string {
  if (secret === undefined || secret.length === 0) return text;
  return text.split(secret).join("[redacted]");
}

export async function probeSquidConnection(input: ISquidProbeInput): Promise<ISquidProbeResult> {
  let baseUrl: string;
  try {
    baseUrl = validateBaseUrl(input.baseUrl);
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new SquidProbeError("invalid_url", error.message, 400);
    }
    throw error;
  }

  const endpoint = `${baseUrl}/mcp`;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const apiKey = input.apiKey.trim();

  const initResponse = await postJsonRpc(
    endpoint,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION }
      }
    },
    apiKey,
    input.defaultSpaceId,
    undefined,
    undefined,
    timeoutMs
  );

  const initResult = asRecord(initResponse.message.result);
  if (
    initResult === undefined ||
    (typeof initResult.protocolVersion !== "string" &&
      asRecord(initResult.capabilities) === undefined &&
      asRecord(initResult.serverInfo) === undefined)
  ) {
    throw new SquidProbeError(
      "invalid_response",
      "Endpoint did not return a valid MCP initialize result.",
      502
    );
  }
  const protocolVersion =
    typeof initResult.protocolVersion === "string" && initResult.protocolVersion.length > 0
      ? initResult.protocolVersion
      : LATEST_PROTOCOL_VERSION;
  const serverInfo = asRecord(initResult.serverInfo);
  const initServerVersion =
    typeof serverInfo?.version === "string" && serverInfo.version.length > 0
      ? serverInfo.version
      : undefined;

  let contextData: Record<string, unknown> | undefined;
  try {
    const contextResponse = await postJsonRpc(
      endpoint,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "squid_get_context",
          arguments: {}
        }
      },
      apiKey,
      input.defaultSpaceId,
      protocolVersion,
      initResponse.sessionId,
      timeoutMs
    );
    contextData = extractContextPayload(contextResponse.message);
  } catch {
    // Graceful fallback: initialize already validated connectivity and API key.
    contextData = undefined;
  }

  const serverVersion =
    (typeof contextData?.serverVersion === "string" && contextData.serverVersion.length > 0
      ? contextData.serverVersion
      : undefined) ?? initServerVersion;
  const agentContractVersion =
    typeof contextData?.agentContractVersion === "number" &&
    Number.isInteger(contextData.agentContractVersion)
      ? contextData.agentContractVersion
      : undefined;
  const contextDefaultSpaceId =
    typeof contextData?.defaultSpaceId === "number" &&
    Number.isInteger(contextData.defaultSpaceId) &&
    contextData.defaultSpaceId > 0
      ? contextData.defaultSpaceId
      : undefined;
  const spaces = parseSpaces(contextData?.spaces);

  return {
    baseUrl,
    ...(serverVersion === undefined ? {} : { serverVersion }),
    ...(agentContractVersion === undefined ? {} : { agentContractVersion }),
    ...(contextDefaultSpaceId === undefined ? {} : { defaultSpaceId: contextDefaultSpaceId }),
    spaces
  };
}

interface IRpcEnvelope {
  id?: unknown;
  result?: unknown;
  error?: unknown;
}

interface IRpcCallResult {
  message: IRpcEnvelope;
  sessionId?: string;
}

async function postJsonRpc(
  endpoint: string,
  payload: Record<string, unknown>,
  apiKey: string,
  defaultSpaceId: number | undefined,
  protocolVersion: string | undefined,
  sessionId: string | undefined,
  timeoutMs: number
): Promise<IRpcCallResult> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "X-API-KEY": apiKey
  };
  if (defaultSpaceId !== undefined) {
    headers["X-Space-Id"] = String(defaultSpaceId);
  }
  if (protocolVersion !== undefined) {
    headers["MCP-Protocol-Version"] = protocolVersion;
  }
  if (sessionId !== undefined) {
    headers["Mcp-Session-Id"] = sessionId;
  }

  let response: Response;
  let responseText: string;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
    responseText = await response.text();
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    throw new SquidProbeError(
      "unreachable",
      redactSecret(`Unable to reach Squid MCP endpoint (${endpoint}): ${raw}`, apiKey),
      502
    );
  }

  if (response.status === 401) {
    throw new SquidProbeError("unauthorized", "Squid rejected the API key (HTTP 401).", 401);
  }
  if (response.status === 403) {
    throw new SquidProbeError(
      "forbidden",
      "Squid refused the request (HTTP 403): insufficient permissions or disallowed origin.",
      403
    );
  }
  if (!response.ok) {
    const snippet = redactSecret(responseText.trim(), apiKey).slice(0, 300);
    throw new SquidProbeError(
      "invalid_response",
      `Squid returned HTTP ${response.status}${snippet.length > 0 ? `: ${snippet}` : ""}.`,
      502
    );
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  const message = contentType.includes("text/event-stream")
    ? parseSseResponse(responseText, payload.id, apiKey)
    : parseJsonResponse(responseText, apiKey);

  if (message.error !== undefined) {
    const errRecord = asRecord(message.error);
    const errMessage =
      typeof errRecord?.message === "string" ? errRecord.message : "Squid MCP returned an error.";
    throw new SquidProbeError("invalid_response", redactSecret(errMessage, apiKey), 502);
  }

  const nextSessionId = response.headers.get("mcp-session-id") ?? undefined;
  return {
    message,
    ...(nextSessionId === undefined ? {} : { sessionId: nextSessionId })
  };
}

function parseJsonResponse(text: string, apiKey: string): IRpcEnvelope {
  try {
    const parsed: unknown = JSON.parse(text);
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    const record = asRecord(first);
    if (record === undefined) {
      throw new SquidProbeError("invalid_response", "Squid returned a non-object JSON payload.");
    }
    return record;
  } catch (error) {
    if (error instanceof SquidProbeError) throw error;
    throw new SquidProbeError(
      "invalid_response",
      redactSecret("Squid returned invalid JSON from the MCP endpoint.", apiKey),
      502
    );
  }
}

function parseSseResponse(text: string, expectedId: unknown, apiKey: string): IRpcEnvelope {
  const frames = text.split(/\r?\n\r?\n/u);
  const messages: IRpcEnvelope[] = [];

  for (const frame of frames) {
    const dataLines: string[] = [];
    for (const line of frame.split(/\r?\n/u)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const raw = dataLines.join("\n").trim();
    if (raw.length === 0) continue;

    try {
      const parsed: unknown = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of list) {
        const record = asRecord(item);
        if (record !== undefined) messages.push(record);
      }
    } catch {
      // Skip non-JSON SSE control frames.
    }
  }

  const matched =
    expectedId !== undefined
      ? messages.find((item) => item.id === expectedId)
      : messages[0];
  if (matched === undefined) {
    throw new SquidProbeError(
      "invalid_response",
      redactSecret("Squid SSE stream ended without a JSON-RPC response.", apiKey),
      502
    );
  }
  return matched;
}

function extractContextPayload(envelope: IRpcEnvelope): Record<string, unknown> | undefined {
  const result = asRecord(envelope.result);
  if (result === undefined || result.isError === true) return undefined;

  const structured = asRecord(result.structuredContent);
  if (structured !== undefined) {
    return asRecord(structured.data) ?? structured;
  }

  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      const block = asRecord(item);
      if (block?.type !== "text" || typeof block.text !== "string") continue;
      try {
        const parsed = asRecord(JSON.parse(block.text));
        if (parsed !== undefined) {
          return asRecord(parsed.data) ?? parsed;
        }
      } catch {
        // Ignore non-JSON text blocks.
      }
    }
  }

  return undefined;
}

function parseSpaces(value: unknown): ISquidSpace[] {
  if (!Array.isArray(value)) return [];
  const spaces: ISquidSpace[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (
      record === undefined ||
      typeof record.id !== "number" ||
      !Number.isInteger(record.id) ||
      typeof record.name !== "string"
    ) {
      continue;
    }
    const slug = typeof record.slug === "string" ? record.slug : undefined;
    const policyRecord = asRecord(record.policy);
    const agentAccess =
      typeof policyRecord?.agentAccess === "string" ? policyRecord.agentAccess : undefined;

    spaces.push({
      id: record.id,
      name: record.name,
      ...(slug === undefined ? {} : { slug }),
      ...(agentAccess === undefined ? {} : { policy: { agentAccess } })
    });
  }
  return spaces;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
