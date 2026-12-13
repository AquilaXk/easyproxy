import {
  DEFAULT_MODELS_DEV_API_URL,
  loadSyncedPricingCache,
  pricingOverlayCachePath,
  syncPricingOverlayCache,
} from "../usage/pricing-sync";

function takeStringOption(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  const val = args[idx + 1];
  if (!val || val.startsWith("--")) return undefined;
  return val.trim();
}

export async function runPricingCommand(rawArgs: string[]): Promise<number> {
  const args = [...rawArgs];
  const json = args.includes("--json");
  const filtered = args.filter(a => a !== "--json");
  const sub = filtered[0];

  if (!sub || sub === "--help" || sub === "-h") {
    console.log("Usage: epx pricing <sync|status> [--url <models.dev api.json>] [--json]");
    return 0;
  }

  if (sub === "status") {
    const path = pricingOverlayCachePath();
    const doc = loadSyncedPricingCache();
    const payload = doc
      ? { synced: true, path, source: doc.source, license: doc.license, syncedAt: doc.syncedAt, modelCount: doc.modelCount }
      : { synced: false, path, source: "models.dev", modelCount: 0 };
    if (json) {
      console.log(JSON.stringify(payload, null, 2));
    } else if (doc) {
      console.log(`Pricing overlay cache: ${doc.modelCount} models (${doc.source}, synced ${doc.syncedAt}) at ${path}`);
    } else {
      console.log(`Pricing overlay cache: not synced (${path}). Run \`epx pricing sync\`.`);
    }
    return 0;
  }

  if (sub === "sync") {
    const rest = filtered.slice(1);
    const customUrl = takeStringOption(rest, "--url");
    const allowPrivateNetwork = rest.includes("--allow-private-network");
    try {
      const result = await syncPricingOverlayCache({
        url: customUrl || DEFAULT_MODELS_DEV_API_URL,
        allowPrivateNetwork,
      });
      const out = {
        ok: true,
        path: result.path,
        source: result.document.source,
        sourceUrl: result.document.sourceUrl,
        license: result.document.license,
        syncedAt: result.document.syncedAt,
        modelCount: result.document.modelCount,
      };
      if (json) {
        console.log(JSON.stringify(out, null, 2));
      } else {
        console.log(`Synced ${result.document.modelCount} model prices from ${result.document.sourceUrl} -> ${result.path}`);
      }
      return 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (json) {
        console.log(JSON.stringify({ ok: false, error: message }, null, 2));
      } else {
        console.error(`Pricing sync failed: ${message}`);
      }
      return 1;
    }
  }

  console.error(`Unknown pricing subcommand: ${sub}. Expected sync or status.`);
  return 1;
}
