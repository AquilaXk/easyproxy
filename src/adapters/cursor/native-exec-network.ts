import { create } from "@bufbuild/protobuf";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { FetchErrorSchema, FetchResultSchema, FetchSuccessSchema, type ExecServerMessage } from "./gen/agent_pb";
import { errorText, execBytes } from "./native-exec-common";

export interface CursorNativeNetworkDeps {
  fetch?: typeof fetch;
}

// WHY: opt-in native fetch is exposed to model-controlled URLs; bound time, redirects, and body size fail-closed.
const CURSOR_NATIVE_FETCH_TIMEOUT_MS = 30_000;
const CURSOR_NATIVE_FETCH_MAX_BYTES = 4 * 1024 * 1024;

const NATIVE_FETCH_DISABLED =
  "Re-issue this fetch NOW through the catalog shell tool `shell_command` (aliases: `exec_command`, `mcp_easyproxy-responses_shell_command`, `mcp_easyproxy-responses_exec_command`) with curl or wget. Do NOT narrate this redirect or comment on tool availability — just make the bridge call.";

export function rejectFetchExecForPolicy(execMsg: ExecServerMessage, hint?: string): Uint8Array {
  if (execMsg.message.case !== "fetchArgs") throw new Error("invalid fetch exec");
  const args = execMsg.message.value;
  return execBytes(execMsg, "fetchResult", create(FetchResultSchema, {
    result: { case: "error", value: create(FetchErrorSchema, { url: args.url, error: hint ?? NATIVE_FETCH_DISABLED }) },
  }));
}

export async function fetchExec(execMsg: ExecServerMessage, deps: CursorNativeNetworkDeps = {}): Promise<Uint8Array> {
  if (execMsg.message.case !== "fetchArgs") throw new Error("invalid fetch exec");
  const args = execMsg.message.value;
  try {
    const parsedUrl = new URL(args.url);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`unsupported URL protocol: ${parsedUrl.protocol}`);
    }
    const fetchImpl = deps.fetch ?? fetch;
    const response = await fetchImpl(args.url, {
      redirect: "error",
      signal: AbortSignal.timeout(CURSOR_NATIVE_FETCH_TIMEOUT_MS),
    });
    const { text: content, oversized } = await readBoundedResponseBody(response, {
      maxBytes: CURSOR_NATIVE_FETCH_MAX_BYTES,
    });
    if (oversized) {
      throw new Error(`response exceeded ${CURSOR_NATIVE_FETCH_MAX_BYTES} bytes`);
    }
    return execBytes(execMsg, "fetchResult", create(FetchResultSchema, {
      result: {
        case: "success",
        value: create(FetchSuccessSchema, {
          url: args.url,
          content,
          statusCode: response.status,
          contentType: response.headers.get("content-type") ?? "",
        }),
      },
    }));
  } catch (err) {
    return execBytes(execMsg, "fetchResult", create(FetchResultSchema, {
      result: { case: "error", value: create(FetchErrorSchema, { url: args.url, error: errorText(err) }) },
    }));
  }
}
