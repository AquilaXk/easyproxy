import { useEffect, useRef, useState } from "react";
import { type Locale, type TFn } from "../i18n/shared";
import { uxT } from "../i18n/ux-overhaul-copy";
import { formatProviderDisplayName } from "../provider-icons";
import { formatTokens } from "../format-tokens";
import { statusCodeInfo } from "../status-codes";
import { IconArrowDown, IconArrowUp, IconCheck, IconCopy, IconX } from "../icons";
import { useCopyFeedback } from "../components/use-copy-feedback";
import { buildLogReplayCurl, playgroundSeedFromLog } from "../lib/log-export";
import type { PlaygroundSeed } from "../lib/playground-client";
import { ProtocolTracePanel } from "../components/protocols/ProtocolTracePanel";
import { StatusPill } from "../components/v2-logs/status-pill";
import { LogAttemptWaterfall } from "../components/LogAttemptWaterfall";
import { decodeRateLabelKeys } from "./logs-decode-rate";
import { failureAttributionLabels, failureDetailLabel, failureSummary, upstreamConditionLabel } from "./logs-failure-summary";
import { effectivePriorityLowerBound, estimateReasonsForBilling, formatCredits, formatEstimatedUsd, formatEstimatedUsdValue, formatUsdPrecise } from "./logs-cost-format";
import { cacheSplit } from "./logs-token-title";
import { ACCOUNT_LOG_LABEL_RE } from "../../../src/usage/telemetry-contract";
import { classifyRequestOutcome } from "../../../src/usage/request-outcome";
import { LogDetailTokenEfficiencyBar } from "../components/v2-logs/logs-telemetry-strip";
import { modalCardClickGuard } from "../components/ui-v2/modal-card-guard";
import {
  displayContextTokenTotal,
  effortLabel,
  estimateReasonKey,
  formatLogDateTime,
  formatTokPerSecond,
  metricReasonKey,
  outcomeKey,
  reasoningWireLabel,
  recoveryKindKey,
  servedModelLabel,
  verificationKey,
  type LogEntry,
} from "./logs-model";

function routeKindLabel(kind: string | undefined, localeCode: Locale): string {
  switch (kind) {
    case "explicit-provider": return uxT(localeCode, "logs.routeKind.explicitProvider");
    case "policy": return uxT(localeCode, "logs.routeKind.policy");
    case "combo": return uxT(localeCode, "logs.routeKind.combo");
    case "alias": return uxT(localeCode, "logs.routeKind.alias");
    case "default": return uxT(localeCode, "logs.routeKind.default");
    default: return kind ?? "–";
  }
}

function routeReasonLabel(reason: string | undefined, localeCode: Locale): string {
  if (!reason) return "";
  if (reason === "explicit-provider") return uxT(localeCode, "logs.routeReason.explicitProvider");
  return reason;
}

function useDesktopAuxPane(): boolean {
  const [desktop, setDesktop] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 1220px)").matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia("(min-width: 1220px)");
    const onChange = () => setDesktop(mq.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);
  return desktop;
}

function useModalDialog(open: boolean, modal: boolean, switchingRef: { current: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const isNativeModal = (() => {
      try { return typeof el.matches === "function" && el.matches(":modal"); } catch { return false; }
    })();
    if (open) {
      if (modal && !isNativeModal) {
        if (el.open && typeof el.close === "function") {
          switchingRef.current = true;
          el.close();
          switchingRef.current = false;
        }
        if (typeof el.showModal === "function") el.showModal();
        else el.setAttribute("open", "");
      } else if (!modal && (!el.open || isNativeModal)) {
        if (el.open && typeof el.close === "function") {
          switchingRef.current = true;
          el.close();
          switchingRef.current = false;
        }
        if (typeof el.show === "function") el.show();
        else el.setAttribute("open", "");
      }
    } else if (el.open) {
      if (typeof el.close === "function") el.close();
      else el.removeAttribute("open");
    }
  }, [open, modal, switchingRef]);
  return ref;
}

export function LogDetailDialog({
  apiBase, detail, detailInfo, localeCode, localeTag, serverTimeZone, t, hasPrev, hasNext, onStep, onClose, onFilterConversation, onFilterModel, onReplayInPlayground,
}: {
  apiBase: string;
  detail: LogEntry;
  detailInfo: ReturnType<typeof statusCodeInfo> | null;
  localeCode: Locale;
  localeTag?: string;
  serverTimeZone?: string;
  t: TFn;
  hasPrev?: boolean;
  hasNext?: boolean;
  onStep?: (delta: -1 | 1) => void;
  onClose: () => void;
  onFilterConversation?: (conversationId: string) => void;
  onFilterModel?: (model: string) => void;
  onReplayInPlayground?: (seed: PlaygroundSeed) => void;
}) {
  const desktopAuxPane = useDesktopAuxPane();
  const modal = !desktopAuxPane;
  const switchingRef = useRef(false);
  const dialogRef = useModalDialog(true, modal, switchingRef);
  const [copied, setCopied] = useState(false);
  const jsonCopy = useCopyFeedback<"json">();
  const jsonCopyOutcome = jsonCopy.outcomeFor("json");
  const curlCopy = useCopyFeedback<"curl">();
  const curlCopyOutcome = curlCopy.outcomeFor("curl");
  const filterModelTarget = detail.model || detail.resolvedModel || detail.servedModel || "";

  useEffect(() => {
    const onWindowKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (typeof document !== "undefined" && document.querySelectorAll("dialog[open]").length > 1) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "Escape") { e.preventDefault(); onClose(); }
      else if (e.key === "[" && onStep) { e.preventDefault(); if (hasPrev) onStep(-1); }
      else if (e.key === "]" && onStep) { e.preventDefault(); if (hasNext) onStep(1); }
    };
    window.addEventListener("keydown", onWindowKey);
    return () => window.removeEventListener("keydown", onWindowKey);
  }, [hasNext, hasPrev, onClose, onStep]);
  const tokenSplit = cacheSplit(detail);
  const cost = detail.displayMetrics?.cost;
  const unavailableCredit = cost?.kind === "unavailable" && cost.reason === "credit_cost_unrepresentable";
  const decodeRate = detail.displayMetrics?.decodeTokPerSecond;
  const decodeRateLabels = decodeRateLabelKeys(decodeRate?.kind === "value" ? decodeRate : {});
  const reasoningWire = reasoningWireLabel(detail);
  const detailFailure = failureAttributionLabels(detail, t);
  const detailUpstreamReason = upstreamConditionLabel(detail.upstreamCondition, t);
  const summary = failureSummary(detail, detailInfo, t);
  // A row seeded by an older build or served by an older proxy can still carry token-price
  // reasons beside a credit basis. Filter them at the one place that renders them, so the list
  // never contradicts the basis printed above it.
  const billedReasons = cost?.kind === "value"
    ? estimateReasonsForBilling(cost.estimateReasons, cost.estimate)
    : [];

  const copyRequestId = async () => {
    if (!detail.requestId) return;
    try {
      await navigator.clipboard.writeText(detail.requestId);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      // copy failure must not break the dialog
    }
  };

  return (
    <dialog
      ref={dialogRef}
      {...(modal ? ({ closedby: "any" } as Record<string, string>) : {})}
      className="modal-overlay log-detail-drawer"
      aria-labelledby="log-detail-title"
      onCancel={e => { e.preventDefault(); onClose(); }}
      onClose={() => { if (!switchingRef.current) onClose(); }}
    >
      <button type="button" className="modal-backdrop-dismiss" aria-label={t("common.close")} tabIndex={-1} onClick={onClose} />
      <div className="modal-card log-detail-card" {...modalCardClickGuard} role="document">
        <div className="modal-head">
          <h3 id="log-detail-title" className="flex min-w-0 flex-wrap items-center gap-2.5">
            <StatusPill status={detail.status} outcome={classifyRequestOutcome(detail)} label={t(outcomeKey(detail))} announce={false} className="h-6 text-[13px]" />
            {summary.label && <span className="logs-detail-info m-0">{summary.label}</span>}
          </h3>
          <div className="flex shrink-0 items-center gap-1">
            {onStep && (
              <>
                <button type="button" className="btn btn-ghost btn-sm" disabled={!hasPrev} onClick={() => onStep(-1)} aria-label={t("logs.detail.prevRequest")} title={`${t("logs.detail.prevRequest")} ([)`}>
                  <IconArrowUp />
                </button>
                <button type="button" className="btn btn-ghost btn-sm" disabled={!hasNext} onClick={() => onStep(1)} aria-label={t("logs.detail.nextRequest")} title={`${t("logs.detail.nextRequest")} (])`}>
                  <IconArrowDown />
                </button>
              </>
            )}
            <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label={t("common.close")}><IconX /></button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 border-0 border-b border-solid border-line bg-inset/40 px-4 py-2">
          {onReplayInPlayground && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                const seed = playgroundSeedFromLog(detail);
                onClose();
                onReplayInPlayground(seed);
              }}
            >
              {uxT(localeCode, "logs.replayPlayground")}
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => curlCopy.copy(buildLogReplayCurl(detail, apiBase), "curl")}
          >
            {curlCopyOutcome === "copied"
              ? uxT(localeCode, "playground.copied")
              : curlCopyOutcome === "unavailable"
                ? uxT(localeCode, "playground.copyFailed")
                : uxT(localeCode, "logs.copyCurl")}
          </button>
          {onFilterModel && filterModelTarget && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => onFilterModel(filterModelTarget)}
            >
              {uxT(localeCode, "logs.filterModel")}
            </button>
          )}
        </div>
        {summary.description && <p className="modal-desc">{summary.description}</p>}

        <section className="log-detail-section" aria-labelledby="log-detail-basic">
          <h4 id="log-detail-basic" className="log-detail-section-title">{t("logs.detail.section.basic")}</h4>
          <div className="log-detail-grid">
            <span className="muted">{t("logs.col.time")}</span><span className="mono">{formatLogDateTime(detail.timestamp, localeTag, serverTimeZone)}</span>
            <span className="muted">{t("logs.detail.outcome.label")}</span>
            <span>{t(outcomeKey(detail))}</span>
            {detailFailure.cause && (
              <>
                <span className="muted">{t("logs.detail.cause.label")}</span>
                <span>
                  {detailFailure.cause}
                  {detailFailure.stage && ` (${t("logs.detail.stage.label")}: ${detailFailure.stage})`}
                </span>
              </>
            )}
            {detailFailure.resend && (
              <>
                <span className="muted">{t("logs.detail.resend.label")}</span>
                <span>{detailFailure.resend}</span>
              </>
            )}
            <span className="muted">{t("logs.detail.sends.label")}</span>
            <span className={summary.sends === undefined ? "text-fg-muted" : "mono"}>
              {summary.sends === undefined ? t("logs.detail.sends.unavailable") : summary.sends}
              {summary.unresolved !== undefined && summary.unresolved > 0
                && ` (${t("logs.detail.sends.unresolved")}: ${summary.unresolved})`}
            </span>
            {summary.retries !== undefined && <>
              <span className="muted">{t("logs.detail.retries.label")}</span>
              <span className="mono">{summary.retries}</span>
            </>}
            <span className="muted">{t("logs.col.request")}</span>
            <span className="log-detail-request-row">
              <span className="mono log-detail-break">{detail.requestId ?? "\u2014"}</span>
              {detail.requestId && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copyRequestId()}>
                  {t(copied ? "logs.detail.copied" : "logs.detail.copyRequestId")}
                </button>
              )}
            </span>
            {detail.conversationId && (
              <>
                <span className="muted">{t("logs.detail.conversation")}</span>
                <span className="log-detail-request-row">
                  <span className="mono log-detail-break">{detail.conversationId}</span>
                  {onFilterConversation && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => onFilterConversation(detail.conversationId!)}
                    >
                      {t("logs.filter.conversation.apply")}
                    </button>
                  )}
                </span>
              </>
            )}
            <span className="muted">{t("logs.col.model")}</span><span className="mono">{servedModelLabel(detail)}</span>
            <span className="muted">{t("logs.col.provider")}</span><span>{formatProviderDisplayName(detail.provider, t)}</span>
            {(detail.requestedEffort || detail.effectiveEffort) && (
              <><span className="muted">{t("logs.col.effort")}</span><span className="mono">{effortLabel(detail)}{reasoningWire ? ` (${reasoningWire})` : ""}</span></>
            )}
            {detail.errorCode && (<><span className="muted">{t("logs.col.error")}</span><span className="mono">{detail.errorCode}</span></>)}
            {detailUpstreamReason && detailUpstreamReason !== detailFailure.cause && (<><span className="muted">{t("logs.col.upstreamReason")}</span><span>{detailUpstreamReason}</span></>)}
            {failureDetailLabel(detail.failureDetail, t) && (<><span className="muted">{t("logs.col.failureDetail")}</span><span>{failureDetailLabel(detail.failureDetail, t)}</span></>)}
          </div>
        </section>

        <section className="log-detail-section" aria-labelledby="log-detail-usage">
          <h4 id="log-detail-usage" className="log-detail-section-title">{t("logs.detail.section.usage")}</h4>
          <LogDetailTokenEfficiencyBar
            usage={detail.usage}
            tokenSplit={tokenSplit}
            netCacheSavingsUsd={cost?.kind === "value" ? cost.estimate.netCacheSavingsUsd : undefined}
            locale={localeCode}
          />
          <div className="log-detail-grid">
            <span className="muted">{t("logs.tokens.input")}</span><span className="mono">{detail.usage ? formatTokens(detail.usage.inputTokens, localeCode) : "\u2014"}</span>
            <span className="muted">{t("logs.tokens.output")}</span><span className="mono">{detail.usage ? formatTokens(detail.usage.outputTokens, localeCode) : "\u2014"}</span>
            <span className="muted">{t("logs.tokens.cacheRead")}</span><span className="mono">{tokenSplit.read !== undefined ? formatTokens(tokenSplit.read, localeCode) : "\u2014"}</span>
            <span className="muted">{t("logs.tokens.cacheWrite")}</span><span className="mono">{tokenSplit.write !== undefined ? formatTokens(tokenSplit.write, localeCode) : "\u2014"}</span>
            <span className="muted">{t("logs.tokens.reasoning")}</span><span className="mono">{detail.usage?.reasoningOutputTokens !== undefined ? formatTokens(detail.usage.reasoningOutputTokens, localeCode) : "\u2014"}</span>
            <span className="muted">{t("logs.detail.totalTokens")}</span><span className="mono">{displayContextTokenTotal(detail) !== undefined ? formatTokens(displayContextTokenTotal(detail)!, localeCode) : "\u2014"}</span>
            {detail.usage?.contextTotalTokens !== undefined && (
              <>
                <span className="muted">{t("logs.tokens.contextTotal")}</span>
                <span className="mono">{formatTokens(detail.usage.contextTotalTokens, localeCode)}</span>
              </>
            )}
          </div>
          {detail.usageStatus === "estimated" && (
            <p className="log-detail-notes-line muted">{t("logs.tokens.estimatedNote")}</p>
          )}
        </section>

        <section className="log-detail-section" aria-labelledby="log-detail-route">
          <h4 id="log-detail-route" className="log-detail-section-title">{t("logs.detail.route.section")}</h4>
          {detail.routeDecision ? (
            <div className="log-detail-grid">
              <span className="muted">{t("logs.detail.route.kind")}</span><span>{routeKindLabel(detail.routeDecision.routeKind, localeCode)}</span>
              {detail.routeDecision.profile?.id && (
                <><span className="muted">{t("logs.detail.route.profile")}</span>
                  <span className="mono">{detail.routeDecision.profile.id} ({detail.routeDecision.profile.revision})</span></>
              )}
              {detail.routeDecision.selected?.provider && (
                <><span className="muted">{t("logs.detail.route.selected")}</span>
                  <span className="mono">
                    {detail.routeDecision.selected.provider}/{detail.routeDecision.selected.model}
                    {detail.routeDecision.selected.reason ? ` — ${routeReasonLabel(detail.routeDecision.selected.reason, localeCode)}` : ""}
                  </span></>
              )}
              <span className="muted">{t("logs.detail.route.candidates")}</span>
              <span className="mono">
                {(detail.routeDecision.candidates ?? []).map(candidate => {
                  const provider = typeof candidate.provider === "string" && candidate.provider.length > 0
                    ? candidate.provider
                    : "–";
                  const model = typeof candidate.model === "string" && candidate.model.length > 0
                    ? candidate.model
                    : "–";
                  const mark = candidate.eligible === true
                    ? " ✓"
                    : candidate.eligible === false
                      ? " ✗"
                      : " ?";
                  return `${provider}/${model}${mark}`;
                }).join("  ") || "–"}
              </span>
            </div>
          ) : (
            <p className="log-detail-notes-line muted">{t("logs.detail.route.unknown")}</p>
          )}
        </section>

        <ProtocolTracePanel trace={detail.protocolTrace} t={t} />

        <section className="log-detail-section" aria-labelledby="log-detail-performance">
          <h4 id="log-detail-performance" className="log-detail-section-title">{t("logs.detail.section.performance")}</h4>
          <div className="log-detail-grid log-detail-performance-grid">
            <span className="muted">{t("logs.col.duration")}</span><span className="mono">{detail.durationMs}ms</span>
            <span className="muted">{t("logs.detail.endToEndTokPerSec")}</span><span className="mono">{formatTokPerSecond(detail.displayMetrics?.tokPerSecond, localeTag)}</span>
            {decodeRate?.kind === "value" && (
              <>
                <span className="muted" title={t(decodeRateLabels.hint)}>{t(decodeRateLabels.detail)}</span><span className="mono">{formatTokPerSecond(decodeRate, localeTag)}</span>
                <span className="logs-decode-basis-hint muted text-caption">{t(decodeRateLabels.hint)}</span>
              </>
            )}
            {detail.firstOutputMs !== undefined && (
              <><span className="muted">{t("logs.detail.ttft")}</span><span className="mono">{detail.firstOutputMs}ms</span></>
            )}
          </div>
          {detail.displayMetrics?.tokPerSecond.kind === "unavailable" && (
            <p className="log-detail-notes-line muted">{t(metricReasonKey(detail.displayMetrics.tokPerSecond.reason))}</p>
          )}
          {detail.displayMetrics?.decodeTokPerSecond?.kind === "unavailable" && (
            <p className="log-detail-notes-line muted">
              {t("logs.detail.decodeTokPerSec")}: {t(metricReasonKey(detail.displayMetrics.decodeTokPerSecond.reason))}
            </p>
          )}
        </section>

        <section className="log-detail-section" aria-labelledby="log-detail-cost">
          <h4 id="log-detail-cost" className="log-detail-section-title">{
            // A credit-priced or mixed total is not a list-price equivalent, and a heading that
            // says it is would contradict the basis printed under it.
            (cost?.kind === "value" && cost.estimate.billing) || unavailableCredit
              ? t("logs.detail.section.costBilled")
              : t("logs.detail.section.cost")
          }</h4>
          <p className="log-detail-notes-line muted">{t("usage.cost.disclaimer")}</p>
          {cost?.kind === "value" ? (
            <>
              <div className="log-detail-grid">
                <span className="muted">
                  {cost.estimate.billing?.source === "provider-credits"
                    ? t("logs.detail.creditTotal")
                    : cost.estimate.billing?.source === "mixed"
                      ? t("logs.detail.mixedTotal")
                      : t("logs.detail.costTotal")}
                </span>
                <span className="mono">{formatEstimatedUsdValue(cost.estimate.cost.total, t, localeTag, effectivePriorityLowerBound(cost.estimate))}</span>
                {cost.estimate.billing?.source === "provider-credits" ? (
                  <>
                    <span className="muted">{t("logs.detail.creditBasis")}</span>
                    <span className="log-detail-credit-billing">
                      {t("logs.detail.creditCharge", {
                        credits: formatCredits(cost.estimate.billing.providerCredits, localeCode),
                        price: formatUsdPrecise(cost.estimate.billing.creditPriceUsd),
                      })}
                    </span>
                  </>
                ) : cost.estimate.billing?.source === "mixed" ? (
                  <>
                    <span className="muted">{t("logs.detail.creditBasis")}</span>
                    <span className="log-detail-credit-billing">{t("logs.detail.creditMixed")}</span>
                  </>
                ) : (
                  <>
                    <span className="muted">{t("logs.tokens.input")}</span><span className="mono">{formatEstimatedUsdValue(cost.estimate.cost.input, t, localeTag, effectivePriorityLowerBound(cost.estimate))}</span>
                    <span className="muted">{t("logs.tokens.cacheRead")}</span><span className="mono">{formatEstimatedUsdValue(cost.estimate.cost.cacheRead, t, localeTag, effectivePriorityLowerBound(cost.estimate))}</span>
                    <span className="muted">{t("logs.tokens.cacheWrite")}</span><span className="mono">{formatEstimatedUsdValue(cost.estimate.cost.cacheWrite, t, localeTag, effectivePriorityLowerBound(cost.estimate))}</span>
                    <span className="muted">{t("logs.tokens.output")}</span><span className="mono">{formatEstimatedUsdValue(cost.estimate.cost.output, t, localeTag, effectivePriorityLowerBound(cost.estimate))}</span>
                  </>
                )}
                {/* Token price provenance belongs to the amount that price produced. A credit
                    charge is `credits x price`, and the token key is still resolved on the way
                    in only to decide whether the row falls back to it — printing it here named a
                    rate the total never used. The per-attempt table below still names each
                    token-priced leg's own key. */}
                {cost.estimate.price && !cost.estimate.billing && (
                  <>
                    <span className="muted">{t("logs.detail.matchedKey")}</span>
                    <span className="mono log-detail-break">{cost.estimate.price.jawcodeProvider ?? cost.estimate.price.provider}/{cost.estimate.price.modelId}</span>
                    <span className="muted">{t("logs.detail.priceSource")}</span>
                    <span>{t(`logs.detail.source.${cost.estimate.price.source}`)} · {t(verificationKey(cost.estimate.price.status))}</span>
                  </>
                )}
              </div>
              {billedReasons.length > 0 && (
                <ul className="log-detail-notes">
                  {billedReasons.map(reason => <li key={reason}>{t(estimateReasonKey(reason))}</li>)}
                </ul>
              )}
            </>
          ) : cost?.kind === "partial" ? (
            <div className="log-detail-grid">
              <span className="muted">{t("logs.detail.costSubtotal")}</span>
              <span className="mono">{formatEstimatedUsdValue(cost.subtotalUsd, t, localeTag)}</span>
              <span className="muted">{t("logs.detail.unavailableReason")}</span>
              <span>{t("logs.cost.partialMissing", { count: cost.unpricedAttempts })}</span>
            </div>
          ) : (
            <div className="log-detail-grid">
              <span className="muted">{t(unavailableCredit ? "logs.detail.section.costBilled" : "logs.detail.costTotal")}</span>
              <span className="mono font-sans text-fg-muted">{t("logs.cost.unavailable")}</span>
              <span className="muted">{t("logs.detail.unavailableReason")}</span>
              <span>{cost?.kind === "unavailable" ? t(metricReasonKey(cost.reason)) : t("logs.detail.reason.usage_missing")}</span>
            </div>
          )}
        </section>

        {detail.attempts?.length ? (
          <section className="log-detail-section" aria-labelledby="log-detail-attempts">
            <h4 id="log-detail-attempts" className="log-detail-section-title">{t("logs.detail.section.attempts")}</h4>
            <p className="log-detail-notes-line muted">{t("logs.detail.attempt.e2eNote")}</p>
            <LogAttemptWaterfall
              attempts={detail.attempts}
              totalDurationMs={detail.durationMs}
              locale={localeCode}
              t={t}
            />
            <div className="log-detail-attempts-wrap">
              <table className="tbl log-detail-attempts">
                <thead><tr>
                  <th className="num">#</th>
                  <th>{t("logs.detail.attempt.target")}</th>
                  <th className="num">{t("logs.col.duration")}</th>
                  <th className="num" title={t("logs.detail.endToEndTokPerSec")}>{t("logs.col.tokPerSec")}</th>
                  <th className="num">{t("logs.col.estimatedCost")}</th>
                  <th>{t("logs.detail.attempt.reason")}</th>
                </tr></thead>
                <tbody>{detail.attempts.toSorted((a, b) => a.ordinal - b.ordinal).map(attempt => {
                  const attemptCost = attempt.displayMetrics?.cost;
                  const attemptBilling = attemptCost?.kind === "value" ? attemptCost.estimate.billing : undefined;
                  const decodeRate = attempt.displayMetrics?.decodeTokPerSecond;
                  const decodeRateLabels = decodeRateLabelKeys(decodeRate?.kind === "value" ? decodeRate : {});
                  const attemptReasoningWire = reasoningWireLabel(attempt);
                  // A credit-billed attempt has no token allocation, so its resolved token key
                  // explains nothing about the amount; only a token-priced leg names one.
                  const matched = attemptCost?.kind === "value" && !attemptCost.estimate.billing
                    ? attemptCost.estimate.price
                    : undefined;
                  const attemptFailure = failureAttributionLabels(attempt, t);
                  // The derived cause leads, because it is the one value in this row that says
                  // WHY in a vocabulary an operator can act on. `errorCode` stays behind it
                  // rather than being dropped: it is the exact wire code, which is what a bug
                  // report needs.
                  const recovery = attempt.recoveryKinds.map(kind => t(recoveryKindKey(kind))).join(", ");
                  const reason = attemptFailure.cause ?? attempt.errorCode
                    ?? (recovery || attemptCost?.kind !== "unavailable"
                      ? t("logs.detail.attempt.completed") : t(metricReasonKey(attemptCost.reason)));
                  return (
                    <tr key={`${attempt.ordinal}-${attempt.provider}-${attempt.model}`}>
                      <td className="num mono">{attempt.ordinal}</td>
                      <td>
                        <span>{formatProviderDisplayName(attempt.provider, t)}</span><br />
                        <span className="mono muted log-detail-break">{attempt.model}</span>
                        {typeof attempt.accountLogLabel === "string" && ACCOUNT_LOG_LABEL_RE.test(attempt.accountLogLabel) && (
                          <div className="muted text-caption log-detail-break">
                            {t("logs.detail.attempt.account")} <span className="mono">{attempt.accountLogLabel}</span>
                          </div>
                        )}
                        {(attempt.requestedEffort || attempt.effectiveEffort) && (
                          <>
                            <br />
                            <span className="mono muted text-caption log-detail-break">
                              {effortLabel(attempt)}{attemptReasoningWire ? ` (${attemptReasoningWire})` : ""}
                            </span>
                          </>
                        )}
                        {matched && (
                          <>
                            <br />
                            <span className="muted text-caption log-detail-break">
                              {matched.jawcodeProvider ?? matched.provider}/{matched.modelId} · {t(`logs.detail.source.${matched.source}`)} · {t(verificationKey(matched.status))}
                            </span>
                          </>
                        )}
                      </td>
                      <td className="num mono">{attempt.durationMs}ms</td>
                      <td className="num mono">
                        {formatTokPerSecond(attempt.displayMetrics?.tokPerSecond, localeTag)}
                        {/* #4038: the DTO already carries a per-attempt decode rate measured on
                            that attempt's own TTFT, so the attempt table stacks it the same way
                            the parent row and the list do. */}
                        {decodeRate?.kind === "value" && (
                          <span className="logs-stack-end logs-decode-rate muted" title={t(decodeRateLabels.detail)}>
                            <span>{formatTokPerSecond(decodeRate, localeTag)}</span>
                            <span className="text-caption">{t(decodeRateLabels.short)}</span>
                          </span>
                        )}
                      </td>
                      <td className="num mono">
                        {formatEstimatedUsd(attemptCost, t, localeTag)}
                        {attemptBilling?.source === "provider-credits" && (
                          <span className="logs-stack-end muted text-caption">
                            {t("logs.detail.creditCharge", {
                              credits: formatCredits(attemptBilling.providerCredits, localeCode),
                              price: formatUsdPrecise(attemptBilling.creditPriceUsd),
                            })}
                          </span>
                        )}
                      </td>
                      <td className="log-detail-break">
                        {attempt.status >= 100 && <><span className="mono">{attempt.status}</span>{" · "}</>}
                        {reason}
                        {recovery && <div className="muted text-caption">{recovery}</div>}
                      </td>
                    </tr>
                  );
                })}</tbody>
              </table>
            </div>
          </section>
        ) : null}

        <details className="log-detail-raw">
          <summary>{t("logs.detailRaw")}</summary>
          <div className="mt-2 flex items-center justify-end gap-2">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => jsonCopy.copy(JSON.stringify(detail, null, 2), "json")}
            >
              {jsonCopyOutcome === "copied" ? <IconCheck size={14} aria-hidden="true" /> : <IconCopy size={14} aria-hidden="true" />}
              <span>{uxT(localeCode, jsonCopyOutcome === "copied" ? "playground.copied" : "logs.copyJson")}</span>
            </button>
          </div>
          <pre className="log-detail-json">{JSON.stringify(detail, null, 2)}</pre>
        </details>
      </div>
    </dialog>
  );
}
