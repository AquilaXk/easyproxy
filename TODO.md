# TODO

One maintainer, one list. Add a line when work is found, delete it when it lands.

## Release and desktop packaging
- [ ] Add the Apple Developer ID account and its six signing secrets later; until then macOS `.dmg` releases ship unsigned and not notarized (all six empty passes the release gate, a partial set fails it).
- [ ] Add the SignPath account (`SIGNPATH_API_TOKEN` plus three repository variables, policy `release-signing`) later; until then `.msi` and standalone `epx.exe` ship unsigned, and headless `epx update --desktop` stays fail-closed on Windows Authenticode + SignPath signer subject pinning by default.
- [ ] Verify `v0.1.0` desktop shell on clean Windows and Linux hosts, plus Developer-ID-signed macOS WidgetKit gallery/`chronod` registration once Apple Developer ID signing is configured (unsigned macOS `v0.1.0` DMG shell, sidecar, sandbox guard, `0600` `snapshot.json`, and Swift `WidgetSnapshot` decode verified).
