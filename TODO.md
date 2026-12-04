# TODO

One maintainer, one list. Add a line when work is found, delete it when it lands.

## Release and desktop packaging
- [ ] Add the Apple Developer ID account and its six signing secrets later; until then macOS `.dmg` releases ship unsigned and not notarized (all six empty passes the release gate, a partial set fails it).
- [ ] Add the SignPath account (`SIGNPATH_API_TOKEN` plus three repository variables, policy `release-signing`) later; until then `.msi` and standalone `epx.exe` ship unsigned, and headless `epx update --desktop` stays fail-closed on Windows Authenticode + SignPath signer subject pinning by default.
- [ ] Verify `v0.1.0` desktop shell on a clean Windows host, plus Developer-ID-signed macOS WidgetKit gallery/`chronod` registration once Apple Developer ID signing is configured (unsigned macOS `v0.1.0` DMG shell, sidecar, sandbox guard, `0600` `snapshot.json`, and Swift `WidgetSnapshot` decode verified; clean Ubuntu 24.04 `x86_64` `.deb` + AppImage sidecar, keyring, `epx-child`, `--autostart` HTTP auth/consent guards, and `linux-packaged-e2e.ts` verified).

## Runtime verification
- [ ] Run live client verification sessions and publish public HTTPS evidence entries in `scripts/client-support-matrix/runtime-verified.json` (`bun run docs:clients` afterwards to refresh the support matrix).

## Demo media
- [ ] Replace the four HTML mock-up GIFs in `assets/` and `docs-site/public/` (not real captures) with real recordings: VHS `.tape` files for the CLI flow (`epx init` → `epx start` → `epx claude` against an isolated `EASYPROXY_HOME`, needs a provider key from QA) and QA-recorded 15-20s Codex App / Claude Desktop clips, cropped at 2x and encoded with gifski (MP4 where GIF gets large).

## Follow-ups
- [ ] Give Windows test workers their own runtime root (`EPX_TEST_RUNTIME_TMP` is POSIX-only today), so Windows runs stop writing lock files into the shared runtime root.
- [ ] Let the adoption temp sweep (`src/codex/adoption-temp-sweep.ts`) resume past its 16384-entry scan cap instead of always rescanning the same first entries.
- [ ] Keep the primary error in the `finally` cleanup of `scripts/openai-provider-option-runtime-smoke.ts` (attach the cleanup failure as `suppressed`, as `src/lib/cleanup-failure.mjs` does).
- [ ] Attach the original failure as `cause` on rethrown cleanup errors in `src/codex/config-write-lock.ts` and `src/messaging/remote-enrollment*.ts`.
