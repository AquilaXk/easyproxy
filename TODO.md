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

## Code readability and maintainability
- [ ] Decompose `gui/src/pages/Models.tsx` (2,602 lines, 73 `useState`, 21 `useRef`) and `gui/src/pages/use-dashboard-data.ts` (1,164 lines, 49 `useState`, 18 `useEffect`) into domain hooks / `useReducer` state machines, extract sub-views from `gui/src/pages/Logs.tsx` (1,751 lines), split `gui/src/styles.css` (2,815 lines), and consolidate the ad-hoc i18n overlay files (`lab-translations.ts`, `native-main-translations.ts`, `ux-overhaul-copy.ts`, `log-guard-labels.ts`, `slices/`) into one consistent domain-slice layout.
- [ ] Split oversized Rust modules (`native/epx-child/src/link_ws.rs` 2,815 lines, `desktop/src-tauri/src/startup.rs` 2,725 lines, `native/epx-child/src/cli.rs` 2,285 lines, `desktop/src-tauri/src/cli_command_record.rs` 1,972 lines) into focused submodules, and add `.rs` to `SCAN_EXTENSIONS` in `scripts/file-size-ratchet.ts` with a baseline cap.

## Developer experience (DX)
- [ ] Add a root `oxlint` script covering `src/`, `scripts/`, and `tests/` (matching `gui/`'s `oxlint` setup) to catch unused imports/variables and non-exhaustive `switch` blocks; add a `tsconfig` target that also typechecks `scripts/` and `tests/` (root `tsconfig.json` currently includes only `src/`), and align the TypeScript major version between root (`7.0.2`) and `gui/` (`~6.0.2`).
- [ ] Add a single `bun run check` entrypoint and align `package.json#prepush` with the static gates in `.github/workflows/ci.yml` (`hygiene`, `typecheck:tsc`, `structure:check`, `skill:surface:check`, `docs:clients:check`, `rust:policy:check`, `release-version-sources.ts check`, `generate-update-trust-root.ts --check`); update `scripts/setup-hooks.ts` to point to `package.json` scripts and `structure/CONVENTIONS.md` instead of the untracked local guide.
- [ ] Add full-stack dev and Rust test ergonomics to `package.json`: `dev:watch` / `dev:full` (concurrent proxy + Vite GUI against an isolated `EASYPROXY_HOME`), `test:epx-fs-lock`, `test:epx-crypto-lite`, and `test:rust` covering all four `native/` crates, plus a documented shared local `CARGO_TARGET_DIR` (keeping per-crate `Cargo.lock` files intact for packaging).
- [ ] Expose `scripts/test-layout/` utilities as `package.json` scripts (`test:layout:sync` / `test:layout:check`) so registering a new `tests/<domain>/*.test.ts` file updates both `scripts/test-layout/layout*.json` and `tests/fixtures/test-layout-expected.json` automatically, and group the 265 flat files in `tests/helpers/` into domain subdirectories.
- [ ] Split the largest ratcheted test files in `tests/fixtures/file-size-baseline.json` (32 ratcheted test entries, 30 caps / 28 current `*.test.ts` files over 2,000 lines, led by `codex-catalog.test.ts` at 7,917 lines and `codex-auth-api.test.ts` at 6,549 lines) into focused specs for faster targeted runs, and add a repeatable `bun run bench` micro-benchmark harness for hot paths (`sse-decoder`, `json-byte-size`, `json-depth-guard`, `redact`, `pii-reversible-mask`, `tool-output-compression`, `token-estimate`).
