import { randomBytes } from "node:crypto";
import { encodeTimestampBody, ProtoWriter } from "./wire.js";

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
    const w = new ProtoWriter(1024);
    w.string(1, "chisel")
      .string(2, clientVersion)
      .string(3, normalizedKey)
      .string(4, "en")
      .string(5, input.osName ?? "windows")
      .string(7, clientVersion)
      .string(12, "chisel");
    if (input.userJwt) {
      w.string(21, input.userJwt);
    }
    w.string(31, input.deviceHex ?? randomBytes(366).toString("hex"));
    return w.finish();
  }

  const clientVersion =
    input.windsurfVersion?.trim() ||
    process.env.EASYPROXY_DEVIN_CLIENT_VERSION?.trim() ||
    DEFAULT_CORE_CLIENT_VERSION;

  const w = new ProtoWriter(512);
  w.string(1, "windsurf")
    .string(2, clientVersion)
    .string(3, normalizedKey)
    .string(4, "en")
    .string(5, input.osName ?? defaultOsName())
    .string(7, clientVersion)
    .varint(9, input.requestId)
    .string(10, input.sessionId)
    .string(12, "windsurf")
    .bytes(16, encodeTimestampBody())
    .string(25, input.triggerId)
    .string(26, "Unset")
    .string(28, "windsurf");
  if (input.userJwt) {
    w.string(21, input.userJwt);
  }
  return w.finish();
}
