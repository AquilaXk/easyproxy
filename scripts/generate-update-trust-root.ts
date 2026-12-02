/** Generate the offline update root from the already-pinned Tauri public key and optional offline root public key. */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decodePublicKey } from "../src/update/minisign.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MAX_PUBKEY_BYTES = 4096;
const MAX_CONFIG_BYTES = 1024 * 1024;
const USAGE = "Usage: generate-update-trust-root.ts [--check] [--root-public-key <base64-box> | --root-public-key-file <path>]";

export const DEFAULT_ROOT_PUBLIC_KEY_REL_PATH = "src/update/root-public-key.pub";

export interface UpdateTrustRootPaths {
  configPath: string;
  rootOutputs: readonly string[];
  anchorPath: string;
  defaultRootPublicKeyFile: string;
}

export function defaultUpdateTrustRootPaths(repoRoot: string = repo): UpdateTrustRootPaths {
  return {
    configPath: resolve(repoRoot, "desktop/src-tauri/tauri.conf.json"),
    rootOutputs: [
      resolve(repoRoot, "src/update/trust-root.json"),
      resolve(repoRoot, "desktop/src-tauri/update-trust-root.json"),
    ],
    anchorPath: resolve(repoRoot, "src/update/update-trust-anchor.mjs"),
    defaultRootPublicKeyFile: resolve(repoRoot, DEFAULT_ROOT_PUBLIC_KEY_REL_PATH),
  };
}

const channels = ["latest", "preview", "nightly"];
const roles = ["release", "tree", "desktop-artifact", "standalone-artifact", "guardian-artifact"];

export interface GenerateUpdateTrustRootOptions {
  /** Optional dedicated offline root minisign public key (base64 box) separate from the online release key. */
  rootPublicKey?: string;
}

export interface ParsedUpdateTrustRootArgs {
  check: boolean;
  rootPublicKey?: string;
  rootPublicKeyFile?: string;
}

export interface RunUpdateTrustRootResult {
  mode: "check" | "write";
  fingerprint: string;
  separatedRootKey: boolean;
  message: string;
}

function readBoundedRegularFile(filePath: string, label: string, maxBytes: number): Buffer {
  const linkStat = lstatSync(filePath);
  if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
    throw new Error(`${label} must be a regular file`);
  }
  const flags = constants.O_RDONLY
    | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0)
    | (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0);
  const fd = openSync(filePath, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${label} must be a regular file`);
    if (stat.size <= 0 || stat.size > maxBytes) {
      throw new Error(`${label} size must be between 1 and ${maxBytes} bytes`);
    }
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read === 0) break;
      total += read;
    }
    if (total <= 0 || total > maxBytes) {
      throw new Error(`${label} size must be between 1 and ${maxBytes} bytes`);
    }
    return buffer.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

function decodeCanonicalMinisignPubkey(box: unknown, label: string): { keyId: string; algorithm: string; publicKey: string } {
  if (typeof box !== "string" || !box || box.length > MAX_PUBKEY_BYTES) throw new Error(`Invalid ${label}`);
  const encoded = Buffer.from(box, "base64");
  if (encoded.toString("base64") !== box) throw new Error(`${label} must be canonical base64`);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(encoded);
  const key = decodePublicKey(text);
  return { keyId: key.fingerprint, algorithm: "minisign-ed25519-blake2b512/1", publicKey: box };
}

/** Parse either a canonical base64 minisign box or raw 2-line minisign `.pub` text into a canonical base64 box. */
export function parseRootPublicKeyInput(raw: string, label: string = "root public key"): string {
  if (!raw || raw.length > MAX_PUBKEY_BYTES || raw.includes("\0")) {
    throw new Error(`Invalid ${label}`);
  }
  const trimmed = raw.replace(/\r?\n$/, "");
  if (!trimmed) throw new Error(`Invalid ${label}`);
  if (trimmed.startsWith("untrusted comment: ")) {
    const normalized = trimmed.replace(/\r\n/g, "\n");
    const lines = normalized.split("\n");
    if (lines.length !== 2) throw new Error(`Invalid ${label}`);
    decodePublicKey(normalized);
    const [comment, packet] = lines;
    const box = Buffer.from(`${comment}\n${packet}\n`, "utf8").toString("base64");
    decodeCanonicalMinisignPubkey(box, label);
    return box;
  }
  decodeCanonicalMinisignPubkey(trimmed, label);
  return trimmed;
}

export function readRootPublicKeyFile(filePath: string): string {
  const bytes = readBoundedRegularFile(filePath, "root public key file", MAX_PUBKEY_BYTES);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return parseRootPublicKeyInput(text, "root public key");
}

function readOptionalDefaultRootPublicKey(filePath: string): string | undefined {
  try {
    lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw error;
  }
  return readRootPublicKeyFile(filePath);
}

export function parseUpdateTrustRootArgs(argv: readonly string[]): ParsedUpdateTrustRootArgs {
  let check = false;
  let rootPublicKey: string | undefined;
  let rootPublicKeyFile: string | undefined;

  const consumeValue = (flag: string, inline: string | undefined, index: number): { value: string; nextIndex: number } => {
    if (inline !== undefined) {
      if (!inline) throw new Error(`${flag} requires a non-empty value\n${USAGE}`);
      return { value: inline, nextIndex: index };
    }
    const next = argv[index + 1];
    if (next === undefined || !next || next.startsWith("--")) {
      throw new Error(`${flag} requires a value\n${USAGE}`);
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--check") {
      if (check) throw new Error(USAGE);
      check = true;
      continue;
    }
    if (arg === "--root-public-key" || arg.startsWith("--root-public-key=")) {
      if (rootPublicKey !== undefined) throw new Error(USAGE);
      const inline = arg.startsWith("--root-public-key=") ? arg.slice("--root-public-key=".length) : undefined;
      const consumed = consumeValue("--root-public-key", inline, i);
      rootPublicKey = consumed.value;
      i = consumed.nextIndex;
      continue;
    }
    if (arg === "--root-public-key-file" || arg.startsWith("--root-public-key-file=")) {
      if (rootPublicKeyFile !== undefined) throw new Error(USAGE);
      const inline = arg.startsWith("--root-public-key-file=") ? arg.slice("--root-public-key-file=".length) : undefined;
      const consumed = consumeValue("--root-public-key-file", inline, i);
      rootPublicKeyFile = consumed.value;
      i = consumed.nextIndex;
      continue;
    }
    throw new Error(USAGE);
  }

  if (rootPublicKey !== undefined && rootPublicKeyFile !== undefined) {
    throw new Error(`--root-public-key and --root-public-key-file are mutually exclusive\n${USAGE}`);
  }
  return { check, rootPublicKey, rootPublicKeyFile };
}

export function generateUpdateTrustRoot(config: unknown, options: GenerateUpdateTrustRootOptions = {}): string {
  const releaseBox = (config as { plugins?: { updater?: { pubkey?: unknown } } })?.plugins?.updater?.pubkey;
  const releaseEntry = decodeCanonicalMinisignPubkey(releaseBox, "pinned updater public key");
  const rootEntry = options.rootPublicKey !== undefined
    ? decodeCanonicalMinisignPubkey(options.rootPublicKey, "root public key")
    : releaseEntry;
  return `${JSON.stringify({
    schema: "epx.update.root/1",
    revision: 1,
    expiresAt: "2028-11-07T00:00:00Z",
    rootKeys: [rootEntry],
    rootThreshold: 1,
    releaseKeys: [{ ...releaseEntry, channels, roles }],
    releaseThreshold: 1,
    channels,
  }, null, 2)}\n`;
}

export function runGenerateUpdateTrustRootCli(
  argv: readonly string[],
  paths: UpdateTrustRootPaths = defaultUpdateTrustRootPaths(),
): RunUpdateTrustRootResult {
  const parsed = parseUpdateTrustRootArgs(argv);
  const configText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    readBoundedRegularFile(paths.configPath, "tauri config", MAX_CONFIG_BYTES),
  );
  const config = JSON.parse(configText) as unknown;
  const resolvedRootPublicKey = parsed.rootPublicKey !== undefined
    ? decodeCanonicalMinisignPubkey(parsed.rootPublicKey, "root public key").publicKey
    : parsed.rootPublicKeyFile !== undefined
      ? readRootPublicKeyFile(resolve(parsed.rootPublicKeyFile))
      : readOptionalDefaultRootPublicKey(paths.defaultRootPublicKeyFile);

  const expected = generateUpdateTrustRoot(
    config,
    resolvedRootPublicKey !== undefined ? { rootPublicKey: resolvedRootPublicKey } : {},
  );
  const parsedExpected = JSON.parse(expected) as {
    rootKeys: Array<{ keyId: string }>;
    releaseKeys: Array<{ keyId: string }>;
  };
  const separatedRootKey = parsedExpected.rootKeys[0]?.keyId !== parsedExpected.releaseKeys[0]?.keyId;
  const fingerprint = createHash("sha256").update(expected, "utf8").digest("hex");
  const outputs = [
    ...paths.rootOutputs.map((path) => ({ path, contents: expected })),
    {
      path: paths.anchorPath,
      contents: `// Generated by scripts/generate-update-trust-root.ts.\nexport const EMBEDDED_ROOT_SHA256 = "${fingerprint}";\n`,
    },
  ];

  if (parsed.check) {
    for (const output of outputs) {
      if (readFileSync(output.path, "utf8") !== output.contents) {
        throw new Error("Generated update trust root is out of date");
      }
    }
    const message = separatedRootKey
      ? "Generated update trust roots match the pinned offline root and updater public keys"
      : "Generated update trust roots match the pinned public key";
    return { mode: "check", fingerprint, separatedRootKey, message };
  }

  for (const output of outputs) {
    const temporary = `${output.path}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, output.contents, { flag: "wx" });
      renameSync(temporary, output.path);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // Best-effort cleanup of temp file.
      }
      throw error;
    }
  }
  return {
    mode: "write",
    fingerprint,
    separatedRootKey,
    message: separatedRootKey
      ? "Generated update trust roots with separate offline root public key"
      : "Generated update trust roots",
  };
}

function main(): void {
  const result = runGenerateUpdateTrustRootCli(process.argv.slice(2));
  process.stdout.write(`${result.message}\n`);
}

if (import.meta.main) main();
