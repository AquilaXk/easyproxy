# Third-Party Software Notices

EasyProxy's own source code is licensed under the repository `LICENSE` (MIT License, Copyright (c) 2026 AquilaXk).
This file lists direct third-party runtime, UI, and desktop dependencies used by EasyProxy and their licenses.

## Runtime & Proxy Dependencies (`package.json`)

| Package | License | Repository |
| :--- | :--- | :--- |
| `@bufbuild/protobuf` | Apache-2.0 | https://github.com/bufbuild/protobuf-es |
| `@napi-rs/keyring` | MIT | https://github.com/Brooooooklyn/keyring-node |
| `bun` | MIT | https://github.com/oven-sh/bun |
| `wreq-js` | MIT | https://github.com/0x676e67/wreq-js |
| `zod` | MIT | https://github.com/colinhacks/zod |

## Dashboard Dependencies (`gui/package.json`)

| Package | License | Repository |
| :--- | :--- | :--- |
| `@fontsource-variable/geist` | OFL-1.1 / MIT | https://github.com/fontsource/font-files |
| `@fontsource-variable/geist-mono` | OFL-1.1 / MIT | https://github.com/fontsource/font-files |
| `@tanstack/react-virtual` | MIT | https://github.com/TanStack/virtual |
| `clsx` | MIT | https://github.com/lukeed/clsx |
| `react` / `react-dom` | MIT | https://github.com/facebook/react |
| `tailwind-merge` | MIT | https://github.com/dcastil/tailwind-merge |
| `wanted-sans` | OFL-1.1 | https://github.com/wanteddev/wanted-sans |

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

## Reference Designs & Attributions (MIT / Apache-2.0)

| Reference | License | Applied Scope |
| :--- | :--- | :--- |
| `tribgames/mixdog` (https://github.com/tribgames/mixdog) | Apache-2.0 | Usage token-mix and expandable provider-to-model breakdown patterns (`gui/src/components/v2-usage/`), context composition visualization (`gui/src/components/ContextInspectorPanel.tsx`), and device-pixel hairline tokens (`gui/src/design/theme.css`). |
