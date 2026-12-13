import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CORE_IMPORT_RE = /^@import\s+"(\.\/styles\/core-[^"]+\.css)";\s*$/gm;

/**
 * Reads `gui/src/styles.css` with its split `@import "./styles/core-*.css"` chunks
 * inlined in exact cascade order, matching the stylesheet Vite bundles for the app.
 */
export function readCoreStylesCss(): string {
  const stylesPath = fileURLToPath(new URL("../../src/styles.css", import.meta.url));
  const dir = dirname(stylesPath);
  const entry = readFileSync(stylesPath, "utf8");
  return entry.replace(CORE_IMPORT_RE, (_match, rel: string) => readFileSync(join(dir, rel), "utf8"));
}
