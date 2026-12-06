# Reproducible Claude Code routed-model capture for easyproxy (isolated EASYPROXY_HOME + CLAUDE_CONFIG_DIR).
# Run via scripts/demo/record-cli-demos.sh with a provider API key in .env or environment.
# Credentials are injected via stdin and scrubbed from env before recording; no key bytes appear on screen.

Require bun
Require epx
Require claude

Set Shell "bash"
Set FontFamily "Menlo"
Set FontSize 16
Set LineHeight 1.35
Set LetterSpacing 0
Set Width 960
Set Height 700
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
Type "epx ready --json"
Enter
Sleep 1200ms

Type "epx config get claudeCode --json"
Enter
Sleep 1400ms

Type "epx claude -p 'Reply with your routed model name in one concise line.'"
Enter
Sleep 1s
Wait@30s /^\$/
Sleep 2s
