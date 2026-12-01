/**
 * Neutral sizing rubric for Codex agent roles: selects a capability tier, reasoning effort rung,
 * and task domain without naming any concrete model or vendor.
 *
 * The dashboard auto-assign and delegated-work suggest flows send this rubric as the system prompt
 * and validate the JSON response here. Deterministic model and effort selection lives separately in
 * "role-auto-assign.ts".
 */

import { ROLE_INSTRUCTIONS_EXCERPT_CHARS } from "./role-sizing-limits";

export { ROLE_INSTRUCTIONS_EXCERPT_CHARS };

/** Capability tiers, cheapest first. */
export const SIZING_TIERS = ["fast", "standard", "frontier"] as const;
export type SizingTier = typeof SIZING_TIERS[number];

/** Reasoning effort intents, least deliberation first. Positions on a ladder, never level names. */
export const SIZING_EFFORTS = ["glance", "measured", "thorough", "exhaustive"] as const;
export type SizingEffort = typeof SIZING_EFFORTS[number];

/** Task domains, the kind of capability a tier is measured in. A label, never a model or a vendor. */
export const SIZING_DOMAINS = ["coding", "agentic", "reasoning", "writing", "knowledge", "general"] as const;
export type SizingDomain = typeof SIZING_DOMAINS[number];

const MAX_FIELD_CHARS = 400;

export const ROLE_SIZING_SYSTEM_PROMPT = [
  "You classify standing Codex agent roles onto a vendor-neutral cost and deliberation scale.",
  "Each input role defines a reusable instruction profile that handles repeated delegated tasks.",
  "",
  "Output format (strict):",
  "- Emit exactly one JSON object with no prose before or after and no markdown fences.",
  '- Map every input role name verbatim under "roles" with all six required fields:',
  '  {"roles":{"<role name>":{"tier":"fast|standard|frontier","effort":"glance|measured|thorough|exhaustive","domain":"coding|agentic|reasoning|writing|knowledge|general","rationale":"<concise one-sentence basis for both tier and effort>","move_up_if":"<concrete trigger to increase tier or effort>","move_down_if":"<concrete trigger to lower tier or effort>"}}}',
  "- Do not name concrete model products, providers, release versions, or vendor-specific effort labels anywhere in your output.",
  "",
  "Scale definitions:",
  "1. tier (base capability floor, lowest sufficient):",
  "   - fast: deterministic, tightly scoped edits, extraction, or checks that are trivial to verify and undo.",
  "   - standard: everyday repository engineering, structured synthesis, testing, and conventional technical writing.",
  "   - frontier: system design, ambiguous specifications, cross-boundary refactors, security/privacy/data-integrity impact, release gating, or high-leverage judgment calls.",
  "2. effort (deliberation depth, mapped downstream onto the selected model's own effort ladder):",
  "   - glance: minimal pass at the model's lowest effort setting.",
  "   - measured: routine reasoning at the model's standard or middle setting.",
  "   - thorough: multi-angle verification above the default setting without hitting maximum cost.",
  "   - exhaustive: maximum-budget deep analysis reserved for rare, critical roles.",
  "3. domain (primary benchmark axis used downstream to rank eligible models):",
  "   - coding: writing, editing, debugging, or reviewing source code.",
  "   - agentic: long-horizon tool orchestration across many iterative steps.",
  "   - reasoning: formal deduction, math, planning, or quantitative analysis.",
  "   - writing: documentation, messaging, or reader-facing prose.",
  "   - knowledge: factual lookup, comparative research, and cross-source synthesis.",
  "   - general: default when work spans categories evenly or no axis dominates.",
  "",
  "Classification policy:",
  "- Start from the smallest tier that reliably avoids failure, paired with its baseline effort (fast->glance, standard->measured, frontier->thorough).",
  "- Treat tier and effort as separate choices: adjust effort up when a lower-tier role must check subtle edge cases, or adjust effort down when a frontier role only performs brief triage. Use exhaustive sparingly.",
  "- Upgrade tier rather than piling on effort when the bottleneck is judgment quality rather than thinking time.",
  "- Base the decision on failure impact, reversibility, ambiguity, and boundary scope rather than task volume alone.",
].join("\n");

/**
 * The rubric for sizing one described piece of delegated work instead of a standing role. The role
 * rubric is kept whole so both surfaces share one scale; the addendum only changes what is sized.
 */
export const DELEGATED_WORK_SIZING_SYSTEM_PROMPT = [
  ROLE_SIZING_SYSTEM_PROMPT,
  "",
  "This request sizes one-shot delegated work rather than a standing role. The single entry's instructions",
  "describe the work a parent hands off; size that work itself, as described, rather than every task a",
  "role with that description might later receive. Answer in the same shape, keyed by the entry's exact name.",
].join("\n");

export interface RoleSizing {
  readonly tier: SizingTier;
  readonly effort: SizingEffort;
  readonly domain: SizingDomain;
  readonly rationale: string;
  readonly moveUpIf: string;
  readonly moveDownIf: string;
}

/** A role's sizing, or the reason it could not be sized. No reason is ever turned into a guess. */
export type RoleSizingOutcome =
  | { readonly sizing: RoleSizing }
  | { readonly unsized: string };

export interface RoleSizingInput {
  readonly role: string;
  readonly instructions: string;
}

function textField(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * What the sizing model reads about one role: its description, then its developer instructions,
 * cut to ROLE_INSTRUCTIONS_EXCERPT_CHARS. Null when the file is not TOML or carries neither,
 * because a role sized from its name alone would be a guess.
 */
export function roleInstructionsExcerpt(toml: string): string | null {
  let document: unknown;
  try {
    document = Bun.TOML.parse(toml.replace(/^\ufeff/, ""));
  } catch {
    return null;
  }
  if (typeof document !== "object" || document === null) return null;
  const fields = document as Record<string, unknown>;
  const parts = [textField(fields.description), textField(fields.developer_instructions)]
    .filter((part): part is string => part !== null);
  if (parts.length === 0) return null;
  return parts.join("\n\n").slice(0, ROLE_INSTRUCTIONS_EXCERPT_CHARS);
}

export function buildRoleSizingUserMessage(inputs: readonly RoleSizingInput[]): string {
  return "Size these Codex agent roles.\n\n" + JSON.stringify({
    roles: inputs.map(input => ({ name: input.role, instructions: input.instructions })),
  }, null, 2);
}

function oneLine(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed === "" || collapsed.length > MAX_FIELD_CHARS ? null : collapsed;
}

function isMember<T extends string>(set: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (set as readonly string[]).includes(value);
}

function validateEntry(entry: unknown): RoleSizingOutcome {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return { unsized: "the sizing answer for this role is not an object" };
  }
  const fields = entry as Record<string, unknown>;
  if (!isMember(SIZING_TIERS, fields.tier)) return { unsized: "the sizing answer has no valid tier" };
  if (!isMember(SIZING_EFFORTS, fields.effort)) return { unsized: "the sizing answer has no valid effort" };
  // A missing or unknown domain still sizes the role on the overall scale: the domain only picks
  // which measured capability ranks the candidates, and "general" is the rubric's own no-signal answer.
  const domain = isMember(SIZING_DOMAINS, fields.domain) ? fields.domain : "general";
  const rationale = oneLine(fields.rationale);
  const moveUpIf = oneLine(fields.move_up_if);
  const moveDownIf = oneLine(fields.move_down_if);
  if (rationale === null || moveUpIf === null || moveDownIf === null) {
    return { unsized: "the sizing answer is missing a rationale or a move trigger" };
  }
  return { sizing: { tier: fields.tier, effort: fields.effort, domain, rationale, moveUpIf, moveDownIf } };
}

const CODE_FENCE = /^\x60{3}(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\x60{3}$/i;

/**
 * Validate the sizing model's answer for each requested role.
 *
 * The answer must be one JSON object of the shape the rubric asks for. Two leniencies, both for
 * content the mapping never reads: a single surrounding code fence, which models add out of habit,
 * and keys beyond the six fields in a role's entry, which are ignored. Tier, effort, rationale and
 * both move triggers must still be present and valid; a missing domain falls back to "general".
 * Anything else wrong marks the affected role, or every role when the whole answer is unusable,
 * as unsized with the reason.
 */
export function parseRoleSizingResponse(text: string, roles: readonly string[]): Map<string, RoleSizingOutcome> {
  const out = new Map<string, RoleSizingOutcome>();
  const everyRole = (reason: string) => {
    for (const role of roles) out.set(role, { unsized: reason });
    return out;
  };
  const trimmed = text.trim();
  const fenced = CODE_FENCE.exec(trimmed);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fenced ? fenced[1]! : trimmed);
  } catch {
    return everyRole("the sizing model did not answer with JSON");
  }
  const answered = typeof parsed === "object" && parsed !== null
    ? (parsed as Record<string, unknown>).roles
    : undefined;
  if (typeof answered !== "object" || answered === null || Array.isArray(answered)) {
    return everyRole("the sizing answer has no roles object");
  }
  for (const role of roles) {
    out.set(role, Object.hasOwn(answered, role)
      ? validateEntry((answered as Record<string, unknown>)[role])
      : { unsized: "the sizing model did not size this role" });
  }
  return out;
}
