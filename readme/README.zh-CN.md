<p align="center">
  <img
    src="https://raw.githubusercontent.com/AquilaXk/easyproxy/main/desktop/src-tauri/icons/icon.png"
    width="80"
    alt="EasyProxy"
  >
</p>

<h1 align="center">EasyProxy</h1>

<p align="center">
  连接你的 AI 编程工具与模型的统一本地网关。
  <br>
  在 Codex、Claude Code、Claude Desktop 和 Grok Build 中使用你选择的模型，或通过托管配置连接 OpenCode、Pi、Qoder、WorkBuddy、Kilo、Cline、T3 Code 等工具。
  <br>
  <a href="#quick-start"><b>安装 ↓</b></a> · <a href="https://aquilaxk.github.io/easyproxy/zh-cn/reference/client-support/"><b>查看受支持的工具 →</b></a>
</p>

<p align="center">
  <a href="https://github.com/AquilaXk/easyproxy/releases/latest/download/EasyProxy-windows-x64.msi"><img src="../assets/download-windows.svg" alt="下载 Windows 版 (.msi)" height="48"></a>
  &nbsp;
  <a href="https://github.com/AquilaXk/easyproxy/releases/latest/download/EasyProxy-macos-arm64.dmg"><img src="../assets/download-macos.svg" alt="下载 macOS Apple Silicon 版 (.dmg)" height="48"></a>
  &nbsp;
  <a href="https://github.com/AquilaXk/easyproxy/releases/latest/download/EasyProxy-linux-x86_64.AppImage"><img src="../assets/download-linux.svg" alt="下载 Linux 版 (.AppImage)" height="48"></a>
  <br>
  <sub>macOS 按钮适用于 Apple Silicon (arm64)。<a href="https://github.com/AquilaXk/easyproxy/releases/latest/download/EasyProxy-macos-x64.dmg">macOS Intel (.dmg)</a> · <a href="https://github.com/AquilaXk/easyproxy/releases/latest/download/EasyProxy-linux-amd64.deb">Linux (.deb)</a> · <a href="https://github.com/AquilaXk/easyproxy/releases/latest">全部发布文件与校验和</a></sub>
</p>

<p align="center">
  <a href="https://github.com/AquilaXk/easyproxy/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/AquilaXk/easyproxy/actions/workflows/ci.yml/badge.svg?branch=main&style=flat-square"></a>
  <a href="https://github.com/AquilaXk/easyproxy/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/AquilaXk/easyproxy?style=flat-square"></a>
  <a href="https://github.com/AquilaXk/easyproxy/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square"></a>
  <img alt="Node >= 18" src="https://img.shields.io/badge/node-%3E%3D18-339933?style=flat-square&logo=node.js&logoColor=white">
  <a href="https://github.com/sponsors/AquilaXk"><img alt="GitHub Sponsors" src="https://img.shields.io/github/sponsors/AquilaXk?style=flat-square&logo=githubsponsors&label=Sponsors"></a>
</p>

<p align="center">
  <a href="../README.md">English</a> · <a href="README.fr.md">Français</a> · <a href="README.ko.md">한국어</a> · <b>简体中文</b> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ru.md">Русский</a> · <a href="README.ja.md">日本語</a> · <a href="README.tr.md">Türkçe</a> · 📖 <a href="https://aquilaxk.github.io/easyproxy/zh-cn/"><b>完整文档 →</b></a>
</p>

```bash
npm install -g --allow-scripts=bun easyproxy
epx start
```

<table>
<tr>
<td width="50%" valign="middle">

### Claude Code，运行任意模型

选择器还是 Claude Code 原生界面，背后的模型由你自由指定。

</td>
<td width="50%">
  <img src="../assets/claude-code-models.gif" alt="Claude Code 通过 easyproxy 运行路由模型（状态栏显示 gpt-5.6-luna-medium 为当前模型）" width="100%">
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Codex，运行任意模型

选好提供商即可继续熟悉的工作流。

</td>
<td width="50%">
  <img src="../assets/demo.gif" alt="easyproxy 演示：在 Codex 应用中用路由的非 OpenAI 模型执行任务" width="100%">
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Claude Desktop，运行任意模型

Opus 作答，然后把任务交给 GPT-5.6 Sol 子代理。

</td>
<td width="50%">
  <img src="../assets/claude-desktop-subagent.gif" alt="Claude Desktop 以 Claude Opus 4.8 作答，然后通过 easyproxy 派发 GPT-5.6 Sol 子代理" width="100%">
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Grok Build，运行任意模型

Sol 驱动会话，并调用 Kimi K3 子代理。

</td>
<td width="50%">
  <img src="../assets/grok-build-subagent.gif" alt="Grok Build 通过 easyproxy 运行 GPT-5.6 Sol，并调用 Kimi K3 子代理" width="100%">
</td>
</tr>
</table>

easyproxy 是连接编程工具与模型提供商的轻量级本地网关。它接受 Responses、Chat Completions 和 Anthropic Messages API 请求，并将请求转换为提供商使用的协议；在客户端、模型和提供商支持的情况下，传递流式输出、工具调用、推理和图像。你可以在 Codex、Claude Code、Claude Desktop、Grok Build 及[客户端支持页面](https://aquilaxk.github.io/easyproxy/zh-cn/reference/client-support/)列出的工具中使用 Claude、Gemini、Grok、GLM、DeepSeek、Kimi、Qwen、Ollama 等提供商。

## 亮点

- **在 Codex、Claude Code、Claude Desktop 和 Grok Build 中使用任意 LLM。** 开箱即用 40 多个提供商，各自保留原生界面。
- **Combos。** 用一个虚拟模型 id 跨提供商做故障转移或加权 round-robin。详见 [combo 指南](https://aquilaxk.github.io/easyproxy/zh-cn/guides/combos/)。
- **任意模型上的子代理。** 把路由模型放进 Codex 的子代理选择器，支持 v1/v2 表面控制和回退链。详见[子代理指南](https://aquilaxk.github.io/easyproxy/zh-cn/guides/sub-agent-surface/)。
- **登录一次，或直接接入 API 密钥。** xAI、Anthropic 和 Kimi 支持 OAuth；也可转发 `codex login`、粘贴密钥，或使用 `${ENV_VAR}` 引用。
- **网页搜索与视觉边车。** 非 OpenAI 模型通过 ChatGPT 登录上的边车，获得真实的网页搜索和图片理解能力。
- **实时仪表板与日志。** 仪表板展示提供商、OAuth 状态、模型选择，以及带缓存令牌计数的实时请求日志。
- **干净退出。** `epx stop` 把 Codex 恢复为原始配置。
- **有界内存所有权。** 每一个长期缓存、环形缓冲区和协议翻译存储都有有限上限、字节预算或主动对账。配置重载后不会留下无界的 `Map` 或 `Set`。

<details>
<summary>内存所有权详情</summary>

EasyProxy 在下列类别中跟踪进程保留状态。每一类都有文档化的边界：

- **15 个保留存储**（请求日志、调试环、图片缓存、模型缓存、视觉
  描述、光标 blob、responses 续写等）按字节记账，并由应用自有的内存预算
  （默认 256 MiB）逐出；其中 native control replay 存储是固定的，
  不会被逐出。
- **4 个观测缓冲区**（翻译累加器、图片/OAuth/Grok 尾部）会监测飞行中的字节压力，
  但不做逐出。
- **32 个状态存储注册** 负责过期扫描（60 秒间隔）和配置世代对账，从而移除过期的
  提供商/账户键。
- **路径与指纹备忘**（工作区元数据、加固身份、安装盐、模式提示能力）使用按插入顺序的
  LRU 上限（8–128 条）。
- **模型缓存世代墓碑** 在对账后删除；全局世代递增阻止过期的飞行中发现重新填入已移除的
  提供商。
- **Lab 事件 id 去重** 在磁盘账本锁下运行，没有进程级 RAM 索引。

运行 `GET /api/system/memory`（带管理令牌）可检查实时保留字节、
逐出计数器和看门狗采样。

</details>

<a id="quick-start"></a>

## 快速开始

### 个人安装（CLI）

```bash
npm install -g --allow-scripts=bun easyproxy   # Node 18+；Bun 运行时会自动捆绑
epx start                         # 代理 + 仪表板：localhost:10100
```

使用 `epx service` 在后台运行。

打开 **http://localhost:10100**，在 Web 仪表板中完成所有配置：添加提供商（40 多个内置，或任意 OpenAI 兼容端点）、选择模型、管理账户。随时运行 `epx gui` 可重新打开仪表板。

### 连接你的工具

连接你正在使用的工具：

| 工具 | 连接方式 |
|---|---|
| Codex | 打开仪表盘 **Route** 页面上的 Codex 开关，然后照常运行 `codex`。在本地监听下，这会让 Codex 内置提供商指向代理。使用终端时，请在仪表盘添加提供商之前运行 `epx init` 并接受其 Codex 提示。 |
| Claude Code | 安装 `claude` CLI 后运行 `epx claude`。它会在需要时启动代理，并通过代理启动 Claude Code。 |
| Claude Desktop | 运行 `epx claude desktop`。全新安装时会为整个应用设置网关配置；已有的 first-party 设置会保持原样，可运行 `epx claude desktop apply --gateway` 明确切换。详见 [Claude Code 指南](https://aquilaxk.github.io/easyproxy/zh-cn/guides/claude-code/)。切换后请完全退出并重新打开 Claude Desktop。 |
| Grok Build | 在本地监听且启用 Grok 集成时，若 `~/.grok` 存在，`epx start` 会注册模型；在 Grok Build 中选择 `epx-*` 模型。远程配置请参见 [Grok Build 指南](https://aquilaxk.github.io/easyproxy/zh-cn/guides/grok-build/)。添加提供商后，重启代理（或在启用 Codex 自启动时运行 `epx ensure`）以刷新列表。 |
| 有托管集成的工具 | 使用仪表盘 **Route** 页面，或运行 `epx integration client enable --client <id>`。 |
| 其他工具 | 将自定义 OpenAI 兼容 base URL 设为 `http://localhost:10100/v1`，或将 Anthropic base URL 设为 `http://localhost:10100`。 |

[客户端支持页面](https://aquilaxk.github.io/easyproxy/zh-cn/reference/client-support/)列出了各工具的接入方式及所用协议。

<details>
<summary><b>桌面应用（测试版）</b></summary>

桌面应用把同一个代理和仪表板装进原生窗口，附带系统托盘和内置的 `epx`。
它会连接已在运行的代理，或启动自带的代理；仪表板仍使用代理端口
（未另行配置时为 **http://localhost:10100**）。从
[最新发布版本](https://github.com/AquilaXk/easyproxy/releases/latest)中选择适合你平台的文件：

| 平台 | 文件 | 说明 |
|---|---|---|
| macOS 14+（Apple Silicon） | `EasyProxy-<version>-macos-arm64.dmg` | 暂未签名和公证（Apple Developer ID 签名将在之后加入）。如果 macOS 阻止首次启动，请打开 **系统设置 → 隐私与安全性**，点击 **仍要打开**；macOS 15+ 上右键 → 打开已不再有效。替代方式：`xattr -dr com.apple.quarantine /Applications/EasyProxy.app` |
| macOS 14+（Intel） | `EasyProxy-<version>-macos-x64.dmg` | 独立 Intel x64 构建；签名前首次启动步骤相同 |
| Windows (x64) | `EasyProxy-<version>-windows-x64.msi` | 正在通过 SignPath Foundation 推出代码签名（[代码签名政策](https://aquilaxk.github.io/easyproxy/zh-cn/reference/code-signing/)）；在版本签名之前，SmartScreen 会询问一次，选择 **更多信息 → 仍要运行** |
| Linux (x86_64) | `EasyProxy-<version>-linux-x86_64.AppImage` 或 `-linux-amd64.deb` | 托盘需要支持 AppIndicator 的桌面环境 |

每个文件在发布页面上都带有对应的 `.sha256`，且不带版本号的安装包别名（`EasyProxy-macos-arm64.dmg`、`EasyProxy-macos-x64.dmg`、`EasyProxy-windows-x64.msi`、`EasyProxy-linux-x86_64.AppImage`、`EasyProxy-linux-amd64.deb`）在 `/releases/latest` 指向同一套经过校验的构建产物。在 macOS 14+ 上，应用还附带一个
WidgetKit 扩展，可显示代理状态、今日用量和提供商配额；它所呈现的快照模型位于
[`app/`](../app)（`MenuBarCore`）。如需自行构建应用，先在仓库根目录运行
`bun install && bun run build:gui`，然后在
`desktop/` 中运行：macOS 上用 `bun install && bun run prepare-sidecar && bun run prepare-widget && bun run build:local`，Windows 和 Linux 上用 `bun install && bun run prepare-sidecar && bun run build:local`（小组件步骤只能在 macOS 上执行）。
[桌面应用指南](https://aquilaxk.github.io/easyproxy/zh-cn/guides/desktop-app/)和
[macOS 菜单栏应用指南](https://aquilaxk.github.io/easyproxy/zh-cn/guides/macos-menu-bar/)介绍了首次启动，
[`CLI_CONSENT.md`](../CLI_CONSENT.md#where-things-are-installed)列出了写入磁盘的所有内容。

</details>

<details>
<summary><b>支持平台</b></summary>

| 操作系统 | 状态 | 服务管理器 | 桌面应用（测试版） |
|---|---|---|---|
| macOS (arm64 / x64) | 完整支持 | launchd | `arm64` / `x64` `.dmg` |
| Linux (x64 / arm64) | 完整支持 | systemd（用户单元） | x86_64 `.AppImage` / `.deb` |
| Windows (x64) | 完整支持 | 任务计划程序（隐藏） / 可选原生服务 (`--native`，WinSW) | x64 `.msi` |

CLI 安装需要 [Node](https://nodejs.org) 18+；桌面应用既不需要 Node 也不需要 Bun。Bun 运行时在 `npm install` 时一并捆绑，无需单独安装 Bun，Windows 上也不需要 WSL。如果 npm 拦截了捆绑运行时的安装脚本，请参见[安装文档](https://aquilaxk.github.io/easyproxy/zh-cn/getting-started/installation/)。

</details>

<details>
<summary><b>Docker Compose</b></summary>

本仓库提供摘要固定、非 root 的 Compose 构建。构建会根据所选 Git 快照自行生成并验证规范兼容性
清单。本地克隆需要 Git 和 Docker Compose；远程 Git 上下文需要 Docker Compose。两种方式都不需要
宿主机安装 Bun，也不需要准备步骤。通过 stdin 初始化一次数据面令牌，再启动 hub：

```bash
git clone https://github.com/AquilaXk/easyproxy.git
cd easyproxy
docker compose build
openssl rand -hex 32 | docker compose run --rm -T hub bun run docker/bootstrap-token.ts
docker compose up -d
curl --fail --silent http://127.0.0.1:10100/healthz
curl --fail --silent http://127.0.0.1:10100/readyz
```

默认主机绑定是 `127.0.0.1:10100`。远程暴露需要显式
`EASYPROXY_BIND_ADDRESS=<LAN-or-Tailscale-IP> docker compose up -d`；`0.0.0.0` 会选择加入
全部主机接口。用防火墙和经过认证的 TLS/tailnet 前端限制访问。
生成的 JSON 保持未跟踪。构建上下文只接收 `.git/index` 和 `.git/HEAD`，也就是
`git ls-files` 读取的清单；其大小约为 1 MB，而不是完整的对象存储。这些文件只能通过只读挂载
在构建专用的清单阶段中看到，因此没有任何 `COPY` 会包含 `.git`。宿主机上已有的清单只有在
通过验证后才会被接受；否则构建会自行生成。构建会拒绝过期清单、缺失或不匹配的文件、额外源文件以及符号链接。
它会核对构建上下文和复制进运行时的每个已记录 SHA-256，包括
`package.json`、`bun.lock`，以及被明确纳入的 `scripts/model-metadata.source.json`。

远程 Git 上下文需要 BuildKit 保留 Git 元数据。以下 Compose 构建片段会选择远程快照，
并传入所需的内置参数：

```yaml
services:
  hub:
    pull_policy: build
    build:
      context: https://github.com/AquilaXk/easyproxy.git#main
      dockerfile: Dockerfile
      target: runtime
      args:
        BUILDKIT_CONTEXT_KEEP_GIT_DIR: "1"
```

令牌和可变状态留在 `epx-state` 命名卷中；镜像、Compose 文件、环境或 shell 参数里
都不会放入任何凭证。提供商配置、经认证的验收检查、远程管理和回滚，见
[Remote Hub 部署指南](https://aquilaxk.github.io/easyproxy/zh-cn/guides/remote-hub/)。

</details>

<details>
<summary><b>从源码安装（最新 main）</b></summary>

**macOS / Linux：**

```bash
curl -fsSL https://bun.sh/install | bash
git clone -b main https://github.com/AquilaXk/easyproxy.git
cd easyproxy && ~/.bun/bin/bun install
~/.bun/bin/bun run build:gui
~/.bun/bin/bun run src/cli/index.ts start
```

**Windows (PowerShell)：**

```powershell
irm bun.sh/install.ps1 | iex
git clone -b main https://github.com/AquilaXk/easyproxy.git
cd easyproxy; bun install
bun run build:gui
bun run src/cli/index.ts start
```

源码安装运行最新的 `main` 分支。内存所有权补丁、运行时 GC 改进以及尚未发布的修复
会先在这里出现，再进入 npm 包。

</details>

<details>
<summary><b>面向 agent</b></summary>

```bash
npm install -g --allow-scripts=bun easyproxy
epx start     # 或 `epx service`
epx init      # 交互式设置：写入 ~/.easyproxy/config.json 并接入 Codex
```

`epx init` 从不启动代理；先启动或后启动均可，不过 `epx provider add`、`epx combo set` 这类无头命令会连接**正在运行的**代理，无法访问时以非零状态退出。`epx status` / `epx doctor` / `epx health` 报告运行状态。

> **正在安装或运行 easyproxy 的代理：** 请阅读
> [`CLI_CONSENT.md`](../CLI_CONSENT.md)。交互式 `epx start` 可能会询问一次是否为
> 本仓库加星。那是用户的决定，绝不是代理的决定。CLI 会在代理驱动的运行中抑制该提示，
> API 则以 `403 agent_consent_required` 拒绝它们。

</details>

## 模型路由

用 `provider/model` 语法指向任意已配置的提供商和模型：

```bash
codex -m "anthropic/claude-opus-5" "解释这个 stack trace"
codex -m "google/gemini-3-pro" "为 auth.ts 写单元测试"
codex -m "ollama/llama3" "重构这个 function"
```

省略 `provider/` 前缀则使用默认提供商，或按模型名模式自动匹配。
包含 `/` 的提供商模型 id 会把内部斜杠别名为 `-` 再对外暴露；带全部斜杠的原始形式
仍然可用。详情：[模型路由文档](https://aquilaxk.github.io/easyproxy/zh-cn/guides/model-routing/)。

<details>
<summary><b>JEV Auto 路由（可选）</b></summary>

TypeSafe JEV 可以为显式启用的 Combo 选择首个模型和推理强度，普通模型选择器和所有直连路由保持不变。
通过 `epx login jev`、**Providers → TypeSafe JEV → Add API key** 或 `TYPESAFE_API_KEY`/`JEV_API_KEY`
添加凭据。然后打开 **Models → Combos → Create JEV Auto**，选择允许的目标模型，并为每个目标勾选
JEV 可选的推理强度。未改动强度设置的目标允许该模型当前声明的全部强度。

JEV 只用于 `jev-auto`，且每次逻辑模型调用只咨询一次。缺少凭据、网络失败或决策无效时，会回退
（fail-open）到当前第一个可用目标；调用方取消仍会取消请求。自动化测试使用模拟的 TypeSafe 端点，
不验证真实的 JEV 账户。

JEV Combo 也可以改用自托管的决策模型，例如无需密钥的 Ollama `tev1`：添加一个 `baseUrl` 为完整
`/v1/systemone` 端点的 `jev-decision` 提供商，并将其设为 Combo 的 `decisionProvider`。TypeSafe 凭据
绝不会发送到该端点。详见[自托管决策模型](https://aquilaxk.github.io/easyproxy/zh-cn/guides/combos/)。

</details>

## 提供商与适配器

OpenAI（ChatGPT 登录或 API 密钥）、Anthropic、Google Gemini、xAI、Kimi、Azure OpenAI、Ollama
（本地 + Cloud）、Cursor（实验性），以及每一个 OpenAI 兼容端点，还有 DeepSeek、
Groq、OpenRouter、OpenGateway、Together、Fireworks、Cerebras、Mistral、Hugging Face、NVIDIA NIM、MiniMax、
Qwen Cloud、Qoder Global 和 CN（官方 PAT + CLI）、SiliconFlow 等。完整列表：`epx init` 或
[提供商文档](https://aquilaxk.github.io/easyproxy/zh-cn/guides/providers/)。

## CLI

```bash
epx init                       # 交互式设置（写入配置、接入 Codex、提供 shim）
epx start [--port 10100] [--socks5 [host:port] | --socks5-off]  # SOCKS5 默认为 socks5://127.0.0.1:10808
epx stop                       # 停止并恢复原生 Codex
epx service [install|repair|restart|start|stop|status|uninstall|remove]  # 后台服务
epx codex-shim install         # 每当启动 `codex` 时按需启动代理
epx health [--json]            # 检查代理即时存活
epx ready [--json] [--wait [--timeout <seconds>]]  # 检查同步后就绪
epx status                     # 代理是否在运行？
epx gui                        # 打开 Web 仪表板
epx provider <...>             # 管理提供商（list/add/edit/test/remove）
epx account <...>              # 管理 ChatGPT 账户与 API-key 池
epx combo <...>                # 管理故障转移 / round-robin combo
epx v2 <...>                   # 多智能体 v1/v2 表面控制
epx update [--tag preview]     # 更新 easyproxy
```

首选端口被占用时，启动会停止并指出占用者，而不会改用其他端口，因此绝不会在第一个代理旁留下另一个
运行中的代理。请释放该端口，或用 `--port` 指定其他端口。完整参考：[CLI 文档](https://aquilaxk.github.io/easyproxy/zh-cn/reference/cli/)。

<details>
<summary><b>健康与就绪</b></summary>

`GET /healthz` 报告代理即时存活。未经认证的 `GET /readyz` 端点以经过净化的 JSON 身份
`{service, version, uptime, pid, port, status}` 报告同步后就绪。
`status` 为 `ready` 时返回 `200`；`pending` 和终态 `failed` 返回 `503`，并带
`Retry-After: 1`。

`epx ready [--json] [--wait [--timeout <seconds>]]` 默认只探测一次。`--wait` 默认最多轮询
45 秒，但一旦观察到终态 `failed` 立即退出；
`--timeout <seconds>` 设定 1–300 秒上限，必须配合 `--wait`，且只接受正整数。CLI `--json` 输出为
`{ready, status, pid, port}`，其中 `status` 为 `ready`、`pending`、`failed` 或 `unreachable`。

| 退出码 | 结果 |
| --- | --- |
| `0` | 就绪 |
| `1` | 未就绪：pending、failed、超时或不可达 |
| `64` | 参数无效 |

没有 `/readyz` 的旧代理会 fail-closed 为 `unreachable` 并以退出码 1 结束，而 `epx health`
保持兼容。

</details>

### 自动启动：service 与 shim

使用 **service**（`epx service`）得到崩溃后会重启的常驻代理。使用
**shim**（`epx codex-shim install`）做轻量按需启动，无需后台守护进程。
用 `epx service uninstall` / `epx codex-shim uninstall` 移除它们。

### 卸载

```bash
epx uninstall                  # 停止、移除 service/shim、恢复原生 Codex、清理状态
npm uninstall -g easyproxy
```

## 远程访问

默认情况下 easyproxy 绑定到 `127.0.0.1`，无需额外认证。绑定超出
回环（`"hostname": "0.0.0.0"`）**必须**提供 bearer 令牌：没有
`EASYPROXY_API_AUTH_TOKEN` 时代理会拒绝启动，并且每个客户端请求都必须把它放在
`x-easyproxy-api-key` 中。详情：[配置参考](https://aquilaxk.github.io/easyproxy/zh-cn/reference/configuration/)。

<details>
<summary><b>ChatGPT 账户池（高级）</b></summary>

面向高级用户的自托管选项。启用前请先查看各提供商的条款。

easyproxy 还能为 Codex 认证管理一个 **ChatGPT 账户池**。添加多个 ChatGPT / Codex 账户，
在仪表板中刷新它们的 5 小时 / 每周 / 30 天配额。在配额路由下，新会话可以使用
使用量最低的健康账户；round-robin 和 fill-first 则各自使用自己的策略。现有 Codex
线程通常会保持对启动它的账户的亲和性，因此长时间的 SSH、tmux 或移动端连接的会话
不会在对话中途跳账户，不过配额重新评估、故障转移、账户排除、亲和性过期，或
401/403 与 429 恢复仍可能重新绑定。给账户设定选择顺序，以便其中某个账户（如你的
Codex Desktop 登录）只在其他账户耗尽后才被选中。

- **池化 ChatGPT 账户：** 线程亲和性、感知配额的自动切换、冷却以及
  fail-closed 认证处理。

  > **提供商政策说明：** 账户池仅用于路由和运行韧性；它不保证能避开提供商的速率限制、
  > 执法、停用或其他账户处置。EasyProxy 不支持用额外账户规避提供商限制，也不支持
  > 在人与人之间共享账户凭证。你有责任遵守各提供商的现行条款。见
  > [Codex Auth 账户池指南](https://aquilaxk.github.io/easyproxy/zh-cn/guides/web-dashboard/)
  > 以及 [OpenAI 现行使用条款](https://openai.com/policies/terms-of-use/)。

</details>

## 开发

源码开发需要 `PATH` 上的 `bun` CLI。已发布的 npm 包为已安装的 `epx` 命令捆绑自己的 Bun
运行时；包脚本也可能通过这个捆绑依赖解析 Bun。

```bash
git clone https://github.com/AquilaXk/easyproxy.git
cd easyproxy
bun install
bun run typecheck
bun run test
```

## 文档

公开文档由 [`docs-site/`](../docs-site) 构建，并发布到 **[aquilaxk.github.io/easyproxy](https://aquilaxk.github.io/easyproxy/zh-cn/)**：

- [安装](https://aquilaxk.github.io/easyproxy/zh-cn/getting-started/installation/)
- [提供商](https://aquilaxk.github.io/easyproxy/zh-cn/guides/providers/)
- [模型路由](https://aquilaxk.github.io/easyproxy/zh-cn/guides/model-routing/)
- [组合](https://aquilaxk.github.io/easyproxy/zh-cn/guides/combos/)
- [子代理界面](https://aquilaxk.github.io/easyproxy/zh-cn/guides/sub-agent-surface/)
- [网页控制台](https://aquilaxk.github.io/easyproxy/zh-cn/guides/web-dashboard/)
- [桌面应用](https://aquilaxk.github.io/easyproxy/zh-cn/guides/desktop-app/)
- [Remote Hub 部署](https://aquilaxk.github.io/easyproxy/zh-cn/guides/remote-hub/)
- [CLI 参考](https://aquilaxk.github.io/easyproxy/zh-cn/reference/cli/)
- [配置参考](https://aquilaxk.github.io/easyproxy/zh-cn/reference/configuration/)

维护者 source-of-truth 笔记位于 [`structure/`](../structure)，安全报告见 [`SECURITY.md`](../SECURITY.md)。
未公开的漏洞请通过
[GitHub 私有漏洞报告](https://github.com/AquilaXk/easyproxy/security/advisories/new)
私下报告，不要开公开 issue。
这个表单是唯一的技术渠道，没有安全邮箱。后续沟通都留在这份私有报告里；公开 issue 只能用来协调，不能放
漏洞细节。确认收到报告不等于已经分诊，也不承诺首次响应的时限。

## 反馈

发现了错误或缺少功能？请在 [GitHub Issues](https://github.com/AquilaXk/easyproxy/issues) 提交反馈，或查阅[文档](https://aquilaxk.github.io/easyproxy/zh-cn/)。如果 EasyProxy 帮你节省了时间，点一颗星能让更多人发现它。

## 赞助

EasyProxy 免费且开源。赞助将用于支持开发时间和测试所需的模型令牌费用：[github.com/sponsors/AquilaXk](https://github.com/sponsors/AquilaXk)。

### 支持者

虚位以待：[成为赞助者](https://github.com/sponsors/AquilaXk)。

## 代码签名政策 (Code signing policy)

Windows 二进制文件正在改用 Authenticode 签名。推出进度、签名验证方法和完整政策见 [Windows 代码签名指南](https://aquilaxk.github.io/easyproxy/zh-cn/reference/code-signing/)。

Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

- Committers and reviewers: [AquilaXk](https://github.com/AquilaXk)
- Approvers: [AquilaXk](https://github.com/AquilaXk)
- Privacy: easyproxy sends one anonymous daily usage summary (a per-day install hash that changes daily, version, release channel, platform, install channel, provider kind, coarse model family, active minutes and request, token and error counts; never prompts, model outputs, keys, accounts, hostnames or paths) to telemetry.easyproxy.me, and only after the person installing or operating it has seen the notice in the dashboard or an interactive CLI prompt and has not declined. It can be turned off in that notice, in the Windows installer ("Send anonymous usage statistics", checked by default), in Proxy details, or with epx telemetry disable, EPX_TELEMETRY=0 or DO_NOT_TRACK=1. Only project-wide aggregates of this anonymous data are public. A separate public leaderboard profile is off unless you connect one yourself (dashboard Home or epx telemetry profile connect); it shares only a chosen handle, display name and colour and your daily request, token and model-family totals, never your anonymous telemetry ID, and disconnecting deletes it. Everything else goes only to the providers and services you configure. See the [telemetry guide](https://aquilaxk.github.io/easyproxy/zh-cn/guides/telemetry/).

## 免责声明

easyproxy 是一个独立的社区维护项目，**与 OpenAI、Anthropic 或任何其他提供商无关，也未获得其认可。**

某些提供商（尤其是 Anthropic Claude）可能会暂停或限制通过第三方代理路由 API 流量的账户。**使用风险自负 (UAYOR)。** 在连接提供商之前，请查阅其服务条款以确认是否允许基于代理的访问。easyproxy 维护者不对上游提供商采取的任何账户操作承担责任。

## 许可证

EasyProxy 基于 [MIT 许可证](../LICENSE)发布。第三方组件保留其各自的许可证，详见 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)。
