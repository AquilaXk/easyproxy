# TODO

One maintainer, one list. Add a line when work is found, delete it when it lands.

## Release and desktop packaging
- [ ] Add the Apple Developer ID account and its six signing secrets later; until then macOS `.dmg` releases ship unsigned and not notarized (all six empty passes the release gate, a partial set fails it).
- [ ] Add the SignPath account (`SIGNPATH_API_TOKEN` plus three repository variables, policy `release-signing`) later; until then `.msi` and standalone `epx.exe` ship unsigned, and headless `epx update --desktop` stays fail-closed on Windows Authenticode + SignPath signer subject pinning by default.
- [ ] Provision a dedicated offline root minisign Ed25519 keypair to separate `rootKeys` from `releaseKeys` in `src/update/trust-root.json` and `desktop/src-tauri/update-trust-root.json` (currently both pin the single Tauri updater key; `scripts/generate-update-trust-root.ts` accepts `{ rootPublicKey }` once the offline key exists).
- [ ] Verify desktop shell and WidgetKit snapshot integration on clean macOS, Windows, and Linux hosts for `v0.1.0`.

## Test isolation
- [ ] Full `bun run test` on macOS hit its 900s budget (exit 124) in two runs under external CPU load (load 36 to 160, zero idle CPU from other builds); no idle-machine measurement exists yet. On timeout `scripts/test.ts` prints no per-file timings, so the slow files are unidentified. Re-measure on an idle Mac; CI only runs a Linux subset, so nothing gates the full suite.
