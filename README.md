# romacs-agent-web

Romacs agents on the go.  The goal is to follow, answer and start your
Romacs agent sessions from a phone or any browser, away from the editor.

It mirrors the Romacs agent chat: live streaming text, thinking, tool
calls, subagents and child threads, approvals, and the composer.  It
speaks the Romacs agents protocol (`romacs-agents/1`,
`doc/agent-protocol.org` in Romacs) directly from the browser, reached
over your Tailscale network.

```
phone ──https──▶ tailscale serve ──▶ server.py ──/agents──▶ romacs-relay ──▶ Romacs agents service
                                        └── static files (web/)
```

- `server.py`: serves `web/` and pipes `/agents` byte for byte to
  `romacs-relay`.  It listens on `$XDG_RUNTIME_DIR/romacs-tailnet/http.sock`.
- `romacs-relay` (ships with Romacs): checks the Tailscale login against
  `~/.config/romacs/relay.json` (`{"allow": ["LOGIN"]}`), then bridges the
  WebSocket to the agents service.
- `web/`: the client.  `protocol.js` is the connection, `app.js` the
  session list and followed session, `draft.js` the new-session view
  (t3code's draft thread), `chat.js` draws events as
  `romacs-agent-log.el` does, `rows.js` is `romacs-agent-rows.el`'s tool
  rows, and `markdown.js` renders assistant text.

## Setup

```
systemctl --user enable --now "$PWD/romacs-relay.service" "$PWD/romacs-tailnet.service"
sudo tailscale serve --bg --https=443 unix:$XDG_RUNTIME_DIR/romacs-tailnet/http.sock
```

Open `https://HOST.TAILNET.ts.net/` on a device signed into Tailscale as an
allowed login.  It installs as an app from the browser menu.

## License

GPL-3.0-or-later; see `LICENSE`.
