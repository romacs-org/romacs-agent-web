# Romacs Server guide

## Setup

Build the Rust server with `cargo build --release --locked`, and use systemd
user services and Tailscale Serve on an untagged device. The user service
needs `tailscale` on PATH. The HTTP server resolves the device owner's login
from `tailscale status --json` and caches it until restart. Put that same
login in `${XDG_CONFIG_HOME:-$HOME/.config}/romacs/relay.json` as
`{"allow":["LOGIN"]}`, which `/agents` checks on each WebSocket upgrade
(alongside `Origin` matching `X-Forwarded-Host`). Adding another login there
does not grant access to the web UI.

The user unit defaults to a checkout at `~/.local/share/romacs-agent-web`.
To use another location, put `ROMACS_WEB_ROOT` (and optionally
`ROMACS_AGENT_SERVICE` if `service-relay.sock` is non-standard) in
`${XDG_CONFIG_HOME:-$HOME/.config}/romacs/web.env`. Use absolute paths;
systemd reads this file without shell expansion.

```ini
ROMACS_WEB_ROOT=/srv/romacs-web
```

Keep the file outside the checkout. After changing it, run
`systemctl --user restart romacs-tailnet.service`.
If you move the checkout, link the unit again from the new location.

Start the agents service in Romacs with `M-x romacs-agent-service-start`.
For automatic startup on the host, add this to its `init.el` if Romacs does
not already start the service.

```elisp
(use-package romacs-agent-service
  :unless noninteractive
  :hook (after-init . romacs-agent-service-start))
```

The web UI can load before the agents service starts. Sessions become
available when Romacs starts the listener. For headless operation see
the Romacs agent protocol guide. Check `tailscale serve status` before
assigning port 443. Run these commands from the checkout.

```sh
cargo build --release --locked
systemctl --user enable --now "$PWD/romacs-tailnet.service"
sudo tailscale serve --bg --https=443 "unix:${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/romacs-tailnet/http.sock"
```

Open `https://HOST.TAILNET.ts.net/` on a device signed into Tailscale as the
device owner.  It installs as an app from the browser menu.

## How it fits together

Your agents run on the machine running Romacs. The browser connects over
your Tailscale network and speaks the
[Romacs agents protocol](https://github.com/romacs-org/romacs/blob/master/doc/agent-protocol.org)
(`romacs-agents/1`) directly.

```
phone ──https──▶ tailscale serve ──▶ romacs-server (Rust) ──/agents──▶ Romacs agents service
                                        └── static files (web/), /media, /upload, /workflows
```

The server is an async Rust binary (`tokio` + `hyper` HTTP/1.1 Keep-Alive)
that connects directly to Romacs's `service-relay.sock` with full-duplex
WebSocket framing, `permessage-deflate` compression and Ping/Pong keepalives.
The browser loads ES modules directly from `web/`. There is no frontend build
step. `index.html` lists every module for preloading, so add new ones there.

Little is sent. Text files are pre-compressed and cached in memory per
release. The page names its scripts, styles and fonts by release
(`/v/…/app.js`), a hash of the files as they are, so a browser keeps them
until one changes and a reload fetches the page alone. Files in `web/` name
each other by relative paths for this to work. `romacs-server` compresses
WebSocket frames for browsers that offer `permessage-deflate`: a list of
thousands of sessions takes a tenth of its size. Changes to `web/` show on a
reload, those to Rust once rebuilt and `romacs-tailnet.service` restarts.

Each font face is two files: the characters nearly every page shows, and
the rest, fetched once needed. To show another character of the second kind on
every page, cut both again with fontTools' `pyftsubset` from Iosevka and give
`style.css` the same `unicode-range`.

- `src/` builds `romacs-server`, which listens on
  `$XDG_RUNTIME_DIR/romacs-tailnet/http.sock` (backlog 4096, `0600`),
  serves cached static assets (`static_files.rs`), streams media and uploads
  (`media.rs`), reads workflow journals (`workflows.rs`), and bridges `/agents`
  WebSockets with `permessage-deflate` (`ws_codec.rs`, `agents.rs`) directly
  to Romacs's `service-relay.sock`.
- `app.js` connects navigation and user actions to the service.
  `protocol.js` handles transport. `session.js` merges paged history,
  live events and the worker roster for the open conversation.
- `feed.js` keeps the list of sessions in step with Romacs. It shows the
  saved copy before Romacs answers, and a first page while the rest comes.
- `list.js` derives the inbox's sections, order and labels from session
  snapshots, `entry.js` the words of one entry. `seen.js` says what is unread.
  `indexRows` reads every session, so `feed.js` keeps its result until `put`
  changes one, and the projects' names until a directory does. `buildListView`
  runs on each paint and letter searched, and reads only the roots. `inbox.js`
  updates the corresponding DOM rows. Replace changed row objects instead of
  mutating them so the inbox can reuse unchanged rows. `search.js` handles the
  inbox's search keys.
- `chat.js` renders the transcript. `messages.js` finds what sessions wrote
  to each other in it. `rows.js` formats tool calls and
  `output.js` tracks their live previews. `markdown.js` reuses completed
  blocks during streaming and renders the whole reply on completion.
- `pending.js` derives approval choices and answer payloads and keeps
  input state per request. A question comes with no choices of its own. `media.js` classifies attachments and extracts
  local references. `images.js` handles previews, uploads and playback.

- `style.css` names its colours after what they are for in Romacs and holds
  the values of its `rum` theme. Every inbox entry has three lines of fixed
  height, and `tests/browser/inbox.test.mjs` holds it to that. Romacs has no
  mode line: what a page can do stands in a footer of keys or in the first
  line of the composer.

## Inbox

**Needs you** comes first, as on the Romacs board: requests, then failures,
then replies you have not read. Pinned sessions, work under way and what is
done with follow. Each entry starts with its project, in that project's own
colour, and says why it needs you. A worktree counts as its project. Tap a
project above the list to see it alone. In a session, **Next** opens the next
one that needs you.

A reply is unread when a turn ended that neither Romacs nor this browser has
shown, and the session is no longer at work. Opening it reads it.
Hold an entry, or right-click it, to mark it, pin it or rename it. Swipe it
left to settle it. **Settle** beside **Done** settles
what is finished and read. In a session, the tick above the message settles
it and returns to the inbox. **Undo** is offered for a moment, and a settled
session has a button there to bring it back.

In a session, the button with two arrows counts the messages between agents in the turns
loaded. Tap it to narrow the transcript to them, and tap a name to open that
session. On the narrowest phones it is in M-x alone.

A question of one choice is answered by a tap on an option, or in your own
words. Several are sent together, once each has an answer. On a phone,
**Message instead** opens the composer meanwhile.

Romacs can refuse a message to a session that ended, until you resume it
there. **New session** starts another in its project.

## Commands and media

Tap **M-x** or press Alt+X or Ctrl/Cmd+K outside text fields. It offers the
commands without a button on the page, the sessions that need you, and the
others. Type part of any command, project or session title. Use arrows or Ctrl+N/P to choose, Enter to
run, and Escape or Ctrl+G to cancel. Ctrl/Cmd+Enter sends a message.

With the inbox on screen, press `/` outside text fields, or Ctrl+S anywhere, to
search. A session matches when its title, project, provider and model
contain every word, in any order. Enter goes to the results, where arrows,
Ctrl+N/P or Ctrl+S move and Enter opens. Escape or Ctrl+G clears the
search and returns to where you were.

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

The browser stores the project picker and an inbox snapshot in
IndexedDB. This includes session titles, paths and activity. The saved
inbox shows at once. If the service confirms its generation, the client
fetches the changes since its revision, else the list anew. Clearing site data removes
the snapshots. If storage is unavailable the client requests the full list.

What you read, mark and pin is kept in this browser alone: Romacs does not
know of it. Unsent text is stored in this browser’s local storage per conversation.
New chats have a separate draft and remember their project and model.
Unsent attachments are not restored on reload. Select text in an assistant reply and
tap Quote to insert it into the draft without sending.

Up to four recent conversation histories and reading positions stay in
tab memory. Switching back displays the cached conversation immediately. Reopening
requests live state and checks the history cursor before merging updates.
A reconnection does the same, and keeps the reading position.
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

From the checkout, use Rust (Cargo + Clippy) and a recent Node.js (22.12+)
with `npx`. The first run downloads ESLint at the version `check` names.

```sh
git config core.hooksPath hooks   # once: run the checks before each commit
./check                           # lint and the fast tests, in seconds
./check browser                   # the Chromium tests as well
```

The modules that decide things are pure: they take values and return values.
`eslint.config.mjs` lists them and refuses the page, storage, network, timers
and clock there, and imports of any module off the list. Put a new decision
in one of them and keep the effect in its caller.

Test formatting, state transitions and protocol payloads with plain data.
Use the [Chromium tests](tests/browser/README.md) for focus, gestures,
playback and DOM updates. They use a simulated relay and need no login.
