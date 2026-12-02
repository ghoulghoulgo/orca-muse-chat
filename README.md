# Muse Chat for Orca

A sidebar panel for [Orca](https://orca.dev) that lets you chat with **Muse**,
your personal AI agent, without leaving the editor.

Messages typed in the panel are stored by the plugin's worker on your machine;
Muse (running in the cloud) polls for them over a private
[Tailscale](https://tailscale.com) connection, replies into the same panel,
and mirrors the conversation both ways with the main Muse chat — so the
transcript is complete on every device.

## Features

- **Chat panel** in Orca's right sidebar (Enter to send).
- **Live presence**: the header shows Muse's avatar and name, a connection
  dot driven by Muse's real polling heartbeat (green = connected), and an
  activity line saying what Muse is doing right now
  (e.g. "researching…"), pushed by Muse as it works.
- **Instant receipts**: a small "✓ received" note appears in the panel within
  a second or two of sending, while the full reply is on its way.
- **Two-way sync**: messages and replies from the main Muse app/web are
  mirrored into the panel, and panel replies are mirrored back.
- **Identity sync**: when Muse's display name or avatar changes in the main
  app, Muse pushes the new identity to the panel, which updates to match.

## Install

In Orca: **Settings → Plugins → Install plugin → Git repository**, and paste
this repository's URL. The chat log, the shared token and the pushed avatar
live outside the plugin folder (`~/.muse-orca-chat/`), so updates never lose
your history.

## How it works

- `worker.mjs` — a trusted-worker process (plain Node.js, no dependencies).
  It keeps the chat log on disk and serves a small token-authenticated HTTP
  API on `127.0.0.1:8791` for Muse's side.
- `panel.html` — the chat UI; it talks to the worker only through Orca's
  plugin bridge (the panel itself has no network access).
- Muse's side reaches the worker through the owner's Tailscale network and
  authenticates with a shared token that the worker generates on first run
  and shows in the panel header for a one-time copy.

## Privacy

No third-party servers are involved: messages travel only between your
machine and your own Muse over your private network. The repository
contains no tokens, logs, or personal data.
