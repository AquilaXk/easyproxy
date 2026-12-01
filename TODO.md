# TODO

One maintainer, one list. Add a line when work is found, delete it when it lands.

## Release and desktop packaging
- [ ] Add the Apple Developer ID account and its six signing secrets later; until then macOS `.dmg` releases ship unsigned and not notarized (all six empty passes the release gate, a partial set fails it).
- [ ] Add the SignPath account (`SIGNPATH_API_TOKEN` plus three repository variables, policy `release-signing`) later; until then `.msi` and standalone `epx.exe` ship unsigned, and headless `epx update --desktop` stays fail-closed on Windows Authenticode + SignPath signer subject pinning by default.
- [ ] Provision a dedicated offline root minisign Ed25519 keypair to separate `rootKeys` from `releaseKeys` in `src/update/trust-root.json` and `desktop/src-tauri/update-trust-root.json` (currently both pin the single Tauri updater key; `scripts/generate-update-trust-root.ts` accepts `{ rootPublicKey }` once the offline key exists).
- [ ] Verify desktop shell and WidgetKit snapshot integration on clean macOS, Windows, and Linux hosts for `v0.1.0`.

## Test isolation
- [ ] Full `bun run test` on macOS hit 900s (exit 124) under host load 6.53–15.30 (`scripts/test.ts` now streams per-file timings and identified the top bottlenecks: `tests/lab/lab-fabric-task.test.ts` 98.55s, `tests/update/update-orchestrated-entry.test.ts` 87.47s, `tests/codex-integration/codex-inject-integration.test.ts` 83.37s, `tests/codex-integration/codex-cli-update-apply.test.ts` 82.57s, `tests/service/stop-deferred-teardown.test.ts` 44.56s); re-measure on a genuinely idle Mac and optimize those top slow suites.
- [ ] Replace hardcoded `"2026-12-01T00:00:00Z"` future fixture timestamps in `tests/usage/mistral-budget-reset-identity.test.ts` and `tests/providers/kimi-monthly-quota.test.ts` with clock-relative future dates (both began failing after 2026-12-01T00:00:00Z).
