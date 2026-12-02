# Muse Chat for Orca

[**English**](README.md) | [简体中文](README.zh-CN.md)

Chat with your personal AI agent **Muse** right inside [Orca](https://orca.dev)'s sidebar — no app switching.

---

## Features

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

## Good to know

**Replies are not streamed.** Every message wakes Muse up from a cold start, so a reply needs a moment and then arrives as one whole message — not token by token like the Muse app or the web chat. (Fresh replies are revealed with a typewriter effect, but that is presentation only.)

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
