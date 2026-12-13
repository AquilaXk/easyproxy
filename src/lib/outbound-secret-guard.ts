import {
  canWriteProperty,
  CopyOnWriteMutator,
  writePropertySafe,
  type CopyOnWriteSegment,
} from "./mutable-json-copy";

export type OutboundSecretGuardMode = "off" | "redact" | "block";

export interface OutboundSecretCustomRule {
  kind: string;
  pattern: string;
}

export interface OutboundSecretGuardConfig {
  mode?: OutboundSecretGuardMode;
  customRules?: OutboundSecretCustomRule[];
  allowlist?: string[];
}

export const MAX_CUSTOM_SECRET_RULES = 32;
export const MAX_CUSTOM_SECRET_PATTERN_CHARS = 256;
export const MAX_SECRET_ALLOWLIST = 64;

export interface OutboundSecretGuardResult {
  mode: OutboundSecretGuardMode;
  blocked: boolean;
  limitExceeded: boolean;
  matches: number;
  redactions: number;
  findings: string[];
  body?: unknown;
}

export const MAX_SECRET_SCAN_BYTES = 8 * 1024 * 1024;
export const MAX_SECRET_SCAN_DEPTH = 32;
export const MAX_SECRET_SCAN_NODES = 50_000;
const MAX_PEM_BLOCK_BYTES = 16 * 1024;

interface SecretRule {
  kind: string;
  mask: number;
  pattern: RegExp;
}

const RULE_PEM            = 1 << 0;
const RULE_OPENAI         = 1 << 1;
const RULE_ANTHROPIC      = 1 << 2;
const RULE_GITHUB         = 1 << 3;
const RULE_AWS            = 1 << 4;
const RULE_GOOGLE         = 1 << 5;
const RULE_EPX            = 1 << 6;
const RULE_SLACK          = 1 << 7;
const RULE_STRIPE         = 1 << 8;
const RULE_GITLAB         = 1 << 9;
const RULE_HUGGINGFACE    = 1 << 10;
const RULE_NPM            = 1 << 11;
const RULE_PYPI           = 1 << 12;
const RULE_JWT            = 1 << 13;
const RULE_DB_URI         = 1 << 14;
const RULE_SENDGRID       = 1 << 15;
const RULE_STRIPE_WEBHOOK = 1 << 16;

// High-confidence token prefixes with strictly non-backtracking character classes.
const SECRET_RULES: readonly SecretRule[] = [
  { kind: "openai_key", mask: RULE_OPENAI, pattern: /\bsk-(?:proj|live|svcacct)-[A-Za-z0-9_-]{20,}/g },
  { kind: "anthropic_key", mask: RULE_ANTHROPIC, pattern: /\bsk-ant-(?:api03|oat\d*|ort\d*|admin\d*)-[A-Za-z0-9_-]{20,}/g },
  { kind: "github_token", mask: RULE_GITHUB, pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g },
  { kind: "aws_access_key", mask: RULE_AWS, pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "google_api_key", mask: RULE_GOOGLE, pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "easyproxy_token", mask: RULE_EPX, pattern: /\bepx_(?:data|admin|session|pair)_[A-Za-z0-9_-]{16,}/g },
  { kind: "slack_token", mask: RULE_SLACK, pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { kind: "stripe_key", mask: RULE_STRIPE, pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/g },
  { kind: "gitlab_token", mask: RULE_GITLAB, pattern: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: "huggingface_token", mask: RULE_HUGGINGFACE, pattern: /\bhf_[A-Za-z0-9]{20,}/g },
  { kind: "npm_token", mask: RULE_NPM, pattern: /\bnpm_[A-Za-z0-9]{20,}/g },
  { kind: "pypi_token", mask: RULE_PYPI, pattern: /\bpypi-[A-Za-z0-9_-]{32,}/g },
  { kind: "jwt_token", mask: RULE_JWT, pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { kind: "database_uri", mask: RULE_DB_URI, pattern: /\b(?:postgres(?:ql)?|mongodb(?:\+srv)?|rediss?):\/\/[^\s:@"'`]{1,64}:[^\s@"'`]{4,128}@[^\s"'`]{3,256}/g },
  { kind: "sendgrid_key", mask: RULE_SENDGRID, pattern: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{20,}/g },
  { kind: "stripe_webhook_secret", mask: RULE_STRIPE_WEBHOOK, pattern: /\bwhsec_[A-Za-z0-9]{24,}/g },
];

interface CompiledCustomRule {
  kind: string;
  pattern: RegExp;
}

const CUSTOM_RULE_KIND_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
// WHY: cap explicit quantifier counts so custom rules cannot trigger huge NFA expansion at compile time.
const MAX_CUSTOM_REGEX_QUANTIFIER_BOUND = 4096;

interface RegexGroupFrame {
  hasQuantOrAlt: boolean;
  branchConsumed: boolean;
  nullable: boolean;
  startsWithVarQuant: boolean;
  endsWithVarQuant: boolean;
  lastAtomVarQuant: boolean;
}

type QuantifierKind = "none" | "exact" | "variable" | "zero" | "invalid";

function isAsciiHexDigit(ch: string | undefined): boolean {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function parseQuantifierAt(
  pattern: string,
  pos: number,
): { nextIndex: number; kind: QuantifierKind; min: number } {
  const ch = pattern[pos];
  if (ch !== "+" && ch !== "*" && ch !== "?" && ch !== "{") {
    return { nextIndex: pos, kind: "none", min: 1 };
  }
  let end = pos + 1;
  let kind: "exact" | "variable" | "zero" = "variable";
  let min = ch === "+" ? 1 : 0;
  if (ch === "{") {
    const close = pattern.indexOf("}", pos + 1);
    if (close === -1) return { nextIndex: pos, kind: "invalid", min: 0 };
    const body = pattern.slice(pos + 1, close);
    const match = /^(\d+)(?:,(\d*))?$/.exec(body);
    if (!match) return { nextIndex: pos, kind: "invalid", min: 0 };
    min = Number(match[1]);
    if (!Number.isSafeInteger(min) || min > MAX_CUSTOM_REGEX_QUANTIFIER_BOUND) {
      return { nextIndex: pos, kind: "invalid", min: 0 };
    }
    if (match[2] === undefined) {
      kind = min === 0 ? "zero" : "exact";
    } else if (match[2] === "") {
      kind = "variable";
    } else {
      const max = Number(match[2]);
      if (!Number.isSafeInteger(max) || max < min || max > MAX_CUSTOM_REGEX_QUANTIFIER_BOUND) {
        return { nextIndex: pos, kind: "invalid", min: 0 };
      }
      kind = max === min ? (min === 0 ? "zero" : "exact") : "variable";
    }
    end = close + 1;
  }
  // Optional lazy modifier (`+?`, `*?`, `??`, `{1,5}?`).
  if (pattern[end] === "?") end += 1;
  // Consecutive stacked quantifiers (`++`, `*+`, `{1,2}+`, `+?+`) are rejected fail-closed.
  const after = pattern[end];
  if (after === "+" || after === "*" || after === "?" || after === "{") {
    return { nextIndex: end, kind: "invalid", min: 0 };
  }
  return { nextIndex: end, kind, min };
}

/**
 * Fail-closed static check rejecting regex constructs prone to catastrophic or polynomial
 * backtracking (ReDoS): backreferences, lookarounds, nested quantifiers/alternations inside
 * repeating groups, nullable repeating groups, and adjacent variable-length quantifiers
 * (including across zero-width assertions, `{0}`, nullable groups, and hex/unicode escapes).
 */
export function isSafeLinearSecretPattern(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_CUSTOM_SECRET_PATTERN_CHARS) return false;
  if (/\\[1-9]/.test(pattern)) return false;
  if (/\(\?[=!<]/.test(pattern)) return false;

  const stack: RegexGroupFrame[] = [{
    hasQuantOrAlt: false,
    branchConsumed: false,
    nullable: false,
    startsWithVarQuant: false,
    endsWithVarQuant: false,
    lastAtomVarQuant: false,
  }];

  const applyConsumingAtom = (
    frame: RegexGroupFrame,
    quantKind: QuantifierKind,
    min: number,
  ): boolean => {
    if (quantKind === "invalid") return false;
    if (quantKind === "zero") {
      // Zero-count quantifiers (`x{0}`) consume nothing and cannot separate adjacent variable quantifiers.
      frame.hasQuantOrAlt = true;
      return true;
    }
    if (quantKind === "variable") {
      if (frame.lastAtomVarQuant) return false;
      if (!frame.branchConsumed) frame.startsWithVarQuant = true;
      if (min > 0) frame.branchConsumed = true;
      frame.lastAtomVarQuant = true;
      frame.hasQuantOrAlt = true;
      return true;
    }
    frame.branchConsumed = true;
    frame.lastAtomVarQuant = false;
    return true;
  };

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    const frame = stack[stack.length - 1]!;

    // Zero-width anchors do not separate adjacent variable quantifiers and may not be quantified.
    if (ch === "^" || ch === "$") {
      if (parseQuantifierAt(pattern, i + 1).kind !== "none") return false;
      continue;
    }

    if (ch === "|") {
      frame.hasQuantOrAlt = true;
      frame.endsWithVarQuant ||= frame.lastAtomVarQuant;
      frame.nullable ||= !frame.branchConsumed;
      frame.branchConsumed = false;
      frame.lastAtomVarQuant = false;
      continue;
    }

    if (ch === "(") {
      if (pattern[i + 1] === "?") {
        if (pattern[i + 2] !== ":") return false;
        i += 2;
      }
      stack.push({
        hasQuantOrAlt: false,
        branchConsumed: false,
        nullable: false,
        startsWithVarQuant: false,
        endsWithVarQuant: false,
        lastAtomVarQuant: false,
      });
      continue;
    }

    if (ch === ")") {
      if (stack.length <= 1) return false;
      const closed = stack.pop()!;
      closed.endsWithVarQuant ||= closed.lastAtomVarQuant;
      closed.nullable ||= !closed.branchConsumed;
      const q = parseQuantifierAt(pattern, i + 1);
      if (q.kind === "invalid") return false;
      i = q.nextIndex - 1;
      const parent = stack[stack.length - 1]!;
      if (q.kind === "zero") {
        parent.hasQuantOrAlt = true;
      } else if (q.kind === "variable") {
        if (closed.hasQuantOrAlt || closed.nullable) return false;
        if (!applyConsumingAtom(parent, "variable", q.min)) return false;
      } else if (q.kind === "exact") {
        if (closed.hasQuantOrAlt || closed.nullable) return false;
        applyConsumingAtom(parent, "exact", q.min);
      } else {
        if (parent.lastAtomVarQuant && closed.startsWithVarQuant) return false;
        if (!parent.branchConsumed && closed.startsWithVarQuant) parent.startsWithVarQuant = true;
        if (closed.hasQuantOrAlt) parent.hasQuantOrAlt = true;
        if (!closed.nullable) {
          parent.branchConsumed = true;
          parent.lastAtomVarQuant = closed.endsWithVarQuant;
        } else {
          parent.lastAtomVarQuant = parent.lastAtomVarQuant || closed.endsWithVarQuant;
        }
      }
      continue;
    }

    if (ch === "+" || ch === "*" || ch === "?" || ch === "{") {
      return false;
    }

    if (ch === "[") {
      let j = i + 1;
      let classEscaped = false;
      let closedClass = false;
      while (j < pattern.length) {
        const c = pattern[j]!;
        if (classEscaped) {
          classEscaped = false;
        } else if (c === "\\") {
          classEscaped = true;
        } else if (c === "]") {
          closedClass = true;
          break;
        }
        j += 1;
      }
      if (!closedClass) return false;
      const q = parseQuantifierAt(pattern, j + 1);
      if (!applyConsumingAtom(frame, q.kind, q.min)) return false;
      i = q.nextIndex - 1;
      continue;
    }

    if (ch === "\\") {
      if (i + 1 >= pattern.length) return false;
      const esc = pattern[i + 1]!;
      if (esc >= "1" && esc <= "9") return false;
      if (esc === "b" || esc === "B") {
        if (parseQuantifierAt(pattern, i + 2).kind !== "none") return false;
        i += 1;
        continue;
      }
      let atomEnd = i + 2;
      if (esc === "x" && isAsciiHexDigit(pattern[i + 2]) && isAsciiHexDigit(pattern[i + 3])) {
        atomEnd = i + 4;
      } else if (esc === "u" && pattern[atomEnd] === "{") {
        const close = pattern.indexOf("}", atomEnd + 1);
        if (close === -1) return false;
        atomEnd = close + 1;
      } else if (
        esc === "u"
        && isAsciiHexDigit(pattern[i + 2])
        && isAsciiHexDigit(pattern[i + 3])
        && isAsciiHexDigit(pattern[i + 4])
        && isAsciiHexDigit(pattern[i + 5])
      ) {
        atomEnd = i + 6;
      } else if (esc === "c" && pattern[i + 2] !== undefined && /[A-Za-z]/.test(pattern[i + 2]!)) {
        atomEnd = i + 3;
      } else if ((esc === "p" || esc === "P") && pattern[atomEnd] === "{") {
        const close = pattern.indexOf("}", atomEnd + 1);
        if (close === -1) return false;
        atomEnd = close + 1;
      }
      const q = parseQuantifierAt(pattern, atomEnd);
      if (!applyConsumingAtom(frame, q.kind, q.min)) return false;
      i = q.nextIndex - 1;
      continue;
    }

    const q = parseQuantifierAt(pattern, i + 1);
    if (!applyConsumingAtom(frame, q.kind, q.min)) return false;
    i = q.nextIndex - 1;
  }

  return stack.length === 1;
}

// WHY: bounded memoization avoids re-validating and recompiling custom secret regexes on every request.
const MAX_COMPILED_CUSTOM_RULE_CACHE = 256;
const compiledCustomRuleCache = new Map<string, CompiledCustomRule | null>();

function getOrCompileCustomRule(rawKind: string, rawPattern: string): CompiledCustomRule | null {
  const cacheKey = `${rawKind.length}:${rawKind}\0${rawPattern}`;
  const cached = compiledCustomRuleCache.get(cacheKey);
  if (cached !== undefined) return cached;

  let compiled: CompiledCustomRule | null = null;
  const kind = rawKind.trim().toLowerCase();
  if (CUSTOM_RULE_KIND_RE.test(kind) && isSafeLinearSecretPattern(rawPattern)) {
    try {
      const pattern = new RegExp(rawPattern, "g");
      // Reject patterns that can match the empty string (infinite loop / false-positive hazard).
      if (!pattern.test("")) {
        pattern.lastIndex = 0;
        compiled = { kind: `custom:${kind}`, pattern };
      }
    } catch {
      // Malformed regex is ignored fail-closed at compile time.
    }
  }
  if (compiledCustomRuleCache.size >= MAX_COMPILED_CUSTOM_RULE_CACHE) {
    const oldest = compiledCustomRuleCache.keys().next().value;
    if (oldest !== undefined) compiledCustomRuleCache.delete(oldest);
  }
  compiledCustomRuleCache.set(cacheKey, compiled);
  return compiled;
}

function compileCustomSecretRules(rawRules: readonly OutboundSecretCustomRule[] | undefined): CompiledCustomRule[] {
  if (!Array.isArray(rawRules) || rawRules.length === 0) return [];
  const compiled: CompiledCustomRule[] = [];
  const limit = Math.min(rawRules.length, MAX_CUSTOM_SECRET_RULES);
  for (let i = 0; i < limit; i += 1) {
    const entry = rawRules[i];
    if (!entry || typeof entry.kind !== "string" || typeof entry.pattern !== "string") continue;
    const rule = getOrCompileCustomRule(entry.kind, entry.pattern);
    if (rule !== null) compiled.push(rule);
  }
  return compiled;
}

function normalizeSecretAllowlist(rawList: readonly string[] | undefined): readonly string[] {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const out: string[] = [];
  const limit = Math.min(rawList.length, MAX_SECRET_ALLOWLIST);
  for (let i = 0; i < limit; i += 1) {
    const entry = rawList[i];
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed.length >= 4 && trimmed.length <= 256) out.push(trimmed);
  }
  return out;
}

function isAllowlistedMatch(matched: string, allowlist: readonly string[]): boolean {
  for (let i = 0; i < allowlist.length; i += 1) {
    const entry = allowlist[i]!;
    if (matched === entry || matched.startsWith(entry)) return true;
  }
  return false;
}

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,24}PRIVATE KEY-----/;
const BINARY_MEDIA_DATA_URL_RE = /^data:(?:(?:image|audio|video)\/[a-z0-9!#$&^_.+-]{1,64}|application\/(?:pdf|octet-stream))(?:;[^,\r\n]{0,128})?;base64,/i;
const BINARY_MEDIA_MIME_RE = /^(?:image\/|audio\/|video\/|application\/pdf(?:;|$)|application\/octet-stream(?:;|$))/i;
const TEXT_FILE_EXT_RE = /\.(?:txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|log|env|ini|conf|cfg|toml|sh|bash|zsh|py|ts|tsx|js|jsx|mjs|cjs|rb|go|rs|java|c|cpp|h|hpp|sql)$/i;
const TEXT_FORMAT_RE = /^(?:txt|text|json|csv|xml|html?|md|yaml|yml)$/i;
const MIN_EXEMPT_BINARY_MEDIA_CHARS = 256;

// Strict standard Base64 character classes (`A-Z`, `a-z`, `0-9`, `+`, `/`, trailing `=`, CR/LF wrap).
// Excludes '-', '_', ' ', and ':' so plaintext secrets or PEM headers cannot spoof binary media.
const BASE64_PAYLOAD_CHAR_TABLE = (() => {
  const table = new Uint8Array(128);
  for (let c = 0x41; c <= 0x5a; c += 1) table[c] = 1;
  for (let c = 0x61; c <= 0x7a; c += 1) table[c] = 1;
  for (let c = 0x30; c <= 0x39; c += 1) table[c] = 1;
  table[0x2b] = 1;
  table[0x2f] = 1;
  table[0x3d] = 2;
  table[0x0a] = 3;
  table[0x0d] = 3;
  return table;
})();

function isValidStrictBase64Payload(value: string, start: number): boolean {
  const len = value.length;
  if (len - start < MIN_EXEMPT_BINARY_MEDIA_CHARS) return false;
  let nonWsCount = 0;
  let padCount = 0;
  for (let i = start; i < len; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 128) return false;
    const cls = BASE64_PAYLOAD_CHAR_TABLE[code]!;
    if (cls === 0) return false;
    if (cls === 3) continue;
    if (cls === 2) {
      padCount += 1;
      if (padCount > 2) return false;
    } else if (padCount > 0) {
      return false;
    }
    nonWsCount += 1;
  }
  return nonWsCount >= MIN_EXEMPT_BINARY_MEDIA_CHARS;
}

function isAllowedBinaryMimeOrOmitted(rawMime: unknown): boolean {
  if (rawMime === undefined) return true;
  return typeof rawMime === "string" && BINARY_MEDIA_MIME_RE.test(rawMime.trim());
}

function isVerifiedBinaryBase64Media(
  frame: GuardFrame,
  record: Record<string, unknown> | undefined,
  key: string | undefined,
  value: string,
): boolean {
  if (value.length < MIN_EXEMPT_BINARY_MEDIA_CHARS) return false;

  if (
    value.length >= 5
    && (value.charCodeAt(0) === 0x64 || value.charCodeAt(0) === 0x44)
    && value.slice(0, 5).toLowerCase() === "data:"
  ) {
    const match = BINARY_MEDIA_DATA_URL_RE.exec(value);
    if (!match) return false;
    const header = value.slice(0, match[0].length);
    const headerMask = measureAndCheckSecretCandidate(header).ruleMask;
    if (headerMask !== 0 && scanAndTransformString(header, false, new Set(), headerMask).matches > 0) {
      return false;
    }
    return isValidStrictBase64Payload(value, match[0].length);
  }

  if (!record || !key) return false;

  if (key === "data") {
    if (frame.parentKey === "source" && record.type === "base64") {
      return isAllowedBinaryMimeOrOmitted(record.media_type) && isValidStrictBase64Payload(value, 0);
    }
    if (frame.parentKey === "inlineData" || frame.parentKey === "inline_data") {
      return isAllowedBinaryMimeOrOmitted(record.mimeType ?? record.mime_type) && isValidStrictBase64Payload(value, 0);
    }
    if (frame.parentKey === "input_audio") {
      if (record.format !== undefined && (typeof record.format !== "string" || TEXT_FORMAT_RE.test(record.format.trim()))) {
        return false;
      }
      return isValidStrictBase64Payload(value, 0);
    }
  }

  if (key === "file_data") {
    if (!isAllowedBinaryMimeOrOmitted(record.mime_type ?? record.mimeType)) return false;
    if (typeof record.filename === "string" && TEXT_FILE_EXT_RE.test(record.filename.trim())) return false;
    return isValidStrictBase64Payload(value, 0);
  }

  return false;
}

// Minimum length across all SECRET_RULES and PEM headers is 15 chars (`xox[baprs]-[A-Za-z0-9-]{10,}`).
const MIN_SECRET_CANDIDATE_CHARS = 14;

/**
 * 64 KiB L1/L2-resident ASCII 2-char prefix dispatch table.
 * Stores rule hint bits for candidate 2-byte prefixes so common words ("git", "--flag", "skill")
 * get rejected immediately by 4-byte inline verification with zero RegExp execution.
 */
const SECRET_PAIR_DISPATCH = (() => {
  const table = new Uint32Array(16_384);
  const entries: ReadonlyArray<readonly [string, number]> = [
    ["--", RULE_PEM],
    ["sk", RULE_OPENAI | RULE_ANTHROPIC | RULE_STRIPE],
    ["rk", RULE_STRIPE],
    ["gh", RULE_GITHUB],
    ["gi", RULE_GITHUB],
    ["AK", RULE_AWS],
    ["AS", RULE_AWS],
    ["AI", RULE_GOOGLE],
    ["ep", RULE_EPX],
    ["xo", RULE_SLACK],
    ["gl", RULE_GITLAB],
    ["hf", RULE_HUGGINGFACE],
    ["np", RULE_NPM],
    ["py", RULE_PYPI],
    ["ey", RULE_JWT],
    ["po", RULE_DB_URI],
    ["mo", RULE_DB_URI],
    ["re", RULE_DB_URI],
    ["SG", RULE_SENDGRID],
    ["wh", RULE_STRIPE_WEBHOOK],
  ];
  for (const [pair, mask] of entries) {
    const idx = ((pair.charCodeAt(0) & 0x7f) << 7) | (pair.charCodeAt(1) & 0x7f);
    table[idx] |= mask;
  }
  return table;
})();

function packAscii4(tag: string): number {
  return (((tag.charCodeAt(0) << 24) | (tag.charCodeAt(1) << 16) | (tag.charCodeAt(2) << 8) | tag.charCodeAt(3)) >>> 0);
}

function packAscii3(tag: string): number {
  return (tag.charCodeAt(0) << 16) | (tag.charCodeAt(1) << 8) | tag.charCodeAt(2);
}

const ASCII_CHAR_V = "v".charCodeAt(0);
const ASCII_CHAR_U = "u".charCodeAt(0);
const ASCII_DIGIT_0 = "0".charCodeAt(0);
const ASCII_DIGIT_9 = "9".charCodeAt(0);
const ASCII_UPPER_A = "A".charCodeAt(0);
const ASCII_UPPER_Z = "Z".charCodeAt(0);
const ASCII_LOWER_A = "a".charCodeAt(0);
const ASCII_LOWER_Z = "z".charCodeAt(0);

const TAG_PEM_DASHES = packAscii4("----");
const TAG_STRIPE_SK_LIVE = packAscii4("sk_l");
const TAG_STRIPE_RK_LIVE = packAscii4("rk_l");
const TAG_OPENAI_SK_PROJ = packAscii4("sk-p");
const TAG_OPENAI_SK_LEGACY = packAscii4("sk-l");
const TAG_OPENAI_SK_SVC = packAscii4("sk-s");
const TAG_ANTHROPIC_SK = packAscii4("sk-a");
const TAG_GITHUB_PAT = packAscii4("ghp_");
const TAG_GITHUB_OAUTH = packAscii4("gho_");
const TAG_GITHUB_USER = packAscii4("ghu_");
const TAG_GITHUB_SERVER = packAscii4("ghs_");
const TAG_GITHUB_REFRESH = packAscii4("ghr_");
const TAG_GITHUB_FINE_GRAINED = packAscii4("gith");
const TAG_AWS_AKIA = packAscii4("AKIA");
const TAG_AWS_ASIA = packAscii4("ASIA");
const TAG_GOOGLE_AIZA = packAscii4("AIza");
const TAG_EPX_PREFIX = packAscii4("epx_");
const TAG_SLACK_BOT = packAscii4("xoxb");
const TAG_SLACK_APP = packAscii4("xoxa");
const TAG_SLACK_USER = packAscii4("xoxp");
const TAG_SLACK_REFRESH = packAscii4("xoxr");
const TAG_SLACK_SESSION = packAscii4("xoxs");
const TAG_GITLAB_PAT = packAscii4("glpa");
const TAG_HF_PREFIX = packAscii3("hf_");
const TAG_NPM_TOKEN = packAscii4("npm_");
const TAG_PYPI_TOKEN = packAscii4("pypi");
const TAG_JWT_HEADER = packAscii3("eyJ");
const TAG_DB_POSTGRES = packAscii4("post");
const TAG_DB_MONGO = packAscii4("mong");
const TAG_DB_REDIS = packAscii4("redi");
const TAG_SENDGRID_PREFIX = packAscii3("SG.");
const TAG_STRIPE_WEBHOOK = packAscii4("whse");

function isAsciiAlnum(code: number): boolean {
  return (code >= ASCII_DIGIT_0 && code <= ASCII_DIGIT_9)
    || (code >= ASCII_UPPER_A && code <= ASCII_UPPER_Z)
    || (code >= ASCII_LOWER_A && code <= ASCII_LOWER_Z);
}

function verifySecretPrefixMask(value: string, len: number, secondIndex: number, hint: number): number {
  if (secondIndex + 2 >= len) return 0;
  const c0 = value.charCodeAt(secondIndex - 1);
  const c1 = value.charCodeAt(secondIndex);
  const c2 = value.charCodeAt(secondIndex + 1);
  const c3 = value.charCodeAt(secondIndex + 2);
  const tag4 = (((c0 << 24) | (c1 << 16) | (c2 << 8) | c3) >>> 0);
  const tag3 = (c0 << 16) | (c1 << 8) | c2;

  if ((hint & RULE_PEM) !== 0 && tag4 === TAG_PEM_DASHES) return RULE_PEM;
  if ((hint & (RULE_OPENAI | RULE_ANTHROPIC | RULE_STRIPE)) !== 0) {
    if (tag4 === TAG_STRIPE_SK_LIVE || tag4 === TAG_STRIPE_RK_LIVE) return RULE_STRIPE;
    if (tag4 === TAG_OPENAI_SK_PROJ || tag4 === TAG_OPENAI_SK_LEGACY) return RULE_OPENAI;
    if (tag4 === TAG_OPENAI_SK_SVC) {
      return secondIndex + 3 < len && value.charCodeAt(secondIndex + 3) === ASCII_CHAR_V ? RULE_OPENAI : 0;
    }
    if (tag4 === TAG_ANTHROPIC_SK) return RULE_ANTHROPIC;
  }
  if ((hint & RULE_GITHUB) !== 0) {
    if (
      tag4 === TAG_GITHUB_PAT
      || tag4 === TAG_GITHUB_OAUTH
      || tag4 === TAG_GITHUB_USER
      || tag4 === TAG_GITHUB_SERVER
      || tag4 === TAG_GITHUB_REFRESH
    ) {
      return RULE_GITHUB;
    }
    if (tag4 === TAG_GITHUB_FINE_GRAINED) {
      return secondIndex + 3 < len && value.charCodeAt(secondIndex + 3) === ASCII_CHAR_U ? RULE_GITHUB : 0;
    }
  }
  if ((hint & RULE_AWS) !== 0 && (tag4 === TAG_AWS_AKIA || tag4 === TAG_AWS_ASIA)) return RULE_AWS;
  if ((hint & RULE_GOOGLE) !== 0 && tag4 === TAG_GOOGLE_AIZA) return RULE_GOOGLE;
  if ((hint & RULE_EPX) !== 0 && tag4 === TAG_EPX_PREFIX) return RULE_EPX;
  if (
    (hint & RULE_SLACK) !== 0
    && (
      tag4 === TAG_SLACK_BOT
      || tag4 === TAG_SLACK_APP
      || tag4 === TAG_SLACK_USER
      || tag4 === TAG_SLACK_REFRESH
      || tag4 === TAG_SLACK_SESSION
    )
  ) {
    return RULE_SLACK;
  }
  if ((hint & RULE_GITLAB) !== 0 && tag4 === TAG_GITLAB_PAT) return RULE_GITLAB;
  if ((hint & RULE_HUGGINGFACE) !== 0 && tag3 === TAG_HF_PREFIX && isAsciiAlnum(c3)) return RULE_HUGGINGFACE;
  if ((hint & RULE_NPM) !== 0 && tag4 === TAG_NPM_TOKEN) return RULE_NPM;
  if ((hint & RULE_PYPI) !== 0 && tag4 === TAG_PYPI_TOKEN) return RULE_PYPI;
  if ((hint & RULE_JWT) !== 0 && tag3 === TAG_JWT_HEADER) return RULE_JWT;
  if ((hint & RULE_DB_URI) !== 0 && (tag4 === TAG_DB_POSTGRES || tag4 === TAG_DB_MONGO || tag4 === TAG_DB_REDIS)) {
    return RULE_DB_URI;
  }
  if ((hint & RULE_SENDGRID) !== 0 && tag3 === TAG_SENDGRID_PREFIX) return RULE_SENDGRID;
  if ((hint & RULE_STRIPE_WEBHOOK) !== 0 && tag4 === TAG_STRIPE_WEBHOOK) return RULE_STRIPE_WEBHOOK;
  return 0;
}

function measureAndCheckSecretCandidate(value: string): { utf8Bytes: number; ruleMask: number } {
  const len = value.length;
  let nonAscii = 0;
  if (len === 0) return { utf8Bytes: 0, ruleMask: 0 };
  if (len < MIN_SECRET_CANDIDATE_CHARS) {
    for (let i = 0; i < len; i += 1) nonAscii |= value.charCodeAt(i);
    return {
      utf8Bytes: (nonAscii & ~0x7f) === 0 ? len : Buffer.byteLength(value, "utf8"),
      ruleMask: 0,
    };
  }
  let ruleMask = 0;
  let prev = value.charCodeAt(0);
  nonAscii |= prev;
  for (let i = 1; i < len; i += 1) {
    const cur = value.charCodeAt(i);
    nonAscii |= cur;
    if (((prev | cur) & ~0x7f) === 0) {
      const hint = SECRET_PAIR_DISPATCH[(prev << 7) | cur]!;
      if (hint !== 0) {
        ruleMask |= verifySecretPrefixMask(value, len, i, hint);
      }
    }
    prev = cur;
  }
  return {
    utf8Bytes: (nonAscii & ~0x7f) === 0 ? len : Buffer.byteLength(value, "utf8"),
    ruleMask,
  };
}

function scanAndTransformString(
  input: string,
  redact: boolean,
  findings: Set<string>,
  ruleMask: number,
  customRules: readonly CompiledCustomRule[] = [],
  allowlist: readonly string[] = [],
): { next: string; matches: number; redactions: number } {
  let current = input;
  let matches = 0;
  let redactions = 0;

  if ((ruleMask & RULE_PEM) !== 0 && current.includes("-----BEGIN ")) {
    for (;;) {
      const headerMatch = PEM_BEGIN_RE.exec(current);
      if (!headerMatch) break;
      matches += 1;
      findings.add("pem_private_key");
      if (!redact) break;
      const start = headerMatch.index;
      const endTagPos = current.indexOf("-----END ", start + headerMatch[0].length);
      let sliceEnd = start + headerMatch[0].length;
      if (endTagPos !== -1 && endTagPos - start <= MAX_PEM_BLOCK_BYTES) {
        const closingDashes = current.indexOf("-----", endTagPos + 9);
        if (closingDashes !== -1 && closingDashes - start <= MAX_PEM_BLOCK_BYTES) {
          sliceEnd = closingDashes + 5;
        }
      }
      current = `${current.slice(0, start)}[REDACTED:pem_private_key]${current.slice(sliceEnd)}`;
      redactions += 1;
    }
  }

  const applyRegexRule = (kind: string, pattern: RegExp): void => {
    pattern.lastIndex = 0;
    let m = pattern.exec(current);
    if (m === null) return;
    let ruleMatched = false;
    if (redact) {
      let out = "";
      let cursor = 0;
      let redactedAny = false;
      const replacement = `[REDACTED:${kind}]`;
      while (m !== null) {
        const matched = m[0];
        if (allowlist.length === 0 || !isAllowlistedMatch(matched, allowlist)) {
          ruleMatched = true;
          matches += 1;
          redactions += 1;
          out += current.slice(cursor, m.index) + replacement;
          cursor = m.index + matched.length;
          redactedAny = true;
        }
        if (matched.length === 0) pattern.lastIndex += 1;
        m = pattern.exec(current);
      }
      if (redactedAny) current = out + current.slice(cursor);
    } else {
      while (m !== null) {
        const matched = m[0];
        if (allowlist.length === 0 || !isAllowlistedMatch(matched, allowlist)) {
          ruleMatched = true;
          matches += 1;
        }
        if (matched.length === 0) pattern.lastIndex += 1;
        m = pattern.exec(current);
      }
    }
    if (ruleMatched) findings.add(kind);
  };

  for (const rule of SECRET_RULES) {
    if ((ruleMask & rule.mask) === 0) continue;
    applyRegexRule(rule.kind, rule.pattern);
  }
  for (const custom of customRules) {
    applyRegexRule(custom.kind, custom.pattern);
  }

  return { next: current, matches, redactions };
}

interface GuardFrame {
  container: unknown;
  depth: number;
  parent: GuardFrame | null;
  parentKey: string | number | undefined;
  protectedAncestor: boolean;
}

function buildCopyOnWritePath(leaf: GuardFrame, leafKey: string | number): CopyOnWriteSegment[] {
  const path: CopyOnWriteSegment[] = [];
  let cur: GuardFrame | null = leaf;
  let key: string | number = leafKey;
  while (cur !== null && typeof cur.container === "object" && cur.container !== null) {
    path.push({ container: cur.container, key });
    if (cur.parent === null || cur.parentKey === undefined) break;
    key = cur.parentKey;
    cur = cur.parent;
  }
  path.reverse();
  return path;
}

interface AliasedBackEdge {
  parent: GuardFrame;
  key: string | number;
  target: object;
}

function reconcileAliasedBackEdges(
  mutator: CopyOnWriteMutator,
  backEdges: readonly AliasedBackEdge[],
): void {
  if (!mutator.hasClones || backEdges.length === 0) return;
  let changed = true;
  let passes = 0;
  while (changed && passes <= backEdges.length) {
    changed = false;
    passes += 1;
    for (const edge of backEdges) {
      const resolvedTarget = mutator.resolve(edge.target);
      if (resolvedTarget === edge.target) continue;
      const before = mutator.resolve(edge.parent.container as object);
      mutator.write(buildCopyOnWritePath(edge.parent, edge.key), resolvedTarget);
      if (mutator.resolve(edge.parent.container as object) !== before) {
        changed = true;
      }
    }
  }
}

/**
 * Inspects an outbound JSON request body for leaked secrets using a bounded,
 * non-recursive traversal. Fails closed in `"block"` mode when traversal bounds
 * (depth, nodes, or byte budget) are exceeded.
 */
export function inspectAndApplyOutboundSecretGuard(
  body: unknown,
  config?: OutboundSecretGuardConfig,
): OutboundSecretGuardResult {
  const mode: OutboundSecretGuardMode = config?.mode === "redact" || config?.mode === "block"
    ? config.mode
    : "off";
  if (mode === "off" || body === null || body === undefined) {
    return { mode, blocked: false, limitExceeded: false, matches: 0, redactions: 0, findings: [], body };
  }

  const redact = mode === "redact";
  const customRules = compileCustomSecretRules(config?.customRules);
  const allowlist = normalizeSecretAllowlist(config?.allowlist);
  const originalBody: unknown = body;
  const mutator = redact ? new CopyOnWriteMutator(body) : undefined;
  const findings = new Set<string>();
  const visited = new WeakSet<object>();
  const backEdges: AliasedBackEdge[] = [];
  const stack: GuardFrame[] = [{
    container: body,
    depth: 0,
    parent: null,
    parentKey: undefined,
    protectedAncestor: false,
  }];
  let nodes = 0;
  let scannedBytes = 0;
  let matches = 0;
  let redactions = 0;

  const finalizeRedactedBody = (includeRemainingStack: boolean): unknown => {
    if (!redact || redactions === 0) return originalBody;
    if (includeRemainingStack && mutator!.hasClones) {
      for (const pending of stack) {
        if (
          typeof pending.container === "object" && pending.container !== null
          && pending.parent !== null && pending.parentKey !== undefined
        ) {
          backEdges.push({ parent: pending.parent, key: pending.parentKey, target: pending.container });
        }
      }
    }
    reconcileAliasedBackEdges(mutator!, backEdges);
    return mutator!.root;
  };

  const inspectStringLeaf = (
    container: unknown[] | Record<string, unknown>,
    key: number | string,
    value: string,
    frame: GuardFrame,
    frameProtected: boolean,
    isBinaryMedia: boolean,
  ): OutboundSecretGuardResult | undefined => {
    if (!isBinaryMedia && scannedBytes + value.length > MAX_SECRET_SCAN_BYTES) {
      if (mode === "block") findings.add("scan_budget_exceeded");
      return {
        mode,
        blocked: mode === "block",
        limitExceeded: true,
        matches,
        redactions,
        findings: [...findings],
        body: finalizeRedactedBody(true),
      };
    }
    const pre = measureAndCheckSecretCandidate(value);
    if (!isBinaryMedia) {
      scannedBytes += pre.utf8Bytes;
      if (scannedBytes > MAX_SECRET_SCAN_BYTES) {
        if (mode === "block") findings.add("scan_budget_exceeded");
        return {
          mode,
          blocked: mode === "block",
          limitExceeded: true,
          matches,
          redactions,
          findings: [...findings],
          body: finalizeRedactedBody(true),
        };
      }
    }
    if (pre.ruleMask === 0 && customRules.length === 0) return undefined;
    const result = scanAndTransformString(value, redact, findings, pre.ruleMask, customRules, allowlist);
    matches += result.matches;
    redactions += result.redactions;
    if (redact && result.next !== value) {
      if (!frameProtected && canWriteProperty(container, key) && mutator!.resolve(container) === container) {
        if (typeof key === "number") {
          (container as unknown[])[key] = result.next;
        } else {
          writePropertySafe(container as Record<string, unknown>, key, result.next);
        }
      } else {
        mutator!.write(buildCopyOnWritePath(frame, key), result.next);
      }
    }
    if (mode === "block" && matches > 0) {
      return {
        mode,
        blocked: true,
        limitExceeded: false,
        matches,
        redactions: 0,
        findings: [...findings],
        body: originalBody,
      };
    }
    return undefined;
  };

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const { container, depth } = frame;
    if (depth > MAX_SECRET_SCAN_DEPTH || nodes >= MAX_SECRET_SCAN_NODES || scannedBytes > MAX_SECRET_SCAN_BYTES) {
      if (mode === "block") findings.add("scan_budget_exceeded");
      return {
        mode,
        blocked: mode === "block",
        limitExceeded: true,
        matches,
        redactions,
        findings: [...findings],
        body: finalizeRedactedBody(true),
      };
    }

    if (typeof container !== "object" || container === null) continue;
    if (visited.has(container)) {
      if (redact && frame.parent !== null && frame.parentKey !== undefined) {
        backEdges.push({ parent: frame.parent, key: frame.parentKey, target: container });
      }
      continue;
    }
    visited.add(container);

    const frameProtected = redact
      && (frame.protectedAncestor || Object.isFrozen(container) || !Object.isExtensible(container));

    if (Array.isArray(container)) {
      for (let i = 0; i < container.length; i += 1) {
        nodes += 1;
        if (nodes > MAX_SECRET_SCAN_NODES) {
          if (mode === "block") findings.add("scan_budget_exceeded");
          return {
            mode,
            blocked: mode === "block",
            limitExceeded: true,
            matches,
            redactions,
            findings: [...findings],
            body: finalizeRedactedBody(true),
          };
        }
        const value = container[i];
        if (typeof value === "string") {
          const stopped = inspectStringLeaf(
            container,
            i,
            value,
            frame,
            frameProtected,
            isVerifiedBinaryBase64Media(frame, undefined, undefined, value),
          );
          if (stopped) return stopped;
        } else if (value && typeof value === "object") {
          stack.push({
            container: value,
            depth: depth + 1,
            parent: frame,
            parentKey: i,
            protectedAncestor: frameProtected,
          });
        }
      }
      continue;
    }

    const record = container as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      nodes += 1;
      if (nodes > MAX_SECRET_SCAN_NODES) {
        if (mode === "block") findings.add("scan_budget_exceeded");
        return {
          mode,
          blocked: mode === "block",
          limitExceeded: true,
          matches,
          redactions,
          findings: [...findings],
          body: finalizeRedactedBody(true),
        };
      }
      const value = record[key];
      if (typeof value === "string") {
        const stopped = inspectStringLeaf(
          record,
          key,
          value,
          frame,
          frameProtected,
          isVerifiedBinaryBase64Media(frame, record, key, value),
        );
        if (stopped) return stopped;
      } else if (value && typeof value === "object") {
        stack.push({
          container: value,
          depth: depth + 1,
          parent: frame,
          parentKey: key,
          protectedAncestor: frameProtected,
        });
      }
    }
  }

  return {
    mode,
    blocked: mode === "block" && matches > 0,
    limitExceeded: false,
    matches,
    redactions,
    findings: [...findings],
    body: finalizeRedactedBody(false),
  };
}
