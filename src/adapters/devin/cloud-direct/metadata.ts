import { randomBytes } from "node:crypto";
import { encodeMessage, encodeString, encodeTimestampBody, encodeVarintField } from "./wire.js";

const DEFAULT_CORE_CLIENT_VERSION = "3.9.19";
const DEFAULT_CHAT_CLIENT_VERSION = "2026.8.18";
const DEVIN_JWT_PREFIX = "devin-session-token$";
const JWT_SHAPE_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

export interface MetadataInput {
  apiKey: string;
  userJwt?: string;
  sessionId: string;
  requestId: bigint;
  triggerId: string;
  windsurfVersion?: string;
  osName?: string;
  cloudChatShape?: boolean;
  deviceHex?: string;
}

export function normalizeDevinSessionToken(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed || trimmed.includes("$")) return apiKey;
  if (JWT_SHAPE_RE.test(trimmed)) return `${DEVIN_JWT_PREFIX}${trimmed}`;
  return apiKey;
}

function defaultOsName(): string {
  switch (process.platform) {
    case "darwin":
      return "darwin";
    case "win32":
      return "windows";
    default:
      return "linux";
  }
}

export function buildMetadata(input: MetadataInput): Buffer {
  const normalizedKey = normalizeDevinSessionToken(input.apiKey);

  if (input.cloudChatShape) {
    const clientVersion =
      input.windsurfVersion?.trim() ||
      process.env.EASYPROXY_DEVIN_CHAT_CLIENT_VERSION?.trim() ||
      DEFAULT_CHAT_CLIENT_VERSION;
    const fields: Buffer[] = [
      encodeString(1, "chisel"),
      encodeString(2, clientVersion),
      encodeString(3, normalizedKey),
      encodeString(4, "en"),
      encodeString(5, input.osName ?? "windows"),
      encodeString(7, clientVersion),
      encodeString(12, "chisel"),
    ];
    if (input.userJwt) {
      fields.push(encodeString(21, input.userJwt));
    }
    fields.push(encodeString(31, input.deviceHex ?? randomBytes(366).toString("hex")));
    return Buffer.concat(fields);
  }

  const clientVersion =
    input.windsurfVersion?.trim() ||
    process.env.EASYPROXY_DEVIN_CLIENT_VERSION?.trim() ||
    DEFAULT_CORE_CLIENT_VERSION;

  const fields: Buffer[] = [
    encodeString(1, "windsurf"),
    encodeString(2, clientVersion),
    encodeString(3, normalizedKey),
    encodeString(4, "en"),
    encodeString(5, input.osName ?? defaultOsName()),
    encodeString(7, clientVersion),
    encodeVarintField(9, input.requestId),
    encodeString(10, input.sessionId),
    encodeString(12, "windsurf"),
    encodeMessage(16, encodeTimestampBody()),
    encodeString(25, input.triggerId),
    encodeString(26, "Unset"),
    encodeString(28, "windsurf"),
  ];
  if (input.userJwt) {
    fields.push(encodeString(21, input.userJwt));
  }
  return Buffer.concat(fields);
}
