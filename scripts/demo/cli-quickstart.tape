# Reproducible CLI quickstart capture for easyproxy (isolated EASYPROXY_HOME).
# Run via scripts/demo/record-cli-demos.sh so credentials stay out of argv/env/transcripts
# and real ~/.easyproxy, ~/.codex, and ~/.claude directories are never touched.

Require bun
Require epx

Set Shell "bash"
Set FontFamily "Menlo"
Set FontSize 16
Set LineHeight 1.35
Set LetterSpacing 0
Set Width 960
Set Height 640
Set Padding 28
Set Framerate 24
Set TypingSpeed 40ms
Set CursorBlink false
Set Theme { "name": "EasyProxy Monochrome", "black": "#0a0a0a", "red": "#d4d4d4", "green": "#e5e5e5", "yellow": "#a3a3a3", "blue": "#d4d4d4", "magenta": "#a3a3a3", "cyan": "#e5e5e5", "white": "#f5f5f5", "brightBlack": "#525252", "brightRed": "#fafafa", "brightGreen": "#ffffff", "brightYellow": "#d4d4d4", "brightBlue": "#fafafa", "brightMagenta": "#d4d4d4", "brightCyan": "#ffffff", "brightWhite": "#ffffff", "background": "#0a0a0a", "foreground": "#f5f5f5", "selection": "#262626", "cursor": "#f5f5f5" }

Hide
Type "export PS1='$ '"
Enter
Type "clear"
Enter
Show

Sleep 400ms
Type "epx --version"
Enter
Sleep 1200ms

Type "epx ready --json"
Enter
Sleep 1400ms

Type "epx provider list --jsonl"
Enter
Sleep 1600ms

Type "epx export --client opencode --json | head -n 16"
Enter
Sleep 2500ms
