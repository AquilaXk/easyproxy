# TODO

One maintainer, one list. Add a line when work is found, delete it when it lands.

## Release and desktop packaging
- [ ] Add the Apple Developer ID account and its six signing secrets later; until then macOS `.dmg` releases ship unsigned and not notarized (all six empty passes the release gate, a partial set fails it).
- [ ] Add the SignPath account (`SIGNPATH_API_TOKEN` plus three repository variables, policy `release-signing`) later; until then `.msi` and standalone `epx.exe` ship unsigned, and headless `epx update --desktop` stays fail-closed on Windows Authenticode + SignPath signer subject pinning by default.
- [ ] Verify `v0.1.0` desktop shell on a clean Windows host, plus Developer-ID-signed macOS WidgetKit gallery/`chronod` registration once Apple Developer ID signing is configured (unsigned macOS `v0.1.0` DMG shell, sidecar, sandbox guard, `0600` `snapshot.json`, and Swift `WidgetSnapshot` decode verified; clean Ubuntu 24.04 `x86_64` `.deb` + AppImage sidecar, keyring, `epx-child`, `--autostart` HTTP auth/consent guards, and `linux-packaged-e2e.ts` verified).

## Demo assets and runtime verification
- [ ] Re-record the 4 demo GIFs (`assets/demo.gif`, `assets/claude-code-models.gif` + `docs-site/public/claude-code-models.gif`, `assets/claude-desktop-subagent.gif`, `assets/grok-build-subagent.gif`) and 158 landing scroll frames (`docs-site/public/demo-frames/001.webp`–`158.webp`) so captured terminal/UI frames no longer show legacy branding.
- [ ] Run live client verification sessions and publish public HTTPS evidence entries in `scripts/client-support-matrix/runtime-verified.json` (`bun run docs:clients` afterwards to refresh the support matrix).
