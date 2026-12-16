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
- `romacs-relay`: checks the Tailscale login against
  `~/.config/romacs/relay.json` (`{"allow": ["LOGIN"]}`), then bridges the
  WebSocket to the agents service.
- `web/`: the client.  `protocol.js` is the connection, `app.js` the
  session list and navigation, `session.js` the subscription and history,
  `activity.js` the worker panel, `draft.js` the new-session view
  (t3code's draft thread), `chat.js` draws events as
  `romacs-agent-log.el` does, `rows.js` is `romacs-agent-rows.el`'s tool
  rows, and `markdown.js` renders assistant text.

## Browser storage

The browser stores the project picker and a session board snapshot in
IndexedDB. This includes session titles, paths and activity. After the
service confirms its generation, the client can show the saved board
while fetching changes since its revision. Clearing site data removes
the snapshots. If storage is unavailable the client requests the full list.

Unsent text is stored in this browser’s local storage per conversation.
New chats have a separate draft and remember their project and model.
Image attachments are not saved. Select text in an assistant reply and
tap Quote to insert it into the draft without sending.

Up to four recent conversation histories and reading positions stay in
tab memory. Switching back displays the cached conversation immediately. Reopening
requests live state and checks the history cursor before merging updates.
Reloading the page drops these histories.

## Activity

The open session owns the live roster, approvals and queue. It starts
applying notifications once the open reply is complete. Older transcript
pages fill in names and tool calls without holding up live activity.

Claude Workflow can keep running after the parent turn completes. These
subagents have a separate journal outside the Romacs event stream.
For a visible Claude chat the client reads `/workflows?id=SESSION_UUID`
every five seconds. The owner-only endpoint resolves the current native
session through the local Romacs manifest. It reads Claude's workflow
journals and the last 32 KiB of each outstanding worker's transcript.
It returns counts, identifiers, labels, phases, last observed tools and
update times. Tool arguments, output and prompts stay on the host.

Pending means a start has no recorded end. An interrupted workflow may
stay pending. The age shows when the worker file last changed. This
supplement requires local access to both sets of files and depends on
Claude's journal format. It leaves the board and editor state alone.

## Checks

Run `python3 -m unittest discover -s tests` and `node --test tests/*.test.mjs`
with a current Node.js.

## Setup

The user services expect Python 3, Tailscale Serve and an executable
`~/.local/bin/romacs-relay`. The Romacs v0.2.0 Linux archives omit the
relay. If your installation lacks it, build it from the matching Romacs
source with `cargo build --release --locked -p romacs-relay` and install
the resulting `target/release/romacs-relay` at that path.

Keep this checkout at `~/.local/share/romacs-agent-web` or symlink that
path to your checkout. Add your Tailscale login to the allowlist in
`~/.config/romacs/relay.json` and check `tailscale serve status` before
routing HTTPS on port 443. Start the Romacs agents service, then run

```sh
cd "$HOME/.local/share/romacs-agent-web"
systemctl --user enable --now "$PWD/romacs-relay.service" "$PWD/romacs-tailnet.service"
sudo tailscale serve --bg --https=443 "unix:$XDG_RUNTIME_DIR/romacs-tailnet/http.sock"
```

Open `https://HOST.TAILNET.ts.net/` on a device signed into Tailscale as an
allowed login.  It installs as an app from the browser menu.

## License

GPL-3.0-or-later; see `LICENSE`.
