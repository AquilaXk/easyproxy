/**
 * OpenAI-compatible `/v1/audio/speech` text-to-speech specification built atop the
 * shared auxiliary upstream failover pipeline.
 */
import type { EpxConfig, EpxProviderConfig, EpxUsage } from "../types";
import {
  handleAuxiliaryEndpointRequest,
  resolveAuxiliaryEndpointUrl,
  type AuxiliaryEndpointSpec,
  type AuxiliaryHandlerOptions,
} from "./auxiliary-upstream";
import type { RequestLogContext } from "./request-log";

const MAX_INPUT_CHARS = 16_384;
const MAX_INSTRUCTIONS_CHARS = 4_096;
const MAX_AUDIO_RESPONSE_BYTES = 32 * 1024 * 1024;
const SPEECH_TIMEOUT_MS = 120_000;
const MIN_SPEECH_SPEED = 0.25;
const MAX_SPEECH_SPEED = 4.0;

const AUDIO_CONTENT_TYPES: Readonly<Record<string, string>> = {
  mp3: "audio/mpeg",
  opus: "audio/opus",
  aac: "audio/aac",
  flac: "audio/flac",
  wav: "audio/wav",
  pcm: "audio/pcm",
};

const STRIP_PATH_SUFFIXES = [
  "/audio/transcriptions",
  "/embeddings",
  "/responses",
  "/chat/completions",
] as const;

interface ParsedSpeechRequest {
  model: string;
  input: string;
  voice: string;
  responseFormat: string;
  speed?: number;
  instructions?: string;
  estimatedTokens: number;
}

interface SpeechHygieneSlice {
  [key: string]: unknown;
  input: string;
  instructions?: string;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseSpeechRequest(raw: unknown): { ok: true; value: ParsedSpeechRequest } | { ok: false; error: string } {
  const obj = asObject(raw);
  if (!obj) return { ok: false, error: "request body must be a JSON object" };

  if (typeof obj.model !== "string" || !obj.model.trim() || obj.model.length > 256) {
    return { ok: false, error: "model must be a non-empty string (<= 256 chars)" };
  }
  const model = obj.model.trim();

  if (typeof obj.input !== "string" || obj.input.trim().length === 0) {
    return { ok: false, error: "input must be a non-empty string" };
  }
  if (obj.input.length > MAX_INPUT_CHARS) {
    return { ok: false, error: `input exceeds ${MAX_INPUT_CHARS} characters` };
  }

  if (typeof obj.voice !== "string" || !obj.voice.trim() || obj.voice.length > 64) {
    return { ok: false, error: "voice must be a non-empty string (<= 64 chars)" };
  }
  const voice = obj.voice.trim();

  let responseFormat = "mp3";
  if (obj.response_format !== undefined) {
    if (typeof obj.response_format !== "string" || !Object.hasOwn(AUDIO_CONTENT_TYPES, obj.response_format)) {
      return {
        ok: false,
        error: `response_format must be one of: ${Object.keys(AUDIO_CONTENT_TYPES).join(", ")}`,
      };
    }
    responseFormat = obj.response_format;
  }

  let speed: number | undefined;
  if (obj.speed !== undefined) {
    if (
      typeof obj.speed !== "number"
      || !Number.isFinite(obj.speed)
      || obj.speed < MIN_SPEECH_SPEED
      || obj.speed > MAX_SPEECH_SPEED
    ) {
      return { ok: false, error: "speed must be a finite number between 0.25 and 4.0" };
    }
    speed = obj.speed;
  }

  let instructions: string | undefined;
  if (obj.instructions !== undefined) {
    if (typeof obj.instructions !== "string" || obj.instructions.length > MAX_INSTRUCTIONS_CHARS) {
      return { ok: false, error: `instructions must be a string (<= ${MAX_INSTRUCTIONS_CHARS} chars)` };
    }
    instructions = obj.instructions;
  }

  const totalChars = obj.input.length + (instructions?.length ?? 0);
  return {
    ok: true,
    value: {
      model,
      input: obj.input,
      voice,
      responseFormat,
      ...(speed !== undefined ? { speed } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      estimatedTokens: Math.max(1, Math.ceil(totalChars / 4)),
    },
  };
}

export function resolveAudioSpeechUrl(provider: Pick<EpxProviderConfig, "baseUrl">): string {
  return resolveAuxiliaryEndpointUrl(provider, "audio/speech", STRIP_PATH_SUFFIXES);
}

function resolveValidatedAudioMediaType(upstreamHeader: string | null, format: string): string | null {
  const defaultType = AUDIO_CONTENT_TYPES[format] ?? "audio/mpeg";
  if (!upstreamHeader) return defaultType;
  const mediaType = upstreamHeader.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mediaType.length === 0 || mediaType === "application/octet-stream") return defaultType;
  if (mediaType.startsWith("audio/") || mediaType === "application/ogg") return mediaType;
  return null;
}

const SPEECH_SPEC: AuxiliaryEndpointSpec<ParsedSpeechRequest, SpeechHygieneSlice> = {
  endpointPath: "/v1/audio/speech",
  endpointLabel: "audio speech",
  invalidRequestCode: "invalid_speech_request",
  unsupportedProviderCode: "speech_unsupported_provider",
  maxResponseBytes: MAX_AUDIO_RESPONSE_BYTES,
  defaultTimeoutMs: SPEECH_TIMEOUT_MS,
  parseRequest: parseSpeechRequest,
  pickHygieneBody: parsed => ({
    input: parsed.input,
    ...(parsed.instructions !== undefined ? { instructions: parsed.instructions } : {}),
  }),
  applyCleanBody: (parsed, clean) => {
    parsed.input = clean.input;
    if (clean.instructions !== undefined) parsed.instructions = clean.instructions;
  },
  resolveUrl: resolveAudioSpeechUrl,
  buildUpstreamPayload: (parsed, candidate) => ({
    model: candidate.modelId,
    input: parsed.input,
    voice: parsed.voice,
    response_format: parsed.responseFormat,
    ...(parsed.speed !== undefined ? { speed: parsed.speed } : {}),
    ...(parsed.instructions !== undefined ? { instructions: parsed.instructions } : {}),
  }),
  buildSuccessResponse: (parsed, outcome, logCtx) => {
    const mediaType = resolveValidatedAudioMediaType(
      outcome.upstreamRes.headers.get("content-type"),
      parsed.responseFormat,
    );
    if (!mediaType || outcome.bytes.byteLength === 0) {
      return { ok: false, code: "invalid_upstream_audio", message: "upstream returned invalid or empty audio payload" };
    }

    const usage: EpxUsage = {
      inputTokens: parsed.estimatedTokens,
      outputTokens: 0,
      totalTokens: parsed.estimatedTokens,
      estimated: true,
    };
    logCtx.usage = usage;

    const audioSlice = outcome.bytes.buffer.slice(
      outcome.bytes.byteOffset,
      outcome.bytes.byteOffset + outcome.bytes.byteLength,
    ) as ArrayBuffer;

    return {
      ok: true,
      response: new Response(audioSlice, {
        status: 200,
        headers: {
          "Content-Type": mediaType,
          "Cache-Control": "no-store",
        },
      }),
    };
  },
};

export async function handleAudioSpeech(
  req: Request,
  config: EpxConfig,
  logCtx: RequestLogContext,
  options: AuxiliaryHandlerOptions,
): Promise<Response> {
  return handleAuxiliaryEndpointRequest(req, config, logCtx, options, SPEECH_SPEC);
}
