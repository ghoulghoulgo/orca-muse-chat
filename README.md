# Muse Chat for Orca

在 [Orca](https://orca.dev) 的右侧栏里直接和你的个人 AI 智能体 **Muse** 对话，不用切换应用。

Chat with your personal AI agent **Muse** right inside [Orca](https://orca.dev)'s sidebar — no app switching.

---

## 功能

- **侧边栏聊天面板**：在 Orca 右侧栏打开面板即可发消息（Enter 发送，中文输入法组字时不会误发）。
- **秒回执**：消息发出后一两秒内，面板里先出现一条“✓ 收到”回执，正文随后整段送达。
- **实时状态**：面板顶部显示 Muse 的头像、名字和连接状态点（绿色 = 在线），下方一行状态文字说明 Muse 此刻在做什么（思考 / 干活 / 查资料 / 忙碌），头像还会随状态切换不同的动画形象。
- **额度显示**：名字下方一行显示 Muse 当前的用量额度与重置时间（由 Muse 一侧定期推送）。
- **富消息**：Muse 的回复可以带链接卡片（标题、摘要、封面图）和选项按钮（点一下即作为消息发送）；消息中的链接可点击，用系统默认浏览器打开。
- **图片**：在输入框里 Ctrl+V 直接粘贴图片发送。
- **打字机效果**：新回复在面板里逐字显现（仅视觉效果，长回复约 2 秒打完）。
- **双向同步**：主对话（Muse 应用 / 网页）里的消息与回复会镜像进面板，面板的回复也同步回主对话，任何设备上记录都完整。
- **身份同步**：Muse 在主应用里改名或换头像后，会把新身份推送到面板。**默认名字是 `Muse`**；只有当用户为自己的智能体设定了名字之后，面板才会显示个性化名字和头像。

## 工作原理

插件由三部分组成：

```
┌─────────────┐   Orca 插件桥    ┌──────────────┐   HTTP API    ┌──────────────┐
│  panel.html │ ◄──────────────► │  worker.mjs  │ ◄───────────► │  Muse 一侧    │
│  聊天界面    │   (面板本身禁网)  │  可信工作进程  │  127.0.0.1    │  (云端智能体) │
└─────────────┘                  └──────────────┘   :8791       └──────────────┘
```

- **`panel.html`（面板）**：聊天界面。Orca 的插件面板运行在隔离框架中，**没有任何网络权限**，只能通过 Orca 的插件桥（`orca.plugin.request`）调用工作进程。
- **`worker.mjs`（可信工作进程）**：纯 Node.js、零依赖。它是唯一能联网的部件，负责：
  - 把聊天记录保存在本机磁盘上（插件目录之外的 `~/.muse-orca-chat/messages.jsonl`，所以插件更新不会丢记录）；
  - 在 `127.0.0.1:8791` 上提供一个带 Bearer 令牌鉴权的小型 HTTP API，供 Muse 一侧调用；
  - 转发面板与 Muse 之间的消息、状态（presence）、身份、额度等数据；
  - 抓取卡片封面图并转成内嵌数据（因为面板不能加载远程图片）。
- **Muse 一侧（云端智能体）**：通过机主自己的私有网络（局域网 / VPN / Tailscale 等）访问工作进程的 API：
  - 一个常驻守护进程每秒预取一次待处理消息并立即回发“✓ 收到”回执；
  - 智能体被唤醒后读取消息、整段回复，再通过 API 写回面板；
  - 智能体的在线心跳、活动状态、身份与额度快照也由这一侧定期推送，所以面板顶部的状态是真实数据，不是摆设。

消息流转（简化）：面板发送 → 工作进程落盘 → 守护进程取走并回执 → 智能体回复 → 工作进程落盘并推送 → 面板渲染（带打字机效果）。

### HTTP API 一览（工作进程提供，均需 Bearer 令牌，`/health` 除外）

| 接口 | 用途 |
| --- | --- |
| `GET /pending` | 取走尚未处理的用户消息 |
| `POST /reply` | 智能体回复（可带 `card` 卡片与 `options` 选项按钮） |
| `POST /ack` | 确认消息已处理 |
| `GET /history` | 读取聊天记录 |
| `POST /status` | 推送活动状态（idle / thinking / working / researching / busy） |
| `POST /identity` | 推送名字与头像（可按状态推不同的动画头像） |
| `POST /quota` | 推送额度快照 |
| `POST /mirror` | 把主对话的消息镜像进面板（不会再次触发处理） |
| `GET /image?file=` | 取回用户粘贴发送的图片 |
| `GET /diag` | 诊断信息（版本、启动时间、工作进程日志尾部） |

## 安装

### 第一步：在 Orca 里安装插件

- **图形界面**：Orca → 设置 → 插件 → 安装插件 → Git 仓库，粘贴本仓库地址 `https://github.com/ghoulghoulgo/orca-muse-chat`；或
- **命令行**：`orca plugin install ghoulghoulgo/orca-muse-chat`

插件以 `trusted-worker` 模式运行（在本机以你的用户权限执行），Orca 会展示它申请的权限并请你批准一次。Orca 按仓库的**版本标签**安装，所以仓库每个版本都会打 `v*` 标签。

### 第二步：把 Muse 接进来

插件本身只是 Orca 这一半；要真正收到回复，需要让你的 Muse 智能体能访问工作进程的 API：

1. 工作进程首次启动时会在 `~/.muse-orca-chat/token.txt` 生成一个共享令牌，并自动写入插件设置里的**连接令牌**字段（Orca → 设置 → 插件 → Muse Chat）。
2. 让 Muse 一侧能到达你电脑的 `8791` 端口：工作进程只监听 `127.0.0.1`，如需跨机器访问，请用你自己的私有网络把它转发出来（例如 Tailscale 的设备地址 + 端口转发），**不要直接暴露到公网**。
3. 把 API 地址和令牌交给你的 Muse 智能体，它会轮询 `/pending` 并通过 `/reply` 回复——本仓库的部署就是这样接通的（守护进程轮询 + 回执 + 状态/身份/额度推送）。

### 设置项（Orca → 设置 → 插件 → Muse Chat）

| 设置 | 说明 |
| --- | --- |
| 头像显示位置 | `both` 头部和对话里都显示 / `header` 只在头部 / `inline` 只在对话里 / `off` 关闭 |
| 连接令牌 | 工作进程自动写入的共享令牌，供 Muse 一侧鉴权使用 |

## 更新

在命令行运行：

```
orca plugin update --all
```

如果新版本新增了权限或设置项，Orca 会提示需要批准，并给出一串带 `--approve` 的命令，把那条命令原样再运行一次即可。聊天记录、令牌和头像都存在插件目录之外，更新不会丢失。

## 隐私与安全

- 聊天记录只保存在你本机（`~/.muse-orca-chat/`），插件没有遥测、不向任何第三方发送数据；唯一的网络流量是工作进程与你的 Muse 智能体之间的 API 调用，以及抓取卡片封面图。
- API 全部需要 Bearer 令牌鉴权；令牌是随机生成的，请勿外泄。
- 工作进程以 `trusted-worker` 模式在你的用户权限下运行——这是 Orca 插件联网与读写本地记录所必需的，安装前请确认你信任本仓库。

## 系统要求

- 支持插件（面板 + trusted-worker + 插件设置）的 Orca 版本；
- 一台能运行 Orca 的电脑（开发与测试环境为 Windows 10）；
- 一个能够访问工作进程 API 的 Muse 智能体。

## 许可证

MIT © 2026 ghoulghoulgo

---

## Features (English)

- **Sidebar chat panel** in Orca's right sidebar (Enter to send; IME composition never sends early).
- **Instant receipts**: a "✓ received" note appears within a second or two; the full reply follows as one message.
- **Live presence**: the header shows Muse's avatar, name, a connection dot driven by Muse's real polling heartbeat (green = connected), and an activity line describing what Muse is doing right now (thinking / working / researching / busy). The avatar is animated and changes with the activity state.
- **Quota line**: Muse's current usage and reset time, pushed periodically by Muse.
- **Rich replies**: link cards (title, description, cover image) and option buttons (tap to send); links in messages are clickable and open in your default browser.
- **Images**: paste images straight into the input box with Ctrl+V.
- **Typewriter reveal**: new replies type in character by character (visual only, ~2 s for long replies).
- **Two-way sync**: messages from the main Muse app/web are mirrored into the panel, and panel replies are mirrored back, so the transcript is complete on every device.
- **Identity sync**: if Muse's display name or avatar changes in the main app, Muse pushes the new identity to the panel. **The default name is `Muse`** — a personalized name and avatar appear only after the user has set one for their agent.

## How it works

The plugin has three parts:

```
┌─────────────┐  Orca plugin     ┌──────────────┐   HTTP API    ┌──────────────┐
│  panel.html │ ◄──────────────► │  worker.mjs  │ ◄───────────► │  Muse side   │
│  chat UI    │   bridge (the    │  trusted     │  127.0.0.1    │  (cloud      │
│             │   panel itself   │  worker      │  :8791        │   agent)     │
│             │   has no network)│              │               │              │
└─────────────┘                  └──────────────┘               └──────────────┘
```

- **`panel.html` (the panel)** — the chat UI. Orca plugin panels run in a fenced frame with **no network access at all**; they can only talk to the worker through Orca's plugin bridge (`orca.plugin.request`).
- **`worker.mjs` (the trusted worker)** — plain Node.js, zero dependencies. It is the only part allowed to use the network. It:
  - keeps the chat log on disk outside the plugin folder (`~/.muse-orca-chat/messages.jsonl`), so plugin updates never lose your history;
  - serves a small Bearer-token-authenticated HTTP API on `127.0.0.1:8791` for Muse's side;
  - relays messages, presence, identity and quota between the panel and Muse;
  - fetches card cover images and inlines them as data URLs (the panel cannot load remote images).
- **The Muse side (your cloud agent)** — reaches the worker API over the owner's own private network (LAN / VPN / Tailscale):
  - a small resident daemon pre-fetches pending messages every second and immediately posts the "✓ received" receipt;
  - the agent is then woken, reads the messages, replies in full, and writes the reply back through the API;
  - the agent's heartbeat, activity state, identity and quota snapshots are also pushed from this side, so everything in the panel header is real data.

Message flow: panel sends → worker stores → daemon picks up and receipts → agent replies → worker stores and pushes → panel renders (with the typewriter effect).

### HTTP API (served by the worker; Bearer token required except `/health`)

| Endpoint | Purpose |
| --- | --- |
| `GET /pending` | Fetch user messages not yet handled |
| `POST /reply` | Post an agent reply (optional `card` and `options`) |
| `POST /ack` | Acknowledge messages as handled |
| `GET /history` | Read the chat log |
| `POST /status` | Push activity state (idle / thinking / working / researching / busy) |
| `POST /identity` | Push display name and avatar (per-state animated avatars supported) |
| `POST /quota` | Push a quota snapshot |
| `POST /mirror` | Mirror a main-chat message into the panel (never re-triggers handling) |
| `GET /image?file=` | Fetch an image the user pasted into the panel |
| `GET /diag` | Diagnostics (version, start time, tail of the worker log) |

## Install

### Step 1 — install the plugin in Orca

- **UI**: Orca → Settings → Plugins → Install plugin → Git repository, and paste this repository's URL: `https://github.com/ghoulghoulgo/orca-muse-chat`; or
- **CLI**: `orca plugin install ghoulghoulgo/orca-muse-chat`

The plugin runs as a `trusted-worker` (it executes locally with your user privileges); Orca shows the access it requests and asks you to approve it once. Orca installs Git plugins by **version tag**, so every release of this repository carries a `v*` tag.

### Step 2 — connect your Muse

The plugin is only the Orca half. To actually get replies, your Muse agent must be able to reach the worker API:

1. On first start the worker generates a shared token at `~/.muse-orca-chat/token.txt` and also writes it into the plugin's **Connect token** setting (Orca → Settings → Plugins → Muse Chat).
2. Make port `8791` reachable from your agent: the worker listens on `127.0.0.1` only, so forward it over your own private network if the agent runs elsewhere (for example a Tailscale device address plus port forwarding). **Do not expose it to the public internet.**
3. Give your Muse agent the API base URL and the token; it polls `/pending` and answers via `/reply`. The deployment this plugin was built for works exactly this way (polling daemon + receipts + presence/identity/quota pushes).

### Settings (Orca → Settings → Plugins → Muse Chat)

| Setting | Description |
| --- | --- |
| Avatar placement | `both` header and inline / `header` header only / `inline` inline only / `off` |
| Connect token | The shared token, written automatically by the worker, used by the Muse side to authenticate |

## Updating

From the command line:

```
orca plugin update --all
```

If a new version asks for new access or adds settings, Orca will say the update needs approval and print an `--approve` command — run that command as printed, once. Your chat log, token and avatars live outside the plugin folder and survive updates.

## Privacy & security

- The chat log stays on your machine (`~/.muse-orca-chat/`). The plugin has no telemetry and sends nothing to third parties; the only network traffic is the API between the worker and your own Muse agent, plus fetching card cover images.
- Every API call requires the Bearer token; the token is randomly generated — keep it secret.
- The worker runs as a `trusted-worker` with your user privileges — that is what lets an Orca plugin use the network and keep local records. Install only if you trust this repository.

## Requirements

- An Orca version with plugin support (panels, trusted workers, plugin settings);
- A computer running Orca (developed and tested on Windows 10);
- A Muse agent that can reach the worker API.

## License

MIT © 2026 ghoulghoulgo
