# Third-Party Software Notices

EasyProxy's own source code is licensed under the repository `LICENSE` (MIT License, Copyright (c) 2026 AquilaXk).
This file lists retained third-party runtime, UI, documentation, native, and bundled asset/fixture notices and their licenses.

## Runtime & Proxy Dependencies (`package.json`)

| Package | License | Repository / Notes |
| :--- | :--- | :--- |
| `@bufbuild/protobuf` | Apache-2.0 | https://github.com/bufbuild/protobuf-es |
| `@napi-rs/keyring` | MIT | https://github.com/Brooooooklyn/keyring-node |
| `bun` | MIT | https://github.com/oven-sh/bun |
| `zod` | MIT | https://github.com/colinhacks/zod |
| `WinSW` (`src/lib/winsw.ts`) | MIT | https://github.com/winsw/winsw (opt-in `epx service install --native` asset, SHA-256 verified, not bundled in npm) |

## Dashboard Dependencies (`gui/package.json`)

| Package | License | Repository |
| :--- | :--- | :--- |
| `@fontsource-variable/geist` | OFL-1.1 / MIT | https://github.com/fontsource/font-files |
| `@fontsource-variable/geist-mono` | OFL-1.1 / MIT | https://github.com/fontsource/font-files |
| `react` / `react-dom` | MIT | https://github.com/facebook/react |
| `wanted-sans` | OFL-1.1 | https://github.com/wanteddev/wanted-sans |

## Documentation Site Dependencies (`docs-site/package.json`)

| Package | License | Repository / Notes |
| :--- | :--- | :--- |
| `astro` | MIT | https://github.com/withastro/astro |
| `@astrojs/starlight` | MIT | https://github.com/withastro/starlight |
| `@fontsource-variable/geist` | OFL-1.1 / MIT | https://github.com/fontsource/font-files |
| `@fontsource-variable/geist-mono` | OFL-1.1 / MIT | https://github.com/fontsource/font-files |
| `wanted-sans` | OFL-1.1 | https://github.com/wanteddev/wanted-sans |
| `sharp` (Astro build-time optional) | Apache-2.0 | https://github.com/lovell/sharp (resolved via `astro` optionalDependencies for static `<Image>` optimization) |

## Desktop Shell & Native Helper Crates (`desktop/src-tauri/Cargo.toml`, `native/*/Cargo.toml`)

| Crate | License | Repository |
| :--- | :--- | :--- |
| `dbus` | Apache-2.0 OR MIT | https://github.com/diwic/dbus-rs |
| `serde` / `serde_json` | MIT OR Apache-2.0 | https://github.com/serde-rs/serde |
| `tauri` / `tauri-build` | Apache-2.0 OR MIT | https://github.com/tauri-apps/tauri |
| `tauri-plugin-updater` | Apache-2.0 OR MIT | https://github.com/tauri-apps/plugins-workspace |
| `tokio` | MIT | https://github.com/tokio-rs/tokio |
| `toml_edit` | MIT OR Apache-2.0 | https://github.com/toml-rs/toml |
| `windows-sys` | MIT OR Apache-2.0 | https://github.com/microsoft/windows-rs |

*(The unshipped diagnostic harness in `scripts/diagnostics/windows-version-control/` also depends on `serde_json` and `windows-sys` under the same licenses.)*

## Bundled Third-Party Assets, Fonts & Compatibility Fixtures

| Path | License | Upstream Source |
| :--- | :--- | :--- |
| `gui/public/provider-icons/`, `docs-site/src/components/Landing.astro` (provider chips) | MIT / CC0-1.0 / Vendor marks | `@lobehub/icons-static-svg` (MIT), `pingdotgg/t3code` (MIT), `simple-icons` (CC0-1.0), and official vendor favicons/marks documented in `gui/public/provider-icons/README.md` |
| `gui/src/icons.tsx` (`IconGithub`), `docs-site/src/components/Landing.astro` | MIT / Brand mark | Official GitHub Invertocat SVG path from `@astrojs/starlight` (MIT, https://github.com/withastro/starlight; GitHub Invertocat mark) |
| `docs-site/src/components/Landing.astro`, `docs-site/src/styles/landing.css` | Apache-2.0 | Landing window chrome, floating dock, connectivity topology bus, and illustrated bento CSS grammar adapted from `tribgames/mixdog` (Apache-2.0, https://github.com/tribgames/mixdog) |
| `desktop/ui/fonts/` | SIL OFL-1.1 | `vercel/geist-font` (https://github.com/vercel/geist-font, full text in `desktop/ui/fonts/OFL.txt`) |
| `tests/fixtures/minisign/` | MIT / ISC | `jedisct1/rust-minisign` (MIT) and `DaGenix/rust-crypto` (ISC, `tests/fixtures/minisign/LICENSE`) |
| `tests/fixtures/codex-windows-npm-shims.json` | ISC | `npm/cmd-shim@8.0.0` (https://github.com/npm/cmd-shim) |
| `src/codex/data/upstream-models.json`, `src/codex/data/roster-pinned-models.json` | Apache-2.0 | `openai/codex` (`codex-rs/models-manager/models.json`, https://github.com/openai/codex) |
