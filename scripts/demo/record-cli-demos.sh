#!/usr/bin/env bash
# Fail-closed CLI demo recorder and desktop clip encoder for easyproxy.
#
# - Never touches ~/.easyproxy, ~/.codex, or ~/.claude (always creates private temp dirs).
# - Never echoes, logs, leaks into VHS child env, or passes provider API keys on argv.
# - Refuses live recording when no provider API key is present in env or repo .env.
# - Keeps assets/<gif>, docs-site/public/<gif>, and docs-site/public/<poster>.webp in sync on --apply.
#
# Usage:
#   scripts/demo/record-cli-demos.sh --smoke
#   scripts/demo/record-cli-demos.sh [cli-quickstart|claude-code-models|all] [--apply]
#   scripts/demo/record-cli-demos.sh --encode-clip <input.mp4|mov> <target-name> [width] [--apply]
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
OUT_DIR="$REPO_ROOT/.tmp/demo-captures"
APPLY=0
MODE="record"
TARGET="all"
CLIP_INPUT=""
CLIP_TARGET=""
CLIP_WIDTH="960"

usage() {
  cat <<'EOF'
Usage:
  scripts/demo/record-cli-demos.sh --smoke
  scripts/demo/record-cli-demos.sh [cli-quickstart|claude-code-models|all] [--apply]
  scripts/demo/record-cli-demos.sh --encode-clip <input.mp4|mov> <target-name> [width] [--apply]

Options:
  --smoke        Validate all .tape files and verify vhs + gifski in /tmp (no provider key required; writes no tracked files).
  --encode-clip  Encode a QA-recorded desktop clip (.mp4/.mov) into a 2x gifski GIF.
  --apply        Copy tracked landing GIF(s) into assets/ and docs-site/public/ (byte-identical) and refresh paired *-poster.webp.
  -h, --help     Show this help message.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --smoke)
      MODE="smoke"
      shift
      ;;
    --encode-clip)
      MODE="encode-clip"
      CLIP_INPUT="${2:-}"
      CLIP_TARGET="${3:-}"
      if [ -z "$CLIP_INPUT" ] || [ -z "$CLIP_TARGET" ]; then
        echo "ERROR: --encode-clip requires <input.mp4|mov> and <target-name>." >&2
        exit 2
      fi
      shift 3
      if [ $# -gt 0 ] && [[ "$1" =~ ^[0-9]+$ ]]; then
        CLIP_WIDTH="$1"
        shift
      fi
      ;;
    --apply)
      APPLY=1
      shift
      ;;
    cli-quickstart|claude-code-models|all)
      TARGET="$1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

require_cmd() {
  local cmd="$1"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: required tool '$cmd' not found on PATH." >&2
    exit 1
  fi
}

poster_name_for_asset() {
  case "$1" in
    demo.gif) printf '%s' "codex-app-poster.webp" ;;
    claude-code-models.gif) printf '%s' "claude-code-poster.webp" ;;
    claude-desktop-subagent.gif) printf '%s' "claude-desktop-poster.webp" ;;
    grok-build-subagent.gif) printf '%s' "grok-build-poster.webp" ;;
    *) return 1 ;;
  esac
}

require_cmd vhs
require_cmd gifski
require_cmd ffmpeg
require_cmd bun
if [ "$APPLY" -eq 1 ]; then
  require_cmd cwebp
fi

if [ "$MODE" = "record" ] && [ "$TARGET" = "cli-quickstart" ] && [ "$APPLY" -eq 1 ]; then
  echo "ERROR: cli-quickstart.gif is a standalone CLI preview not wired into assets/ or docs-site/public/; omit --apply." >&2
  exit 2
fi

WORK_DIR=""
PROXY_PID=""

cleanup() {
  if [ -n "$PROXY_PID" ]; then
    if kill -0 "$PROXY_PID" 2>/dev/null; then
      kill -TERM "-$PROXY_PID" 2>/dev/null || kill -TERM "$PROXY_PID" 2>/dev/null || true
      local tries=0
      while [ "$tries" -lt 20 ] && kill -0 "$PROXY_PID" 2>/dev/null; do
        sleep 0.1
        tries=$((tries + 1))
      done
      if kill -0 "$PROXY_PID" 2>/dev/null; then
        kill -KILL "-$PROXY_PID" 2>/dev/null || kill -KILL "$PROXY_PID" 2>/dev/null || true
      fi
    fi
  fi
  if [ -n "$WORK_DIR" ] && [ -d "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
}
trap cleanup EXIT

make_isolated_env() {
  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/epx-demo-XXXXXX")"
  mkdir -p "$WORK_DIR/home" "$WORK_DIR/codex-home" "$WORK_DIR/claude-config" "$WORK_DIR/xdg-config" "$WORK_DIR/bin" "$WORK_DIR/frames"
  cat > "$WORK_DIR/bin/epx" <<EOF
#!/usr/bin/env bash
exec bun run "$REPO_ROOT/src/cli/index.ts" "\$@"
EOF
  chmod 0755 "$WORK_DIR/bin/epx"
  export EASYPROXY_HOME="$WORK_DIR/home"
  export CODEX_HOME="$WORK_DIR/codex-home"
  export CLAUDE_CONFIG_DIR="$WORK_DIR/claude-config"
  export XDG_CONFIG_HOME="$WORK_DIR/xdg-config"
  export EPX_TELEMETRY=0
  export DO_NOT_TRACK=1
  export PATH="$WORK_DIR/bin:$PATH"
}

encode_mp4_to_gif() {
  local input_mp4="$1"
  local output_gif="$2"
  local width="$3"
  local fps="${4:-15}"
  local frames_dir
  frames_dir="$WORK_DIR/frames-$(basename "$output_gif" .gif)"
  mkdir -p "$frames_dir"
  ffmpeg -v error -y -i "$input_mp4" \
    -vf "fps=${fps},scale=${width}:-1:flags=lanczos" \
    "$frames_dir/frame-%04d.png"
  local frames=()
  local prev_nullglob=0
  shopt -q nullglob && prev_nullglob=1
  shopt -s nullglob
  frames=("$frames_dir"/frame-*.png)
  if [ "$prev_nullglob" -eq 0 ]; then
    shopt -u nullglob
  fi
  if [ "${#frames[@]}" -eq 0 ]; then
    echo "ERROR: ffmpeg extracted 0 frames from $input_mp4." >&2
    exit 1
  fi
  gifski --quiet --fps "$fps" --quality 90 --width "$width" -o "$output_gif" "${frames[@]}"
}

encode_poster_webp() {
  local input_mp4="$1"
  local output_webp="$2"
  local width="$3"
  local poster_png
  poster_png="$WORK_DIR/poster-$(basename "$output_webp" .webp).png"
  if ! ffmpeg -v error -y -sseof -0.25 -i "$input_mp4" \
    -vf "scale=${width}:-1:flags=lanczos" -frames:v 1 "$poster_png" 2>/dev/null || [ ! -s "$poster_png" ]; then
    ffmpeg -v error -y -i "$input_mp4" \
      -vf "scale=${width}:-1:flags=lanczos" -frames:v 1 "$poster_png"
  fi
  cwebp -quiet -q 88 "$poster_png" -o "$output_webp"
}

apply_asset_pair() {
  local src_gif="$1"
  local src_video="$2"
  local asset_name="$3"
  local width="$4"
  local poster_name
  if ! poster_name="$(poster_name_for_asset "$asset_name")"; then
    echo "SKIP APPLY: $asset_name is not one of the four tracked landing assets."
    return 0
  fi
  cp "$src_gif" "$REPO_ROOT/assets/$asset_name"
  cp "$src_gif" "$REPO_ROOT/docs-site/public/$asset_name"
  cmp -s "$REPO_ROOT/assets/$asset_name" "$REPO_ROOT/docs-site/public/$asset_name"
  encode_poster_webp "$src_video" "$REPO_ROOT/docs-site/public/$poster_name" "$width"
  echo "APPLIED: assets/$asset_name, docs-site/public/$asset_name (byte-identical), and docs-site/public/$poster_name"
}

resolve_dotenv_path() {
  if [ -r "$REPO_ROOT/.env" ]; then
    printf '%s' "$REPO_ROOT/.env"
    return 0
  fi
  local common_git_dir
  common_git_dir="$(git -C "$REPO_ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  if [ -n "$common_git_dir" ] && [ "$(basename "$common_git_dir")" = ".git" ]; then
    local main_dotenv
    main_dotenv="$(dirname "$common_git_dir")/.env"
    if [ -r "$main_dotenv" ]; then
      printf '%s' "$main_dotenv"
      return 0
    fi
  fi
  return 1
}

# Read a single key from repo .env without sourcing arbitrary shell code or echoing values.
read_dotenv_value() {
  local key="$1"
  local dotenv
  dotenv="$(resolve_dotenv_path)" || return 1
  local line
  line="$(awk -v k="$key" '
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    {
      sub(/^[[:space:]]*export[[:space:]]+/, "")
      idx = index($0, "=")
      if (idx == 0) next
      name = substr($0, 1, idx - 1)
      gsub(/[[:space:]]+$/, "", name)
      if (name == k) {
        val = substr($0, idx + 1)
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", val)
        if (length(val) >= 2 &&
            ((substr(val, 1, 1) == "\"" && substr(val, length(val), 1) == "\"") ||
             (substr(val, 1, 1) == "\x27" && substr(val, length(val), 1) == "\x27"))) {
          val = substr(val, 2, length(val) - 2)
        }
        print val
        found = 1
        exit 0
      }
    }
    END { if (!found) exit 1 }
  ' "$dotenv")" || return 1
  [ -n "$line" ] || return 1
  printf '%s' "$line"
}

resolve_provider_credentials() {
  DEMO_PROVIDER=""
  DEMO_API_KEY=""

  if [ -n "${EPX_DEMO_PROVIDER:-}" ] && [ -n "${EPX_DEMO_API_KEY:-}" ]; then
    DEMO_PROVIDER="$EPX_DEMO_PROVIDER"
    DEMO_API_KEY="$EPX_DEMO_API_KEY"
    return 0
  fi

  local pair env_key provider_id val
  for pair in \
    "EPX_DEMO_API_KEY:${EPX_DEMO_PROVIDER:-anthropic-apikey}" \
    "ANTHROPIC_API_KEY:anthropic-apikey" \
    "OPENAI_API_KEY:openai-apikey" \
    "GEMINI_API_KEY:google" \
    "XAI_API_KEY:xai" \
    "OPENROUTER_API_KEY:openrouter"; do
    env_key="${pair%%:*}"
    provider_id="${pair##*:}"
    val="${!env_key:-}"
    if [ -z "$val" ]; then
      val="$(read_dotenv_value "$env_key" 2>/dev/null || true)"
    fi
    if [ -n "$val" ]; then
      DEMO_PROVIDER="$provider_id"
      DEMO_API_KEY="$val"
      return 0
    fi
  done

  return 1
}

scrub_secret_env() {
  unset DEMO_API_KEY \
    EPX_DEMO_API_KEY \
    ANTHROPIC_API_KEY \
    OPENAI_API_KEY \
    GEMINI_API_KEY \
    XAI_API_KEY \
    OPENROUTER_API_KEY
}

if [ "$MODE" = "smoke" ]; then
  vhs validate "$SCRIPT_DIR/cli-quickstart.tape"
  vhs validate "$SCRIPT_DIR/claude-code-models.tape"
  make_isolated_env
  cat > "$WORK_DIR/smoke.tape" <<'EOF'
Require epx
Set Shell "bash"
Set FontFamily "Menlo"
Set FontSize 16
Set Width 720
Set Height 320
Set Padding 20
Set Framerate 15
Set TypingSpeed 20ms
Set CursorBlink false
Hide
Type "export PS1='$ '"
Enter
Type "clear"
Enter
Show
Type "epx --version"
Enter
Sleep 1s
EOF
  vhs validate "$WORK_DIR/smoke.tape"
  vhs "$WORK_DIR/smoke.tape" -o "$WORK_DIR/smoke.mp4"
  encode_mp4_to_gif "$WORK_DIR/smoke.mp4" "$WORK_DIR/smoke.gif" 720 15
  test -s "$WORK_DIR/smoke.gif"
  file "$WORK_DIR/smoke.gif" | grep -q "GIF image data"
  if command -v cwebp >/dev/null 2>&1; then
    encode_poster_webp "$WORK_DIR/smoke.mp4" "$WORK_DIR/smoke-poster.webp" 720
    test -s "$WORK_DIR/smoke-poster.webp"
    file "$WORK_DIR/smoke-poster.webp" | grep -q "Web/P image"
  fi
  echo "PASS: vhs + gifski smoke test succeeded ($(wc -c < "$WORK_DIR/smoke.gif" | tr -d ' ') bytes, cleaned on exit)"
  exit 0
fi

if [ "$MODE" = "encode-clip" ]; then
  if [ ! -r "$CLIP_INPUT" ]; then
    echo "ERROR: clip file not readable: $CLIP_INPUT" >&2
    exit 1
  fi
  if [[ ! "$CLIP_TARGET" =~ ^[a-z0-9][a-z0-9-]*\.gif$ ]]; then
    echo "ERROR: target name must match ^[a-z0-9][a-z0-9-]*\\.gif$ (got: $CLIP_TARGET)" >&2
    exit 2
  fi
  if [ "$APPLY" -eq 1 ] && ! poster_name_for_asset "$CLIP_TARGET" >/dev/null; then
    echo "ERROR: --apply only supports tracked landing assets (demo.gif, claude-code-models.gif, claude-desktop-subagent.gif, grok-build-subagent.gif); got: $CLIP_TARGET" >&2
    exit 2
  fi
  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/epx-clip-XXXXXX")"
  mkdir -p "$OUT_DIR"
  encode_mp4_to_gif "$CLIP_INPUT" "$OUT_DIR/$CLIP_TARGET" "$CLIP_WIDTH" 15
  echo "ENCODED: $OUT_DIR/$CLIP_TARGET ($(wc -c < "$OUT_DIR/$CLIP_TARGET" | tr -d ' ') bytes)"
  if [ "$APPLY" -eq 1 ]; then
    apply_asset_pair "$OUT_DIR/$CLIP_TARGET" "$CLIP_INPUT" "$CLIP_TARGET" "$CLIP_WIDTH"
  fi
  exit 0
fi

if ! resolve_provider_credentials; then
  cat >&2 <<'EOF'
ERROR: fail-closed — no LLM provider API key found in environment or repo .env.
Set one of the following in repo root .env (gitignored; never commit or print values) and re-run:
  ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, XAI_API_KEY, OPENROUTER_API_KEY,
  or EPX_DEMO_PROVIDER + EPX_DEMO_API_KEY.
No files in assets/ or docs-site/public/ were modified.
EOF
  exit 1
fi

make_isolated_env
mkdir -p "$OUT_DIR"

# Pick an ephemeral free loopback port without colliding with any operator proxy.
DEMO_PORT="$(bun -e 'const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") }); console.log(s.port); s.stop(true);')"

epx provider add "$DEMO_PROVIDER" --auth-mode key --set-default --force >/dev/null

# Configure Claude Code proxy authMode and routed model alias so `epx claude` routes through
# the isolated provider instead of attempting native Anthropic passthrough or Keychain auth.
DEMO_MODEL_ID="${EPX_DEMO_MODEL:-}"
if [ -z "$DEMO_MODEL_ID" ]; then
  DEMO_MODEL_ID="$(epx provider show "$DEMO_PROVIDER" --json | bun -e 'const d = JSON.parse(await Bun.stdin.text()); console.log(d.defaultModel ?? (Array.isArray(d.models) && d.models[0]) ?? "");')"
fi
DEMO_CLAUDE_ALIAS=""
if [ -n "$DEMO_MODEL_ID" ]; then
  DEMO_CLAUDE_ALIAS="$(bun -e 'const { claudeCodeAlias } = await import(process.argv[1]); console.log(claudeCodeAlias(process.argv[2], process.argv[3]));' "$REPO_ROOT/src/claude/alias.ts" "$DEMO_PROVIDER" "$DEMO_MODEL_ID")"
fi
DEMO_CLAUDE_JSON="$(bun -e 'const alias = process.argv[1]; console.log(JSON.stringify(alias ? { authMode: "proxy", model: alias } : { authMode: "proxy" }));' "$DEMO_CLAUDE_ALIAS")"
epx config set claudeCode "$DEMO_CLAUDE_JSON" >/dev/null

# Start isolated proxy in its own session group so EXIT cleanup reaps it safely.
perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' \
  bun run "$REPO_ROOT/src/cli/index.ts" start --port "$DEMO_PORT" --socks5-off \
  >"$WORK_DIR/proxy.log" 2>&1 &
PROXY_PID="$!"

ready=0
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:${DEMO_PORT}/readyz" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.25
done
if [ "$ready" -ne 1 ]; then
  echo "ERROR: isolated epx proxy did not become ready on 127.0.0.1:${DEMO_PORT}." >&2
  exit 1
fi

# Inject the provider key over piped stdin only (never argv, never terminal echo),
# then scrub all provider API key env vars before spawning VHS or claude.
printf '%s\n' "$DEMO_API_KEY" | epx account add-key "$DEMO_PROVIDER" --label "demo-isolated" >/dev/null
scrub_secret_env
export EPX_DEMO_PROVIDER="$DEMO_PROVIDER"

record_one() {
  local name="$1"
  local tape="$2"
  local width="$3"
  local asset_name="$4"
  vhs validate "$tape"
  vhs "$tape" -o "$WORK_DIR/${name}.mp4"
  encode_mp4_to_gif "$WORK_DIR/${name}.mp4" "$OUT_DIR/${asset_name}" "$width" 15
  echo "RECORDED: $OUT_DIR/${asset_name} ($(wc -c < "$OUT_DIR/${asset_name}" | tr -d ' ') bytes)"
  if [ "$APPLY" -eq 1 ]; then
    apply_asset_pair "$OUT_DIR/${asset_name}" "$WORK_DIR/${name}.mp4" "$asset_name" "$width"
  fi
}

if [ "$TARGET" = "cli-quickstart" ] || [ "$TARGET" = "all" ]; then
  record_one "cli-quickstart" "$SCRIPT_DIR/cli-quickstart.tape" 960 "cli-quickstart.gif"
fi

if [ "$TARGET" = "claude-code-models" ] || [ "$TARGET" = "all" ]; then
  require_cmd claude
  record_one "claude-code-models" "$SCRIPT_DIR/claude-code-models.tape" 960 "claude-code-models.gif"
fi
