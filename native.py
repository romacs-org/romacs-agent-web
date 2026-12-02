"""Fixed Romacs operations. The HTTP layer cannot supply code, commands or paths."""
import base64
import json
import os
import re
import socket
import sqlite3
from contextlib import closing
from pathlib import Path

SOCKET = Path(os.environ["XDG_RUNTIME_DIR"]) / "romacs/server/server.sock"
DB = Path.home() / ".local/state/romacs/agents/sessions.sqlite"
ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
META = """(vector (romacs-agent-id s)
 (let ((title (or (romacs-agent-title s) "Untitled")))
   (substring title 0 (min 240 (length title))))
 (symbol-name (romacs-agent-state s)) (romacs-agent-last-time s)
 (plist-get (romacs-agent-options s) :parent))"""


SENDABLE = """(and s (romacs-agent--live-p s)
 (not (romacs-agent-stopped s)) (not (romacs-agent-cancelled s))
 (not (romacs-agent-pending-selection s))
 (not (plist-get (romacs-agent-driver-state s) :rolling-back))
 (memq (romacs-agent-state s) '(idle running))
 (if (romacs-agent--per-turn-p s)
     (or (eq (romacs-agent-state s) 'idle)
         (process-live-p (romacs-agent-connection s)))
   (and (process-live-p (romacs-agent-connection s))
        (romacs-agent--ready-p s))))"""


def rpc(form):
    # Base64 around the JSON result avoids depending on Lisp printer escapes.
    code = '(base64-encode-string (encode-coding-string (json-encode ' + form + ') (quote utf-8)) t)'
    request = {"jsonrpc": "2.0", "id": 1, "method": "romacs/eval", "params": {"code": code}}
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(6)
        sock.connect(str(SOCKET))
        sock.sendall(json.dumps(request).encode() + b'\n')
        with sock.makefile('rb') as stream:
            for _ in range(8):
                line = stream.readline(131073)
                if not line.endswith(b'\n') or len(line) > 131072:
                    break
                answer = json.loads(line)
                if answer.get("id") == 1 and "result" in answer:
                    encoded = json.loads(answer["result"]["value"])
                    return json.loads(base64.b64decode(encoded, validate=True))
                if "error" in answer:
                    break
    raise RuntimeError("Romacs did not confirm the operation")


def database():
    return sqlite3.connect(DB.as_uri() + "?mode=ro", uri=True, timeout=2)


def sessions(query, offset):
    live = []
    try:
        for cursor in range(0, 8192, 32):
            page = rpc(f'(vconcat (cl-loop for s in (nthcdr {cursor} (romacs-agent-sessions)) '
                       f'repeat 32 collect {META}))')
            live.extend(page)
            if len(page) < 32:
                break
    except (OSError, RuntimeError):
        live = []
    folded = query.casefold()

    def matches(title):
        return folded in (title or "").casefold()

    with closing(database()) as db:
        db.create_function("title_matches", 1, matches)
        rows = db.execute("""select id, substr(title,1,240),state,last_time,parent
          from sessions where nullif(parent,'') is null and (title_matches(title) or id=?)
          order by last_time desc,id limit ?""", (query, offset+42+len(live))).fetchall()
    items = {row[0]:row for row in rows}
    for row in live:
        sid, title = row[:2]
        if row[4]:
            items.pop(sid, None)
            continue
        if folded and len(title) == 240 and ID.fullmatch(sid):
            chunks = [title]
            try:
                for start in range(240, 2**31, 2048):
                    chunk = rpc(f'''(let* ((s (romacs-agent-get "{sid}"))
                        (title (and s (romacs-agent-title s))))
                        (when (and title (< {start} (length title)))
                          (substring title {start} (min (+ {start} 2048) (length title)))))''')
                    if not chunk:
                        break
                    chunks.append(chunk)
                    if len(chunk) < 2048:
                        break
                title = "".join(chunks)
            except (OSError, RuntimeError):
                if sid in items:
                    continue
        items.pop(sid, None)
        if matches(title) or query == sid:
            items[sid] = row
    live_ids = {row[0] for row in live}
    ordered = sorted(items.values(), key=lambda row: (-(row[3] or 0),row[0]))
    return {"rows":[[*row[:5], row[0] in live_ids] for row in ordered[offset:offset+40]], "more":len(ordered)>offset+40}


def detail(sid, before=None):
    if not ID.fullmatch(sid):
        raise ValueError()
    try:
        live = rpc(f'(let ((s (romacs-agent-get "{sid}"))) '
               f'(when s (vector {META} (and {SENDABLE} t))))')
    except (OSError, RuntimeError):
        live = None
    with closing(database()) as db:
        row = live[0] if live else db.execute(
            "select id,substr(title,1,240),state,last_time,parent from sessions where id=? and nullif(parent,'') is null", (sid,)).fetchone()
        if not row or row[4]:
            raise LookupError()
        # Whole logical messages from persisted turns. Never redact a truncated prefix.
        turns = db.execute("""select t.first_seq,t.t,t.last_seq,
          case when length(coalesce(nullif(t.prompt,''),f.prompt)) <= 32000
               then coalesce(nullif(t.prompt,''),f.prompt)
               when length(coalesce(nullif(t.prompt,''),f.prompt)) > 32000 then '[Message withheld: exceeds 32,000 characters.]' end,
          case when t.last_seq is null then '[Reply unfinished or not yet persisted.]'
               when length(coalesce(nullif(t.reply,''),f.reply)) <= 32000
               then coalesce(nullif(t.reply,''),f.reply)
               when length(coalesce(nullif(t.reply,''),f.reply)) > 32000 then '[Reply withheld: exceeds 32,000 characters.]' end
          from turns t left join turns_fts f on f.rowid=t.text_id
          where t.session=? and t.first_seq < ? order by t.first_seq desc limit 13""",(sid, before if before is not None else 2**63-1)).fetchall()
    events = [[role,t,body] for _,t,end,prompt,reply in reversed(turns[:12])
              for role,body in [('input',prompt),('delta',reply)] if body]
    return {"row":row,"live":bool(live),"canSend":bool(live and live[1]),"events":events,"older":turns[11][0] if len(turns)>12 else None}


def action(sid, operation, message=""):
    if not ID.fullmatch(sid):
        raise ValueError()
    if operation == "send" and message.strip() and len(message.encode()) <= 12000:
        data = base64.b64encode(message.encode()).decode('ascii')
        call = f'(romacs-agent-send s (decode-coding-string (base64-decode-string "{data}") (quote utf-8)))'
    else:
        raise ValueError()
    return rpc(f'(let ((s (romacs-agent-get "{sid}"))) (when (and {SENDABLE} (not (plist-get (romacs-agent-options s) :parent))) {call} t))')


def create_session():
    """Use the desktop's root-session entry point with its configured default."""
    sid = rpc("""(romacs-agent-id (romacs-agent-start (expand-file-name "~")))""")
    if not isinstance(sid, str) or not ID.fullmatch(sid):
        raise RuntimeError("Romacs did not return a session ID")
    return sid
