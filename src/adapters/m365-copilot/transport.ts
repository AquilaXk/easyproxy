/**
 * Microsoft 365 Copilot SignalR JSON Hub WebSocket transport and per-message text composer.
 */
import { m365CopilotClaims } from "../../oauth/m365-copilot";
import { getToneForModel, m365CopilotScenario, M365_COPILOT_BASE_URL } from "../../providers/m365-copilot-models";
import { resolveProviderEgress, providerSocketRoute } from "../../lib/provider-egress";
import { effectiveProxyFor, noProxyMatches } from "../../lib/proxy-env";
import type { EpxProviderConfig } from "../../types";
import type { TranslatorBudget } from "../../lib/translator-budget";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import type { M365ImageAnnotation } from "./images";

const SIGNALR_RECORD_SEP = "\x1e";
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_ANSWER_LENGTH = 8 * 1024 * 1024;
const MAX_MESSAGE_COUNT = 256;
const MAX_CURSOR_ID_LEN = 256;
const TURN_TIMEOUT_MS = 180_000;

export class M365CopilotTurnError extends Error {
  constructor(message: string, public status = 502) {
    super(message);
  }
}

/**
 * Reassembles SignalR bot replies keyed by upstream `messageId` and cursor target,
 * preserving distinct messages separated by blank lines while guarding message count.
 */
export class M365TextComposer {
  private readonly entries = new Map<string, string>();
  private activeCursor: string | null = null;

  cursor(id: string): void {
    this.activeCursor = id;
  }

  snapshot(id: string | undefined, text: string): void {
    if (!text) return;
    const key = id ?? this.activeCursor ?? "";
    if (!this.entries.has(key) && this.entries.size >= MAX_MESSAGE_COUNT) {
      throw new M365CopilotTurnError("Microsoft 365 Copilot returned too many messages", 413);
    }
    if (this.activeCursor === null) {
      this.activeCursor = key;
    }
    const existing = this.entries.get(key);
    if (existing === undefined || text.length > existing.length) {
      this.entries.set(key, text);
    }
  }

  delta(text: string): void {
    const key = this.activeCursor ?? "";
    if (!this.entries.has(key) && this.entries.size >= MAX_MESSAGE_COUNT) {
      throw new M365CopilotTurnError("Microsoft 365 Copilot returned too many messages", 413);
    }
    this.entries.set(key, (this.entries.get(key) ?? "") + text);
  }

  get text(): string {
    const parts: string[] = [];
    for (const value of this.entries.values()) {
      if (value) parts.push(value);
    }
    return parts.join("\n\n");
  }
}

export interface M365Conversation {
  sessionId: string;
  conversationId: string;
  turns: number;
}

export function createM365Conversation(): M365Conversation {
  return {
    sessionId: crypto.randomUUID(),
    conversationId: crypto.randomUUID(),
    turns: 0,
  };
}

export function m365WebSocketUrl(
  token: string,
  model: string,
  conversation: M365Conversation,
  requestId: string,
): string {
  const claims = m365CopilotClaims(token);
  const query = new URLSearchParams({
    chatsessionid: requestId,
    clientrequestid: requestId,
    "X-SessionId": conversation.sessionId,
    ConversationId: conversation.conversationId,
    access_token: token,
    source: '"officeweb"',
    product: "Office",
    agentHost: "Bizchat.FullScreen",
    agent: "web",
    disableMemory: "1",
    ...m365CopilotScenario(model),
  });
  return `wss://substrate.office.com/m365Copilot/Chathub/${claims.oid}@${claims.tid}?${query}`;
}

export function m365ChatFrame(
  text: string,
  model: string,
  conversation: M365Conversation,
  requestId: string,
  images?: M365ImageAnnotation[],
): object {
  return {
    type: 4,
    target: "chat",
    invocationId: "0",
    arguments: [
      {
        source: "officeweb",
        clientCorrelationId: requestId,
        sessionId: conversation.sessionId,
        optionsSets: [],
        streamingMode: "ConciseWithPadding",
        spokenTextMode: "None",
        options: {},
        extraExtensionParameters: {},
        allowedMessageTypes: [
          "Chat",
          "Suggestion",
          "InternalSearchQuery",
          "Disengaged",
          "InternalLoaderMessage",
          "Progress",
          "RenderCardRequest",
          "SemanticSerp",
          "GenerateContentQuery",
          "SearchQuery",
          "ConfirmationCard",
          "DeveloperLogs",
          "EndOfRequest",
          "ReferencesListComplete",
        ],
        sliceIds: [],
        threadLevelGptId: {},
        traceId: requestId,
        isStartOfSession: conversation.turns === 0,
        clientInfo: {
          clientPlatform: "mcmcopilot-web",
          clientAppName: "Office",
          clientEntrypoint: "mcmcopilot-officeweb",
          clientSessionId: conversation.sessionId,
          clientAppType: "Web",
          deviceOS: process.platform,
          deviceType: "Desktop",
        },
        message: {
          author: "user",
          inputMethod: "Keyboard",
          text,
          entityAnnotationTypes: ["People", "File", "Event", "Email", "TeamsMessage"],
          requestId,
          locationInfo: {
            timeZoneOffset: -new Date().getTimezoneOffset() / 60,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          },
          locale: "en-us",
          messageType: "Chat",
          experienceType: "Default",
          adaptiveCards: [],
          clientPreferences: {},
          ...(images?.length ? { messageAnnotations: images } : {}),
        },
        plugins: [{ Id: "BingWebSearch", Source: "BuiltIn" }],
        isSbsSupported: true,
        tone: getToneForModel(model),
        renderReferencesBehindEOS: true,
        disconnectBehavior: "continue",
      },
    ],
  };
}

export interface M365TurnOptions {
  images?: M365ImageAnnotation[];
  token: string;
  model: string;
  text: string;
  conversation: M365Conversation;
  signal?: AbortSignal;
  onText(text: string): void;
  onThinking?(text: string): void;
  beforeConnect?(): void;
  beforeSend?(): void;
  budget?: TranslatorBudget;
  createSocket?: (url: string, headers: Record<string, string>) => WebSocket;
  route?: Pick<EpxProviderConfig, "proxy" | "noProxy"> & {
    fetch?: unknown;
    providerFetch?: typeof globalThis.fetch;
  };
}

export interface M365SocketDialOptions {
  headers: Record<string, string>;
  proxy?: string;
}

/** Validate and bind request-scoped socket route authority prior to upload or dialing. */
export function m365RequestSocketRoute(
  route: NonNullable<M365TurnOptions["route"]>,
): NonNullable<M365TurnOptions["route"]> {
  if (route.providerFetch === undefined) return route;
  const authorized = providerSocketRoute(route.providerFetch, "m365-copilot", M365_COPILOT_BASE_URL);
  if (!authorized) {
    throw new M365CopilotTurnError(
      "Microsoft 365 Copilot ChatHub cannot use this request-scoped fetch executor with a native socket",
      400,
    );
  }
  return { ...route, ...authorized };
}

function buildProxyDialOptions(proxy: string, headers: Record<string, string>): M365SocketDialOptions {
  if (!/^https?:\/\//i.test(proxy)) {
    throw new M365CopilotTurnError(
      "Microsoft 365 Copilot ChatHub supports only HTTP(S) proxies; configure an HTTP(S) proxy or an explicit direct/bypass route",
      400,
    );
  }
  return { headers, proxy };
}

/** Apply explicit provider proxy/noProxy or inherited global proxy rules to the WebSocket dial. */
export function m365SocketDialOptions(
  route: M365TurnOptions["route"],
  url: string,
  headers: Record<string, string>,
): M365SocketDialOptions {
  if (!route) return { headers };
  const resolvedRoute = m365RequestSocketRoute(route);
  if (typeof resolvedRoute.fetch === "function") {
    throw new M365CopilotTurnError(
      "Microsoft 365 Copilot ChatHub cannot use a custom fetch executor; remove providers.m365-copilot.fetch",
      400,
    );
  }
  const egress = resolveProviderEgress({
    providerName: "m365-copilot",
    provider: resolvedRoute,
    url,
  });
  if (egress.kind === "proxy") return buildProxyDialOptions(egress.proxyUrl, headers);
  if (egress.kind === "direct") return { headers };

  const httpsUrl = new URL(url);
  httpsUrl.protocol = "https:";
  if (noProxyMatches(httpsUrl)) return { headers };
  const inherited = effectiveProxyFor(httpsUrl);
  return inherited ? buildProxyDialOptions(inherited, headers) : { headers };
}

function parseJsonPathCursorId(jsonPath: string): string | undefined {
  if (!jsonPath.startsWith("$['")) return undefined;
  const quote = jsonPath.indexOf("'", 3);
  if (quote <= 3 || jsonPath.charCodeAt(quote + 1) !== 0x5d) return undefined;
  return jsonPath.slice(3, quote);
}

function decodeSocketFrameData(data: unknown): string {
  if (typeof data === "string") {
    if (!data || Buffer.byteLength(data) > MAX_FRAME_BYTES) {
      throw new M365CopilotTurnError("Microsoft 365 Copilot returned an invalid frame");
    }
    return data;
  }
  if (data instanceof ArrayBuffer) {
    if (data.byteLength === 0 || data.byteLength > MAX_FRAME_BYTES) {
      throw new M365CopilotTurnError("Microsoft 365 Copilot returned an invalid frame");
    }
    const decoded = new TextDecoder().decode(data);
    if (!decoded || Buffer.byteLength(decoded) > MAX_FRAME_BYTES) {
      throw new M365CopilotTurnError("Microsoft 365 Copilot returned an invalid frame");
    }
    return decoded;
  }
  throw new M365CopilotTurnError("Microsoft 365 Copilot returned an invalid frame");
}

export function runM365CopilotTurn(options: M365TurnOptions): Promise<string> {
  if (options.signal?.aborted) {
    return Promise.reject(new M365CopilotTurnError("Microsoft 365 Copilot turn cancelled", 499));
  }

  const requestId = crypto.randomUUID();
  const url = m365WebSocketUrl(options.token, options.model, options.conversation, requestId);
  const headers = {
    Origin: "https://m365.cloud.microsoft",
    "User-Agent": "easyproxy",
    "X-RoutingParameter-SessionKey": options.conversation.conversationId,
  };
  const dialOptions = m365SocketDialOptions(options.route, url, headers);

  return new Promise((resolveTurn, rejectTurn) => {
    const NativeSocket = WebSocket as unknown as {
      new (url: string, options: M365SocketDialOptions): WebSocket;
    };
    options.beforeConnect?.();

    let socket: WebSocket;
    try {
      socket = options.createSocket ? options.createSocket(url, headers) : new NativeSocket(url, dialOptions);
    } catch {
      rejectTurn(new M365CopilotTurnError("Microsoft 365 Copilot connection failed"));
      return;
    }

    socket.binaryType = "arraybuffer";
    const composer = new M365TextComposer();
    const thinkingSeen = new Map<string, string>();
    let pending = "";
    let emitted = "";
    let thinkingTotal = 0;
    let retainedBytes = 0;
    let settled = false;
    let handshaked = false;
    let completed = false;
    let disengaged = false;

    const timer = setTimeout(() => {
      finish(new M365CopilotTurnError("Microsoft 365 Copilot turn timed out", 504));
    }, TURN_TIMEOUT_MS);

    const onAbort = () => {
      try {
        if (handshaked && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ arguments: [{}], invocationId: "1", target: "stop", type: 1 }) + SIGNALR_RECORD_SEP);
        }
      } catch {
        finish(new M365CopilotTurnError("Microsoft 365 Copilot turn cancelled before Stop could be delivered", 499));
        return;
      }
      finish(new M365CopilotTurnError("Microsoft 365 Copilot turn cancelled", 499));
    };

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (retainedBytes > 0) {
        options.budget?.releaseRetained(retainedBytes, { kind: "retained_collectors" });
        retainedBytes = 0;
      }
      try {
        socket.close();
      } catch {
        err ??= new M365CopilotTurnError("Microsoft 365 Copilot connection cleanup failed");
      }
      if (err) rejectTurn(err);
      else resolveTurn(composer.text);
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
      return;
    }

    const flushComposedText = () => {
      const current = composer.text;
      if (current.length > MAX_ANSWER_LENGTH) {
        throw new M365CopilotTurnError("Microsoft 365 Copilot answer exceeded the buffer limit", 413);
      }
      const nextRetained = 2 * Buffer.byteLength(current);
      if (nextRetained > retainedBytes) {
        options.budget?.chargeRetained(nextRetained - retainedBytes, { kind: "retained_collectors" });
      } else if (nextRetained < retainedBytes) {
        options.budget?.releaseRetained(retainedBytes - nextRetained, { kind: "retained_collectors" });
      }
      retainedBytes = nextRetained;

      if (!current.startsWith(emitted)) {
        throw new M365CopilotTurnError("Microsoft 365 Copilot response changed previously emitted text");
      }
      const delta = current.slice(emitted.length);
      emitted = current;
      if (delta) options.onText(delta);
    };

    const emitThinking = (chunk: string) => {
      thinkingTotal += chunk.length;
      if (thinkingTotal > MAX_ANSWER_LENGTH) {
        throw new M365CopilotTurnError("Microsoft 365 Copilot reasoning exceeded the buffer limit", 413);
      }
      options.onThinking?.(chunk);
    };

    const handleBotMessages = (rows: unknown[]) => {
      for (const rawRow of rows) {
        if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) continue;
        const row = rawRow as Record<string, unknown>;
        if (row.author !== "bot") continue;
        if (row.messageType === "Disengaged") disengaged = true;
        if (typeof row.text !== "string") continue;

        const messageId =
          typeof row.messageId === "string" && row.messageId.length <= MAX_CURSOR_ID_LEN
            ? row.messageId
            : undefined;

        if (row.messageType === "ChainOfThoughtSummary") {
          if (messageId === undefined) {
            emitThinking(row.text);
          } else {
            const previous = thinkingSeen.get(messageId);
            if (previous === undefined && thinkingSeen.size >= MAX_MESSAGE_COUNT) {
              throw new M365CopilotTurnError("Microsoft 365 Copilot returned too many messages", 413);
            }
            if (previous === undefined || row.text.length > previous.length) {
              const delta = previous !== undefined && row.text.startsWith(previous)
                ? row.text.slice(previous.length)
                : row.text;
              emitThinking(delta);
              thinkingSeen.set(messageId, row.text);
            }
          }
        } else if (!row.messageType || row.messageType === "Chat") {
          composer.snapshot(messageId, row.text);
          flushComposedText();
        }
      }
    };

    socket.onopen = () => {
      if (!settled) {
        socket.send(JSON.stringify({ protocol: "json", version: 1 }) + SIGNALR_RECORD_SEP);
      }
    };

    socket.onmessage = (event) => {
      if (settled) return;
      try {
        const chunk = decodeSocketFrameData(event.data);
        pending += chunk;
        if (Buffer.byteLength(pending) > MAX_FRAME_BYTES) {
          throw new M365CopilotTurnError("Microsoft 365 Copilot frame buffer exceeded its limit", 413);
        }

        let cursor = 0;
        let sepIdx: number;
        try {
          while ((sepIdx = pending.indexOf(SIGNALR_RECORD_SEP, cursor)) >= 0) {
            const piece = pending.slice(cursor, sepIdx);
            cursor = sepIdx + 1;
            if (!piece.trim()) continue;

          const frame = JSON.parse(piece) as Record<string, unknown>;
          if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
            throw new M365CopilotTurnError("Microsoft 365 Copilot returned an invalid frame");
          }
          if (frame.type === 6) {
            socket.send(JSON.stringify({ type: 6 }) + SIGNALR_RECORD_SEP);
            continue;
          }
          if (!handshaked) {
            if (frame.error || frame.type !== undefined) {
              throw new M365CopilotTurnError("Microsoft 365 Copilot handshake failed");
            }
            handshaked = true;
            try {
              options.beforeSend?.();
            } catch (error) {
              finish(error as Error);
              return;
            }
            socket.send(
              JSON.stringify(m365ChatFrame(options.text, options.model, options.conversation, requestId, options.images)) +
                SIGNALR_RECORD_SEP,
            );
            options.conversation.turns++;
            continue;
          }

          if (frame.type === 1 && frame.target === "update" && Array.isArray(frame.arguments)) {
            for (const rawArg of frame.arguments) {
              if (!rawArg || typeof rawArg !== "object" || Array.isArray(rawArg)) continue;
              const arg = rawArg as Record<string, unknown>;
              const cursorObj = arg.cursor && typeof arg.cursor === "object" ? (arg.cursor as Record<string, unknown>) : null;
              const cursorId = typeof cursorObj?.j === "string" ? parseJsonPathCursorId(cursorObj.j) : undefined;
              if (cursorId !== undefined) {
                if (cursorId.length > MAX_CURSOR_ID_LEN) {
                  throw new M365CopilotTurnError("Microsoft 365 Copilot returned an invalid cursor");
                }
                composer.cursor(cursorId);
              }
              if (typeof arg.writeAtCursor === "string") {
                composer.delta(arg.writeAtCursor);
                flushComposedText();
              }
              if (Array.isArray(arg.messages)) {
                handleBotMessages(arg.messages);
              }
            }
          } else if (frame.type === 2) {
            const item = frame.item && typeof frame.item === "object" ? (frame.item as Record<string, unknown>) : null;
            if (item && Array.isArray(item.messages)) {
              handleBotMessages(item.messages);
            }
            const resultObj = item?.result && typeof item.result === "object" ? (item.result as Record<string, unknown>) : null;
            const statusVal = resultObj?.value;
            if (statusVal === "Throttled" || statusVal === "OutOfCredits") {
              throw new M365CopilotTurnError("Microsoft 365 Copilot account quota or rate limit reached", 429);
            }
            if (disengaged) {
              throw new M365CopilotTurnError("Microsoft 365 Copilot declined this request", 403);
            }
            if (typeof statusVal === "string" && statusVal && statusVal !== "Success") {
              throw new M365CopilotTurnError("Microsoft 365 Copilot did not serve this model for the account");
            }
            if (!composer.text) {
              throw new M365CopilotTurnError("Microsoft 365 Copilot returned no text");
            }
            completed = true;
            finish();
          } else if ((frame.type === 3 || frame.type === 7) && !completed) {
            throw new M365CopilotTurnError("Microsoft 365 Copilot closed before completing the turn");
          }
          }
        } finally {
          if (cursor > 0) {
            pending = pending.slice(cursor);
          }
        }
      } catch (error) {
        finish(
          error instanceof M365CopilotTurnError || isTranslatorBudgetExceededError(error)
            ? error
            : new M365CopilotTurnError("Microsoft 365 Copilot returned an invalid response"),
        );
      }
    };

    socket.onerror = () => finish(new M365CopilotTurnError("Microsoft 365 Copilot connection failed"));
    socket.onclose = () => {
      if (!settled) {
        finish(new M365CopilotTurnError("Microsoft 365 Copilot connection closed before completion"));
      }
    };
  });
}
