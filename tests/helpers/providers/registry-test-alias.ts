import { PROVIDER_REGISTRY } from "../../../src/providers/registry";

/**
 * No shipped registry entry declares a compact provider alias right now, so the alias machinery
 * (router fallback, reserved-name checks, catalog labels) is exercised by lending one to an
 * existing entry for the length of a suite. Call the returned function to take it back.
 */
export function lendRegistryAlias(providerId: string, alias: string): () => void {
  const entry = PROVIDER_REGISTRY.find(row => row.id === providerId);
  if (!entry) throw new Error(`registry entry missing: ${providerId}`);
  const previous = entry.alias;
  entry.alias = alias;
  return () => {
    if (previous === undefined) delete entry.alias;
    else entry.alias = previous;
  };
}
