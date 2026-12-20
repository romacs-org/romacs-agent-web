<p align="center">
  <a href="https://romacs.org/"><img src="https://raw.githubusercontent.com/romacs-org/.github/main/profile/romacs.svg" width="200" alt="Romacs"></a>
</p>

<h1 align="center">Romacs Server</h1>

<p align="center">Your Romacs agents on your phone.</p>

<p align="center"><a href="#setup"><strong>Setup</strong></a> · <a href="https://romacs.org/">Romacs</a> · <a href="https://romacs.org/about">About</a> · <a href="#commands-and-media">Commands</a> · <a href="#how-it-fits-together">How it works</a></p>

[![Mobile views of the Romacs session board, a live agent conversation and the M-x command picker](mobile.png)](mobile.png)

Inspired by [T3 Code](https://github.com/pingdotgg/t3code). The main goal
is to make [Romacs](https://romacs.org/) agent sessions usable on mobile.
Start a session at your desk, answer a question from your phone and pick
up where you left off when you get back.

From left to right, the screenshot shows a few sample sessions.

- The board puts questions and approval requests at the top.
- Tap a session to follow the reply, check on subagents or send a message.
- Tap **M-x** to switch sessions, change models or start a new chat.

## How it fits together

Your agents run on the machine running Romacs. The browser connects over
your Tailscale network and speaks the
[Romacs agents protocol](https://github.com/romacs-org/romacs/blob/master/doc/agent-protocol.org)
(`romacs-agents/1`) directly.

```
phone ──https──▶ tailscale serve ──▶ server.py ──/agents──▶ romacs-relay ──▶ Romacs agents service
                                        └── static files (web/)
```

The server uses the Python standard library. The browser loads ES modules
directly from `web/`. There is no build step.

- `server.py` listens on `$XDG_RUNTIME_DIR/romacs-tailnet/http.sock`,
  serves the client and pipes WebSocket traffic to `romacs-relay`.
  `media.py` handles local files and byte ranges. `workflows.py` reads
  workflow journals.
- `app.js` connects navigation and user actions to the service.
  `protocol.js` handles transport. `session.js` merges paged history,
  live events and the worker roster for the open conversation.
- `list.js` derives board order, labels and counts from session snapshots.
  `board.js` updates the corresponding DOM rows. Replace changed row
  objects instead of mutating them so the board can reuse unchanged rows.
- `chat.js` renders the transcript. `rows.js` formats tool calls and
  `output.js` tracks their live previews. `markdown.js` reuses completed
  blocks during streaming and renders the whole reply on completion.
- `pending.js` derives approval choices and answer payloads and keeps
  input state per request. `media.js` classifies attachments and extracts
  local references. `images.js` handles previews, uploads and playback.

## Commands and media

Tap **M-x** or press Alt+X or Ctrl/Cmd+K outside text fields. Type part of a command,
project or session title. Use arrows or Ctrl+N/P to choose, Enter to
run, and Escape or Ctrl+G to cancel. Ctrl/Cmd+Enter sends a message.

When the service advertises completion, type `@` for paths and live
buffers, `$` for skills, or `#` for GitHub issues and pull requests.
Choose `#fetch` or `#refresh` to contact GitHub. Start a line with `/`
for commands and pickers. Before a session starts, only pickers are
available under `/`.

Tap a suggestion or use the arrow keys and Enter or Tab. Escape dismisses
the list. Choosing a suggestion never sends the draft. Live references
belong to the Romacs instance serving the connection.

Use the attachment button, paste or drop files into either composer.
Supported formats and per-file upload limits are

- PNG, JPEG, GIF and WebP up to 20 MiB
- WAV, MP3, Ogg audio and M4A up to 50 MiB
- MP4 and WebM video up to 100 MiB

Playback depends on the browser's codecs. The server checks signatures
and serves audio and video byte ranges for seeking. It can read supported
files on the host outside the upload directory, including paths in agent replies.

Files upload immediately to `$XDG_CACHE_HOME/romacs-tailnet/uploads`
(default `~/.cache/romacs-tailnet/uploads`) and remain there until removed
on the host, even if you discard a draft. Removing files breaks old links.
Existing chats send images through the protocol's images field. Audio,
video and all first-message attachments go into the prompt as local
Markdown links. The agent needs access to those paths and suitable tools.

## Browser storage

The browser stores the project picker and a session board snapshot in
IndexedDB. This includes session titles, paths and activity. After the
service confirms its generation, the client can show the saved board
while fetching changes since its revision. Clearing site data removes
the snapshots. If storage is unavailable the client requests the full list.

Unsent text is stored in this browser’s local storage per conversation.
New chats have a separate draft and remember their project and model.
Unsent attachments are not restored on reload. Select text in an assistant reply and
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
The server caches summaries of unchanged files in memory.
It returns counts, identifiers, labels, phases, last observed tools and
update times. Tool arguments, output and prompts stay on the host.

Pending means a start has no recorded end. An interrupted workflow may
stay pending. The age shows when the worker file last changed. This
supplement requires local access to both sets of files and depends on
Claude's journal format. It leaves the board and editor state alone.

## Checks

From the checkout, use Python 3.10+ and a recent Node.js (22.12+).

```sh
python3 -m unittest discover -s tests
node --test tests/*.test.mjs
```

Test formatting, state transitions and protocol payloads with plain data.
Use the [Chromium tests](tests/browser/README.md) for focus, gestures,
playback and DOM updates. They use a simulated relay and need no login.

## Setup

Use Python 3.10+, systemd user services and Tailscale Serve on an untagged
device. The user service needs `tailscale` on PATH. The HTTP server uses
the device owner's login from `tailscale status --json` and caches it
until restart. Use that same login in
`${XDG_CONFIG_HOME:-$HOME/.config}/romacs/relay.json` as
`{"allow":["LOGIN"]}`. The relay checks this separately for WebSockets.
Adding another login there does not grant access to the web UI.

The Romacs installer links `~/.local/bin/romacs-relay` when included
in the distribution. If missing, build the matching source with
`cargo build --release --locked -p romacs-relay` and symlink the
release binary to that path. Avoid replacing installer-managed links.

Keep the checkout at `~/.local/share/romacs-agent-web` or symlink that
path to it. Start the agents service in Romacs with
`M-x romacs-agent-service-start` if needed. The relay's serve command
requires an existing service. For headless operation see the Romacs
agent protocol guide. Check `tailscale serve status` before assigning
port 443.

```sh
cd "$HOME/.local/share/romacs-agent-web"
systemctl --user enable --now "$PWD/romacs-relay.service" "$PWD/romacs-tailnet.service"
sudo tailscale serve --bg --https=443 "unix:${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/romacs-tailnet/http.sock"
```

Open `https://HOST.TAILNET.ts.net/` on a device signed into Tailscale as the
device owner.  It installs as an app from the browser menu.

## License

GPL-3.0-or-later; see `LICENSE`.
