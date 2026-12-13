# Native Rust Crates

`native/` holds the four standalone Rust crates shipped with EasyProxy:

- `native/epx-fs-lock` — cross-platform advisory file locking used by `epx-child` and the desktop shell.
- `native/epx-crypto-lite` — lightweight HMAC/SHA/CSPRNG helpers shared across native helpers.
- `native/remote-workspace-helper` — confined helper binary for Remote Workspace commands.
- `native/epx-child` — ephemeral Remote Link child daemon and CLI.

## Per-Crate `Cargo.lock` Policy

Each crate under `native/` keeps its own `Cargo.toml` and `Cargo.lock` (not a single root Cargo workspace) so npm and standalone bundle packaging (`package.json#files`) can ship each crate self-contained and build it with `--locked`. Do not merge or delete per-crate `Cargo.lock` files.

## Testing and Linting

Run from the repository root:

```bash
bun run test:epx-fs-lock
bun run test:epx-crypto-lite
bun run test:remote-workspace-helper
bun run test:epx-child
bun run test:rust                  # runs all four native crates in sequence

bun run rust:policy:check
bun run rust:fmt:check
bun run rust:clippy -- --native-only
```

## Shared Local `CARGO_TARGET_DIR`

Because the four crates (and `desktop/src-tauri`) maintain independent `Cargo.lock` files, Cargo defaults to a separate `target/` directory per crate, recompiling shared dependencies (`serde`, `serde_json`, `epx-crypto-lite`, `epx-fs-lock`) in each directory and worktree.

To reuse compiled build artifacts across crates and git worktrees locally while leaving every `Cargo.lock` untouched, export `CARGO_TARGET_DIR` in your shell profile or prefix commands with it:

```bash
# Shared across worktrees (recommended for local development)
export CARGO_TARGET_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/easyproxy-cargo-target"

# Or repo-local (already gitignored)
CARGO_TARGET_DIR="$PWD/.cargo-target" bun run test:rust
```
