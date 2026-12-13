import { describe, expect, test } from "bun:test";
import { createGoogleAdapter as createGoogleAdapterProduction } from "../../../src/adapters/google";
import type { EpxMessage, EpxParsedRequest, EpxProviderConfig } from "../../../src/types";
import { withTestTranslatorBudget } from "../../helpers/responses/translator-budget";

const createGoogleAdapter = (...args: Parameters<typeof createGoogleAdapterProduction>) =>
  withTestTranslatorBudget(createGoogleAdapterProduction(...args));

const provider = {
  adapter: "google",
  baseUrl: "https://generativelanguage.googleapis.com",
  apiKey: "key-123",
} as EpxProviderConfig;

function parsed(messages: EpxMessage[], modelId = "gemini-3.8-flash"): EpxParsedRequest {
  return {
    modelId,
    stream: false,
    options: {},
    context: { messages, systemPrompt: [], tools: [] },
  } as unknown as EpxParsedRequest;
}

async function envelopeContents(p: EpxParsedRequest): Promise<{ role: string; parts: unknown[] }[]> {
  const { body } = await createGoogleAdapter(provider).buildRequest(p);
  return JSON.parse(body).contents;
}

describe("google model-tail guard", () => {
  test("appends a user continue nudge when context ends with model turn", async () => {
    const contents = await envelopeContents(parsed([
      { role: "user", content: "start", timestamp: 0 },
      { role: "assistant", content: [{ type: "text", text: "partial answer" }], model: "claude", timestamp: 0 },
    ]));

    expect(contents.at(-1)).toEqual({ role: "user", parts: [{ text: "(continue)" }] });
  });

  test("leaves context ending with user unchanged", async () => {
    const contents = await envelopeContents(parsed([
      { role: "assistant", content: [{ type: "text", text: "answer" }], model: "claude", timestamp: 0 },
      { role: "user", content: "follow up", timestamp: 0 },
    ]));

    expect(contents.at(-1)!.role).toBe("user");
    expect(JSON.stringify(contents.at(-1))).not.toContain("(continue)");
  });

  test("appends nudge when context is empty", async () => {
    const contents = await envelopeContents(parsed([]));

    expect(contents.at(-1)).toEqual({ role: "user", parts: [{ text: "(continue)" }] });
  });

  test("does not append nudge after tool result (tool result maps to user role)", async () => {
    const contents = await envelopeContents(parsed([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "README.md" } }],
        model: "claude",
        timestamp: 0,
      },
      {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "read_file",
        content: "contents",
        isError: false,
        timestamp: 0,
      },
    ] as EpxMessage[]));

    // toolResult maps to role:"user" in Gemini format, so no nudge needed
    expect(contents.at(-1)!.role).toBe("user");
    expect(JSON.stringify(contents.at(-1))).not.toContain("(continue)");
  });
});
