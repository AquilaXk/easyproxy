import type { TKey } from "./en";
import type { Locale } from "./locale-meta";
import { catalogValue } from "./runtime-catalogs";
import type { uxOverhaulCopyEn } from "./slices/en";

type StripUxPrefix<K extends string> = K extends `ux.${infer Rest}` ? Rest : never;
export type UxCopyKey = StripUxPrefix<keyof typeof uxOverhaulCopyEn>;

export function uxT(locale: Locale, key: UxCopyKey, vars?: Record<string, string | number>): string {
  const sliceKey = `ux.${key}` as TKey;
  const template = catalogValue(locale, sliceKey);
  if (!vars) return template;
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (_, k: string) => String(vars[k] ?? ""));
}
