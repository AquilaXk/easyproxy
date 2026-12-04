import type { EpxProviderConfig } from "../types";
import { markEgressTransparentExecutor, providerEgressSendInit } from "./provider-egress";
import { configuredOutboundFetch, type ProxyCapableRequestInit } from "./proxy-env";

const defaultEgressOutboundFetch: typeof globalThis.fetch = markEgressTransparentExecutor(
  Object.assign(
    (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => configuredOutboundFetch(input, init),
    { preconnect: globalThis.fetch.preconnect?.bind(globalThis.fetch) },
  ) as typeof globalThis.fetch,
);

/**
 * Shared provider egress transport for auxiliary and OAuth paths outside the main adapter turn loop.
 * Resolves `proxy`/`noProxy` and forces manual redirects.
 */
export function providerEgressFetch(
  providerName: string,
  provider: Pick<EpxProviderConfig, "proxy" | "noProxy">,
  baseFetch: typeof globalThis.fetch = defaultEgressOutboundFetch,
): typeof globalThis.fetch {
  const execute = (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> => {
    const egressInit = providerEgressSendInit({ providerName, provider }, baseFetch, input);
    const nextInit: ProxyCapableRequestInit = {
      ...(init ?? {}),
      ...egressInit,
      redirect: init?.redirect ?? "manual",
    };
    return baseFetch(input, nextInit);
  };
  return Object.assign(execute, { preconnect: baseFetch.preconnect?.bind(baseFetch) }) as typeof globalThis.fetch;
}
