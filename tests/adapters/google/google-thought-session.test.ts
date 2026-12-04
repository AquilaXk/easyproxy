import { describe, expect, test } from "bun:test";
import { googleSessionId, isLikelyRealThoughtSignature } from "../../../src/adapters/google-thought-session";
import type { EpxParsedRequest } from "../../../src/types";

function parsed(text = "hello world", stream = false, modelId = "gemini-3-pro"): EpxParsedRequest {
  return {
    modelId,
    stream,
    context: { messages: [{ role: "user", content: text }], systemPrompt: [], tools: [] },
    options: {},
  } as unknown as EpxParsedRequest;
}

describe("google replay session id", () => {
  test("sessionId is deterministic for the same first user text", () => {
    expect(googleSessionId(parsed("same"))).toBe(googleSessionId(parsed("same")));
    expect(googleSessionId(parsed("a"))).not.toBe(googleSessionId(parsed("b")));
  });

  // #1297. The id must be identical on consecutive turns or the replay cache stops
  // finding thought signatures. First-user text only holds while that message
  // survives verbatim, and Codex compacts long histories.
  function threaded(text: string, threadId?: string): EpxParsedRequest {
    const base = parsed(text) as EpxParsedRequest & { _clientThreadId?: string };
    if (threadId) base._clientThreadId = threadId;
    return base;
  }

  test("#1297: one thread keeps one session id after history compaction changes the first message", () => {
    // Turn N and turn N+1 of the same conversation, where the client has dropped
    // or summarised the earliest user message between them.
    expect(googleSessionId(threaded("original first message", "thread-a")))
      .toBe(googleSessionId(threaded("summary of earlier turns", "thread-a")));
  });

  test("#1297: distinct threads do not collide even with identical text", () => {
    expect(googleSessionId(threaded("hi", "thread-a")))
      .not.toBe(googleSessionId(threaded("hi", "thread-b")));
  });

  // #5033 / #5058. `_clientThreadId` carries `x-codex-parent-thread-id`, which every parallel
  // child of one parent presents identically, so anchoring on it alone collapsed concurrent
  // children onto a single upstream Cloud Code Assist session. #5054 then anchored on the child
  // alone, which only moved the collision: a thread id is unique WITHIN its parent, so two
  // parents can each have one of the same id. `codexConversationIdentity` keys on both for this
  // reason, and so does this anchor now.
  function child(text: string, ownThreadId?: string, parentThreadId?: string): EpxParsedRequest {
    const base = parsed(text) as EpxParsedRequest & { _clientThreadId?: string; _codexOwnThreadId?: string };
    if (parentThreadId) base._clientThreadId = parentThreadId;
    if (ownThreadId) base._codexOwnThreadId = ownThreadId;
    return base;
  }

  test("#5033: parallel children of one parent get distinct session ids", () => {
    expect(googleSessionId(child("hi", "child-1", "parent-a")))
      .not.toBe(googleSessionId(child("hi", "child-2", "parent-a")));
  });

  test("#5058: the same child id under two different parents does not collide", () => {
    // The half #5054 missed. A child id is only unique within its parent, so keying on it alone
    // relocated the shared session rather than removing it.
    expect(googleSessionId(child("hi", "child-1", "parent-a")))
      .not.toBe(googleSessionId(child("hi", "child-1", "parent-b")));
  });

  test("#5058: the pair encoding cannot be confused with a different pair", () => {
    // Injectivity, not merely difference: a separator a Codex id could contain would let
    // (parent "a", child "b:c") and (parent "a:b", child "c") hash to one session.
    expect(googleSessionId(child("hi", "b:c", "a")))
      .not.toBe(googleSessionId(child("hi", "c", "a:b")));
  });

  test("#5033: a child keeps one session id across its own turns", () => {
    // The property the anchor exists for is unchanged: stable turn to turn even when the first
    // user message is compacted away.
    expect(googleSessionId(child("original first message", "child-1", "parent-a")))
      .toBe(googleSessionId(child("summary of earlier turns", "child-1", "parent-a")));
  });

  test("#5058: a parentless root keeps the anchor it had before #5054", () => {
    // `src/server/context-history.ts` is explicit that a root uses (session-id=root,
    // thread-id=root) and does not fabricate a parent key, so a root carries an own thread and no
    // parent. #5054 gave it an own-thread anchor on that basis and was wrong to.
    //
    // Durable Antigravity replay state is keyed by model plus session id, so moving a root's
    // anchor on upgrade strands every signature stored under the old session. Asserted against
    // the no-header form rather than a literal: what matters is that the value did not move.
    expect(googleSessionId(child("hi", "root-thread", undefined)))
      .toBe(googleSessionId(threaded("hi", undefined)));
  });

  test("#5033: a client that sends no own-thread header is unchanged", () => {
    // Some clients send only the parent header; they keep the previous anchor rather than
    // falling through to the unstable first-user-text one.
    expect(googleSessionId(child("hi", undefined, "parent-a")))
      .toBe(googleSessionId(threaded("hi", "parent-a")));
    expect(googleSessionId(child("hi", undefined, "parent-a")))
      .not.toBe(googleSessionId(threaded("hi", undefined)));
  });

  test("#5058: a parent/child pair is stable across restart and compaction", () => {
    // Both ids are Codex's own values rather than a process-random HMAC, so the pair survives a
    // proxy restart; the compaction half is the #1297 property, re-asserted for the pair form.
    expect(googleSessionId(child("original first message", "child-1", "parent-a")))
      .toBe(googleSessionId(child("a summary of earlier turns", "child-1", "parent-a")));
  });



  test("#1297: promptCacheKey does not influence the id", () => {
    // Deliberately not the anchor: it is arbitrary Responses input and is shared
    // across conversations for some clients, so it identifies a cache cohort.
    const withKey = threaded("same text", "thread-a") as EpxParsedRequest;
    (withKey.options as Record<string, unknown>).promptCacheKey = "cohort-1";
    const otherKey = threaded("same text", "thread-a") as EpxParsedRequest;
    (otherKey.options as Record<string, unknown>).promptCacheKey = "cohort-2";
    expect(googleSessionId(withKey)).toBe(googleSessionId(otherKey));
  });

  test("#1297: the prefix separates a thread id from the bare same text", () => {
    // Scope of the guarantee, stated exactly: prefixing stops the RAW-EQUAL case.
    expect(googleSessionId(threaded("thread-a", undefined)))
      .not.toBe(googleSessionId(threaded("anything", "thread-a")));
    // It is not full domain separation — a first message that is literally the
    // prefixed form still shares the preimage. Asserted rather than hidden,
    // because tagging the text anchor too would change every existing
    // Google-visible id for live conversations. Harmless here: signatures are
    // keyed on functionCall identity, so a shared id misattributes nothing.
    expect(googleSessionId(threaded("codex-thread:thread-a", undefined)))
      .toBe(googleSessionId(threaded("anything", "thread-a")));
  });

  test("#1297: clients without the thread header keep the text anchor", () => {
    // A scoped repair, not a universal one — this behaviour is unchanged.
    expect(googleSessionId(threaded("same", undefined)))
      .toBe(googleSessionId(threaded("same", undefined)));
    expect(googleSessionId(threaded("a", undefined)))
      .not.toBe(googleSessionId(threaded("b", undefined)));
  });

  test("#1297: the wire id shape is unchanged", () => {
    // It is sent to Google as `request.sessionId`, so the format must not move:
    // "-" followed by a masked uint63.
    for (const id of [
      googleSessionId(threaded("text only", undefined)),
      googleSessionId(threaded("text", "thread-a")),
    ]) {
      expect(id).toMatch(/^-\d+$/);
      expect(BigInt(id.slice(1))).toBeLessThanOrEqual(0x7fffffffffffffffn);
    }
  });
});

describe("isLikelyRealThoughtSignature", () => {
  test("rejects synthetic Responses/tool-call ids (underscore and hyphen variants)", () => {
    for (const id of [
      "fc_d8df7548e31a4130b7624f3d27571cdd",
      "ctc_038f26d3f20962bc016a54f0fcfa208190a8ec0f289c2ba211",
      "tsc_0123456789abcdef01234567",
      "call_1f57fdea0000",
      "function-call-1234567890",
      "tool-call-abcdef123456",
      "toolu_01AbCdEfGhIjKlMnOpQrStUv",
      "msg_0123456789abcdef",
      "rs_0123456789abcdef",
    ]) {
      expect(isLikelyRealThoughtSignature(id)).toBe(false);
    }
  });
  test("rejects too-short or non-base64 values", () => {
    expect(isLikelyRealThoughtSignature("short")).toBe(false);
    expect(isLikelyRealThoughtSignature("has spaces in it here")).toBe(false);
    expect(isLikelyRealThoughtSignature(undefined)).toBe(false);
    expect(isLikelyRealThoughtSignature("skip_thought_signature_validator")).toBe(false);
    expect(isLikelyRealThoughtSignature("context_engineering_is_the_way_to_go")).toBe(false);
  });
  test("isolates session ids per _reasoningReplayScope credential identity", () => {
    const p = parsed("hello world");
    const base = googleSessionId(p);
    const scopedA = {
      ...p,
      _reasoningReplayScope: {
        clientThreadId: "t1",
        current: {
          providerName: "google-vertex",
          providerDestinationIdentity: "dest",
          adapterName: "google",
          modelId: "gemini-3-pro",
          credentialIdentity: "cred-a",
          credentialDurableIdentity: "durable-cred-a",
        },
      },
    } as unknown as EpxParsedRequest;
    const scopedB = {
      ...p,
      _reasoningReplayScope: {
        clientThreadId: "t1",
        current: {
          providerName: "google-vertex",
          providerDestinationIdentity: "dest",
          adapterName: "google",
          modelId: "gemini-3-pro",
          credentialIdentity: "cred-b",
          credentialDurableIdentity: "durable-cred-b",
        },
      },
    } as unknown as EpxParsedRequest;
    expect(googleSessionId(scopedA)).not.toBe(googleSessionId(scopedB));
    expect(googleSessionId(scopedA)).not.toBe(base);
  });
  test("accepts an opaque base64/base64url signature blob", () => {
    expect(isLikelyRealThoughtSignature("CisBVKhc7+abcDEF0123456789/xyz==")).toBe(true);
    expect(isLikelyRealThoughtSignature("abcd1234abcd1234abcd1234")).toBe(true);
    // `sig-…` shapes are used by replay fixtures / some upstream blobs — must NOT be deny-listed.
    expect(isLikelyRealThoughtSignature("sig-abcdef0123456789")).toBe(true);
  });
});
