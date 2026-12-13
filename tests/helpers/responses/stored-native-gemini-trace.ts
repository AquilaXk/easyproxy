import { PROTOCOL_CONTRACT_VERSION } from "../../../src/protocols/contract";
import { PROTOCOL_TRACE_SCHEMA_VERSION, type ProtocolTraceV1 } from "../../../src/protocols/dto";

/**
 * A same-wire Gemini trace as older builds persisted it. Nothing writes this shape any more, but
 * history rows that carry it still have to decode and price.
 */
export const storedNativeGeminiTrace: ProtocolTraceV1 = {
  v: PROTOCOL_TRACE_SCHEMA_VERSION,
  inbound: "gemini",
  upstream: "gemini",
  mode: "native",
  requestPath: ["gemini", "gemini"],
  responsePath: ["gemini", "gemini"],
  reasonCodes: ["same-wire-native"],
  contractVersion: PROTOCOL_CONTRACT_VERSION,
};
