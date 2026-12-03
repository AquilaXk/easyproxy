/**
 * Grok reset-coupon badge and redemption dialog for xAI OAuth account rows.
 *
 * The dialog is deliberately conservative about the one irreversible thing it
 * does. It always names the coupon it is spending, it holds one client-minted
 * operation id per confirmation. Unconfirmed delivery stops posting and keeps
 * that attempt in the account controller across modal close/reopen.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { isGrokResetCouponActiveAt } from "../../../../src/grok/reset-coupon-order";
import { parseStrictTimestampMs } from "../../../../src/lib/strict-timestamp";
import { useI18n, type Locale, type TFn, type TKey } from "../../i18n/shared";
import { IconAlert, IconTicket } from "../../icons";
import { daysUntil, formatCreditDate, formatCreditDateTime } from "../codex-account-pool-utils";
import type { GrokCouponEntry, GrokResetCoupon, GrokResetCouponController } from "../../hooks/useGrokResetCoupons";
import { modalCardClickGuard } from "../ui-v2/modal-card-guard";

function couponsOf(entry: GrokCouponEntry | undefined): GrokResetCoupon[] {
  return entry?.status === "ready" ? entry.coupons : [];
}

function newOperationId(): string | undefined {
  const api = globalThis.crypto;
  if (api && typeof api.randomUUID === "function") return api.randomUUID();
  if (api && typeof api.getRandomValues === "function") {
    const bytes = api.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
  }
  // Without an id the journal cannot recognise a repeat, so the dialog refuses
  // rather than letting the route mint a fresh id per attempt.
  return undefined;
}

const FAILURE_KEYS: Record<string, TKey> = {
  auth_failed: "grokCoupon.authFailed",
  no_account: "grokCoupon.noAccount",
  no_coupons_available: "grokCoupon.noneAvailable",
  coupon_unavailable: "grokCoupon.couponUnavailable",
  operation_id_owned_by_another_account: "grokCoupon.identityMismatch",
  capacity: "grokCoupon.capacity",
  unavailable: "grokCoupon.capacity",
  network: "grokCoupon.networkError",
  redeem_failed: "grokCoupon.redeemFailed",
};

/** Ticket badge on an xAI account row. Muted at zero, amber when redeemable. */
export function GrokCouponBadge({ entry, onClick, t }: {
  entry: GrokCouponEntry | undefined;
  onClick: () => void;
  t: TFn;
}) {
  if (entry === undefined || entry.status === "loading") {
    // Reserve the width so the row does not shift when the count lands. Same
    // aria-hidden placeholder the Codex ticket badge uses.
    return (
      <span className="badge badge-muted codex-ticket-badge-slot" aria-hidden="true">
        <IconTicket width={12} />0
      </span>
    );
  }
  const count = entry.status === "ready" ? entry.coupons.length : null;
  const label = count === null
    ? t("grokCoupon.badgeErrorAria")
    : t("grokCoupon.badgeAria", { count: String(count) });
  return (
    <button
      type="button"
      className={`badge ${count ? "badge-amber" : "badge-muted"} badge-clickable`}
      data-grok-coupon-badge={count === null ? "error" : String(count)}
      onClick={event => { event.stopPropagation(); onClick(); }}
      aria-label={label}
      title={label}
    >
      <IconTicket width={12} />
      {count === null ? <IconAlert width={11} /> : count}
    </button>
  );
}

function validTime(iso: string): string | null {
  return iso !== "" && Number.isFinite(parseStrictTimestampMs(iso)) ? iso : null;
}

function isCouponActiveNow(coupon: GrokResetCoupon): boolean {
  return isGrokResetCouponActiveAt(coupon, Date.now());
}

function keyedCoupons(coupons: readonly GrokResetCoupon[]): Array<{ coupon: GrokResetCoupon; position: number; key: string }> {
  const seen = new Map<string, number>();
  return coupons.map((coupon, position) => {
    const base = JSON.stringify([coupon.tokenId, coupon.validityStart, coupon.validityEnd]);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { coupon, position, key: count === 1 ? base : `${base}#${count}` };
  });
}

function GrokCouponItem({ coupon, index, isNext, locale, t }: {
  coupon: GrokResetCoupon;
  index: number;
  isNext: boolean;
  locale: Locale;
  t: TFn;
}) {
  const validityStart = validTime(coupon.validityStart);
  const validityEnd = validTime(coupon.validityEnd);
  const days = validityEnd ? daysUntil(validityEnd) : null;
  return (
    <div className={`credit-item${isNext ? " credit-next" : ""}`}>
      <div className="credit-item-head">
        <IconTicket width={13} />
        <span className="credit-item-label">
          {isNext ? t("grokCoupon.couponNext") : t("grokCoupon.couponLabel", { n: String(index + 1) })}
        </span>
        {isNext && (
          <span className="badge badge-amber text-micro" style={{ padding: "1px 6px" }}>
            {t("grokCoupon.couponNextBadge")}
          </span>
        )}
      </div>
      <div className="credit-item-dates">
        {validityStart && <span>{t("grokCoupon.validFrom", { date: formatCreditDate(validityStart, locale) })}</span>}
        {validityEnd && days !== null && (
          <span className={days <= 7 ? "credit-urgent" : ""}>
            {t("grokCoupon.expires", { date: formatCreditDateTime(validityEnd, locale), days: String(days) })}
          </span>
        )}
      </div>
    </div>
  );
}

type Outcome = { tone: "ok" | "warn"; key: TKey };
type ConfirmTarget = { tokenId: string; validityEnd: string; operationId?: string };

export function GrokResetCouponModal({ accountId, accountLabel, entry, controller, onClose }: {
  accountId: string;
  accountLabel: string;
  entry: GrokCouponEntry | undefined;
  controller: GrokResetCouponController;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const redeemRef = useRef<HTMLButtonElement>(null);
  const [confirmTarget, setConfirmTarget] = useState<ConfirmTarget | null>(null);
  const [redeeming, setRedeeming] = useState(false);
  const [checking, setChecking] = useState(false);
  /** The controller clears this hold when the original request definitively completes. */
  const unknown = controller.uncertain[accountId];
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const mountSeqRef = useRef(0);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  // Re-read on open so coupons that expired, activated, or were redeemed elsewhere
  // cannot be spent from a stale row snapshot. Keep the current view mounted while
  // blocking redemption until the fresh read resolves.
  const { refresh } = controller;
  const [opening, setOpening] = useState(true);
  useEffect(() => {
    let live = true;
    const seq = ++mountSeqRef.current;
    void refresh(accountId, { keepSnapshot: true })
      .catch(() => undefined)
      .finally(() => { if (live) setOpening(false); });
    return () => {
      live = false;
      if (mountSeqRef.current === seq) mountSeqRef.current += 1;
    };
  }, [accountId, refresh]);

  useEffect(() => {
    if (confirmTarget) redeemRef.current?.focus();
  }, [confirmTarget]);

  const handleCancel = useCallback((event: React.SyntheticEvent) => {
    event.preventDefault();
    onClose();
  }, [onClose]);

  const coupons = couponsOf(entry);
  const next = coupons[0];

  // A background refresh may drop, expire, or reorder the coupon being confirmed.
  // Return to the list instead of confirming one coupon while spending another.
  const confirmStale = confirmTarget !== null && !redeeming && !unknown
    && (entry?.status === "error"
      || (entry?.status === "ready"
        && (next?.tokenId !== confirmTarget.tokenId || next?.validityEnd !== confirmTarget.validityEnd)));
  if (confirmStale) {
    setConfirmTarget(null);
    if (entry?.status === "ready") {
      setOutcome({
        tone: "warn",
        key: coupons.length > 0 ? "grokCoupon.couponChanged" : "grokCoupon.noneAvailable",
      });
    } else {
      setOutcome(null);
    }
  }

  const startConfirm = () => {
    if (opening || unknown) return;
    if (!next?.tokenId) {
      setOutcome({ tone: "warn", key: "grokCoupon.noneAvailable" });
      return;
    }
    if (!isCouponActiveNow(next)) {
      setOutcome({ tone: "warn", key: "grokCoupon.couponUnavailable" });
      void controller.refresh(accountId, { keepSnapshot: true });
      return;
    }
    const id = newOperationId();
    if (!id) {
      setOutcome({ tone: "warn", key: "grokCoupon.noOperationId" });
      return;
    }
    setOutcome(null);
    setConfirmTarget({ tokenId: next.tokenId, validityEnd: next.validityEnd, operationId: id });
  };

  const redeem = async () => {
    if (redeeming || unknown || !confirmTarget) return;
    const seq = mountSeqRef.current;
    const { tokenId, operationId } = confirmTarget;
    if (!tokenId) {
      setOutcome({ tone: "warn", key: "grokCoupon.noneAvailable" });
      return;
    }
    if (!operationId) {
      setOutcome({ tone: "warn", key: "grokCoupon.noOperationId" });
      return;
    }
    setRedeeming(true);
    try {
      const result = await controller.redeem(accountId, { tokenId, operationId });
      if (mountSeqRef.current !== seq) return;
      if (result.ok) {
        setConfirmTarget(null);
        setOutcome({ tone: "ok", key: result.replayed ? "grokCoupon.redeemReplayed" : "grokCoupon.redeemSuccess" });
        return;
      }
      if (result.uncertain || result.code === "aborted") {
        // Outcome unknown: drop confirmation view and let the user re-read.
        setConfirmTarget(null);
        setOutcome(null);
        void controller.refresh(accountId);
        return;
      }
      if (result.code === "coupon_unavailable" || result.code === "no_coupons_available") {
        setConfirmTarget(null);
        setOutcome({
          tone: "warn",
          key: FAILURE_KEYS[result.code] ?? "grokCoupon.couponUnavailable",
        });
        void controller.refresh(accountId, { keepSnapshot: true });
        return;
      }
      // Any definitive refusal or settled failure already retired the previous operationId
      // (and cleared its hold in the controller), so rotate to a fresh UUID for retry.
      const nextOperationId = newOperationId();
      setConfirmTarget(current => current ? { ...current, operationId: nextOperationId } : null);
      setOutcome({ tone: "warn", key: FAILURE_KEYS[result.code] ?? "grokCoupon.redeemFailed" });
    } finally {
      if (mountSeqRef.current === seq) setRedeeming(false);
    }
  };

  const recheck = async () => {
    if (!unknown || checking) return;
    const seq = mountSeqRef.current;
    setChecking(true);
    try {
      await controller.refresh(accountId);
    } finally {
      if (mountSeqRef.current === seq) setChecking(false);
    }
  };

  const unresolvedToken = unknown
    ? couponsOf(entry).some(coupon => coupon.tokenId === unknown.tokenId)
    : false;
  const remaining = String(coupons.length);
  const confirmValidityEnd = confirmTarget ? validTime(confirmTarget.validityEnd) : null;

  const message = (result: Outcome) => (
    <p
      className={result.tone === "ok" ? "pws-status-ok" : "pws-status-warn"}
      role={result.tone === "ok" ? "status" : "alert"}
      style={{ marginTop: 12 }}
    >
      {t(result.key, { count: remaining })}
    </p>
  );

  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay"
      aria-labelledby="grok-coupon-title"
      onCancel={handleCancel}
    >
      <button type="button" className="modal-backdrop-dismiss" aria-label={t("common.close")} tabIndex={-1} onClick={onClose} />
      <div className="modal-card" {...modalCardClickGuard} role="document">
        {unknown ? (
          <>
            <div style={{ textAlign: "center", padding: "12px 0" }}>
              <div className="confirm-icon"><IconAlert width={22} /></div>
              <h3 id="grok-coupon-title">{t("grokCoupon.title")}</h3>
              <p className="pws-status-warn" role="alert">{t("grokCoupon.unknownOutcome")}</p>
              {!checking && (
                <p className="faint text-label">
                  {unresolvedToken ? t("grokCoupon.unresolved") : t("grokCoupon.consumedElsewhere")}
                </p>
              )}
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={onClose}>{t("common.close")}</button>
              <button type="button" className="btn btn-primary" onClick={() => { void recheck(); }} disabled={checking}>
                {checking ? t("grokCoupon.checking") : t("grokCoupon.checkResult")}
              </button>
            </div>
          </>
        ) : !confirmTarget ? (
          <>
            <h3 id="grok-coupon-title"><IconTicket width={16} /> {t("grokCoupon.title")}</h3>
            <div className="card-sub">{accountLabel}</div>
            <div style={{ margin: "16px 0" }}>
              {entry === undefined || entry.status === "loading" ? (
                <p className="faint text-label">{t("common.loading")}</p>
              ) : entry.status === "error" ? (
                <>
                  <p className="faint" role="alert">
                    {t(entry.reason === "auth" ? "grokCoupon.loadFailedAuth" : "grokCoupon.loadFailed")}
                  </p>
                  <button type="button" className="btn btn-ghost" style={{ marginTop: 12 }}
                    onClick={() => { void controller.refresh(accountId); }}>
                    {t("grokCoupon.retry")}
                  </button>
                </>
              ) : coupons.length > 0 ? (
                <>
                  <p style={{ marginBottom: 12 }}>{t("grokCoupon.available", { count: remaining })}</p>
                  <div className="credit-list">
                    {keyedCoupons(coupons).map(({ coupon, position, key }) => (
                      <GrokCouponItem key={key} coupon={coupon} index={position} isNext={position === 0} locale={locale} t={t} />
                    ))}
                  </div>
                  <button type="button" className="btn btn-primary" style={{ marginTop: 12, width: "100%" }}
                    onClick={startConfirm} disabled={redeeming || opening}>
                    {t("grokCoupon.useOne")}
                  </button>
                  <p className="card-sub text-caption" style={{ marginTop: 8, textAlign: "center" }}>{t("grokCoupon.fifoNote")}</p>
                </>
              ) : (
                <>
                  <p className="faint">{t("grokCoupon.none")}</p>
                  <p className="modal-desc">{t("grokCoupon.desc")}</p>
                </>
              )}
              {outcome && message(outcome)}
            </div>
          </>
        ) : (
          <>
            <div style={{ textAlign: "center", padding: "12px 0" }}>
              <div className="confirm-icon"><IconAlert width={22} /></div>
              <h3 id="grok-coupon-title">{t("grokCoupon.confirmTitle")}</h3>
              <p className="modal-desc">{t("grokCoupon.confirmDesc", { count: remaining })}</p>
              {confirmValidityEnd && (
                <p className="faint text-label">
                  {t("grokCoupon.confirmWhich", { date: formatCreditDate(confirmValidityEnd, locale) })}
                </p>
              )}
              <p className="faint text-label">{t("grokCoupon.irreversible")}</p>
              {outcome && message(outcome)}
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setConfirmTarget(null)} disabled={redeeming}>
                {t("common.cancel")}
              </button>
              <button ref={redeemRef} type="button" className="btn btn-primary" onClick={() => { void redeem(); }} disabled={redeeming}>
                {redeeming ? t("grokCoupon.redeeming") : t("grokCoupon.redeem")}
              </button>
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}
