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
  "Assign a capability tier, reasoning effort rung, and primary task domain to each standing Codex agent role.",
  "Each entry describes a recurring agent persona that receives tasks matching its instructions.",
  "",
  "Select the lowest capability tier that reliably covers the role's judgment and risk:",
  "- fast: mechanical, tightly bounded, easily reversible work whose output is cheap to verify.",
  "- standard: routine repository coding, multi-step analysis, drafting, and conventional technical work.",
  "- frontier: architectural design, ambiguous or cross-cutting scope, security/privacy/data-safety exposure, release-critical verification, or decisions where a flawed assumption ruins an expensive run.",
  "",
  "Select the reasoning effort rung from shortest to deepest deliberation:",
  "- glance: brief direct pass; maps to the chosen model's minimum effort setting.",
  "- measured: normal step-by-step deliberation; maps to the model's default or middle effort rung.",
  "- thorough: deliberate comparison of alternatives and assumption checks; maps above default, below maximum.",
  "- exhaustive: full search and verification reserved for the highest-stakes problems; maps to the model's top rung.",
  "",
  "Tier and effort vary independently. A cheap tier can pair with thorough effort on a narrow but tricky checklist,",
  "and a frontier tier can pair with glance effort for a quick high-judgment check. Extra effort adds deliberation",
  "time rather than stronger base judgment.",
  "",
  "Select one primary task domain so downstream ranking weights the relevant strength:",
  "- coding: implementing, modifying, or reviewing repository source code.",
  "- agentic: extended multi-step tool execution that must stay on track across many turns.",
  "- reasoning: formal logic, mathematics, structured planning, or analytical deduction.",
  "- writing: reader-facing prose such as guides, messages, or specifications.",
  "- knowledge: research, synthesis, and factual lookup across sources.",
  "- general: use whenever no single domain clearly dominates.",
  "",
  "Weigh these risk signals once for both tier and effort:",
  "- scope across files, packages, or ownership boundaries;",
  "- blast radius and ease of rollback;",
  "- security, privacy, publishing, or data-loss consequences;",
  "- novelty, ambiguity, and context length to synthesize;",
  "- adversarial review, external research, or release-order sensitivity;",
  "- total cost of an undetected mistake.",
  "",
  "Sizing rules:",
  "- Pick the cheapest adequate tier and lowest adequate effort; pair tier defaults (fast->glance, standard->measured, frontier->thorough) unless risk or ambiguity shifts effort up or down, saving exhaustive for critical work.",
  "- Raise tier rather than effort when stronger capability is needed.",
  "- Severity outweighs volume: a small high-risk role warrants frontier, while repetitive bulk work fits fast.",
  "- Use only the neutral vocabulary above. Do not name concrete model products, vendors, versions, or provider effort labels anywhere in the response.",
  "",
  "Return a single raw JSON object with no surrounding prose or markdown fence:",
  '{"roles":{"<role name>":{"tier":"fast|standard|frontier","effort":"glance|measured|thorough|exhaustive","domain":"coding|agentic|reasoning|writing|knowledge|general","rationale":"<one sentence justifying both tier and effort>","move_up_if":"<conditions requiring a higher tier or effort>","move_down_if":"<conditions allowing a lower tier or effort>"}}}',
  "Include every requested role keyed by its exact name, with all six fields populated.",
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
