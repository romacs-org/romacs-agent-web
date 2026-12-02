# Romacs mobile client

The Python standard-library app binds only to 127.0.0.1:8765. It reads native session summaries over the current user's Romacs socket. The native SQLite index supplies historical sessions and up to 12 recent persisted turns. Incomplete replies and messages exceeding 32,000 characters are shown as placeholders. The server displays persisted messages and completed replies only. Tool payloads and thinking are excluded. Common credential patterns are masked before clipping for display. Owner access is sensitive because no redaction can guarantee secret-free transcripts.

## Owner setup

From this directory, run `python3 -B server.py enroll && systemctl --user restart romacs-server.service` once. The installed service starts locked until enrollment. Read the generated password from `.owner-password` locally, into your password manager. HTTP Basic username is `owner`. Keep that file private. Start the candidate manually with `python3 -B server.py`. After release, link the project-owned unit with `systemctl --user enable --now "$PWD/romacs-server.service"`.

On your phone, connect Tailscale and configure your existing SSH client to connect as `thanos` to `constantinople.cat-gila.ts.net`. Verify the SSH host key. Forward **phone 127.0.0.1:8765 → remote 127.0.0.1:8765**. In an SSH terminal the equivalent is `ssh -N -L 127.0.0.1:8765:127.0.0.1:8765 thanos@constantinople.cat-gila.ts.net`. With the tunnel active, browse to **http://127.0.0.1:8765/** and enter the owner credentials. Use the exact loopback address and port for origin checks.

Send calls the desktop chat's native send function after rechecking that the session is active and ready. Acceptance can include native queueing. It does not confirm delivery. A transport failure can leave delivery uncertain. Repeating the same request ID within the current server process will never send twice. The app keeps no transcript copy and emits no access logs.

When Romacs is unavailable, the persisted index remains browsable in history mode. Detail pages open at the latest messages and offer Load older. The visible thread refreshes every 12 seconds when following the latest messages. Stop turn is unavailable in this client because dispatch has no verified turn-identity guard.

## Direct access over Tailscale

On a phone signed into Tailscale as the owner of Constantinople, open
https://constantinople.cat-gila.ts.net/. This uses the device's Tailscale
identity, with no additional app password. The Serve backend accepts only
root peers on its private Unix socket and requires the exact owner identity.
The existing SSH forwarding and password mode uses its own listener.

To remove only the direct HTTPS endpoint, run
`sudo tailscale serve --https=443 off` and
`systemctl --user disable --now romacs-tailnet.service`.
