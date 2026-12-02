import base64
import hmac
import json
import os
import re
import secrets
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import native

ROOT = Path(__file__).resolve().parent
KEY = ROOT / ".owner-password"
PORT = 8765
ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json; charset=utf-8"),
    "/icon.svg": ("icon.svg", "image/svg+xml"),
    "/icon-192.png": ("icon-192.png", "image/png"),
    "/icon-512.png": ("icon-512.png", "image/png"),
    "/apple-touch-icon.png": ("apple-touch-icon.png", "image/png"),
}
SECRET = re.compile(r"-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)|(?:Bearer\s+|(?:api[_-]?key|password|secret|access[_-]?token)\s*[\"']?\s*[:=]\s*[\"']?)[^\s,;'\"}]+|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,}",re.I)


def clean(value):
    if isinstance(value,str):
        return SECRET.sub("[redacted]",value)
    if isinstance(value,(tuple,list)):
        return [clean(v) for v in value]
    if isinstance(value,dict):
        return {k:clean(v) for k,v in value.items()}
    return value


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(10)

    def log_message(self, *_):
        pass

    def respond(self, code, body=b"", mime="text/plain; charset=utf-8", challenge=False):
        self.send_response(code)
        self.send_header("Content-Type",mime)
        self.send_header("Content-Length",str(len(body)))
        self.send_header("Cache-Control","no-store")
        self.send_header("X-Content-Type-Options","nosniff")
        self.send_header("Referrer-Policy","no-referrer")
        self.send_header("Content-Security-Policy","default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; manifest-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        if challenge:
            self.send_header("WWW-Authenticate",'Basic realm="Romacs", charset="UTF-8"')
        self.end_headers()
        self.wfile.write(body)

    def allowed(self, write=False):
        host = self.server.host
        origin = self.server.origin
        origins = self.headers.get_all("Origin",[])
        tailnet = getattr(self.server, "tailnet_owner", None) is not None
        if tailnet:
            # The root-only Serve socket rewrites Host to localhost and replaces
            # the inbound X-Forwarded-Host with the original HTTPS authority.
            host_ok = (self.headers.get_all("Host") == ["localhost"] and
                       self.headers.get_all("X-Forwarded-Host") == [host])
        else:
            host_ok = self.headers.get_all("Host") == [host]
        navigation = (tailnet and self.command == "GET" and self.path == "/" and
                      self.headers.get("Sec-Fetch-Mode") == "navigate" and
                      self.headers.get("Sec-Fetch-Dest") == "document")
        if (not host_ok or
            (self.headers.get("Sec-Fetch-Site") == "cross-site" and not navigation) or
            (origins or write) and origins != [origin]):
            self.respond(403)
            return False
        if getattr(self.server, "tailnet_owner", None) is not None:
            if self.headers.get_all("Tailscale-User-Login") != [self.server.tailnet_owner]:
                self.respond(403)
                return False
        elif self.server.auth is None:
            self.respond(503,b"Owner enrollment required on Constantinople.")
            return False
        elif not hmac.compare_digest(self.headers.get("Authorization","").encode(),self.server.auth):
            self.respond(401,challenge=True)
            return False
        if write and not hmac.compare_digest(self.headers.get("X-Romacs-CSRF","").encode(),self.server.csrf.encode()):
            self.respond(403)
            return False
        return True

    def do_GET(self):
        if not self.allowed():
            return
        if self.path not in ASSETS:
            return self.respond(404)
        name,mime = ASSETS[self.path]
        body = (ROOT/name).read_bytes()
        if self.path == "/":
            body = body.replace(b"CSRF_VALUE",self.server.csrf.encode())
        self.respond(200,body,mime)

    def reserve_request(self, request_id):
        with self.server.lock:
            if request_id in self.server.requests:
                self.respond(409, b"This request was already submitted.")
                return False
            if len(self.server.requests) >= 10000:
                self.respond(503, b"Request limit reached.")
                return False
            self.server.requests.add(request_id)
        return True

    def do_POST(self):
        if not self.allowed(True):
            return
        if self.headers.get_content_type() != "application/json" or self.headers.get("Transfer-Encoding"):
            return self.respond(415)
        try:
            size = int(self.headers["Content-Length"])
            if not 0 < size <= 80000:
                return self.respond(413)
            data = json.loads(self.rfile.read(size))
            if not isinstance(data,dict):
                raise ValueError()
            if self.path == "/list":
                q,offset = data["query"],data["offset"]
                if not isinstance(q,str) or len(q)>160 or type(offset)!=int or not 0<=offset<=1000000:
                    raise ValueError()
                result = native.sessions(q,offset)
            elif self.path == "/detail":
                before = data.get("before")
                if before is not None and (type(before) != int or not 0 <= before < 2**63):
                    raise ValueError()
                result = native.detail(data["id"],before)
            elif self.path == "/new":
                if set(data) != {"requestId"} or not native.ID.fullmatch(data["requestId"]):
                    raise ValueError()
                if not self.reserve_request(data["requestId"]):
                    return
                result = {"id": native.create_session()}
            elif self.path == "/send":
                sid, message, request_id = data["id"], data["message"], data["requestId"]
                if (not native.ID.fullmatch(sid) or not native.ID.fullmatch(request_id)
                    or not message.strip() or len(message.encode()) > 12000):
                    raise ValueError()
                if not self.reserve_request(request_id):
                    return
                if not native.action(sid,"send",message):
                    return self.respond(409,b"Session is currently read-only.")
                result = {"accepted":True}
            else:
                return self.respond(404)
            result = clean(result)
            if self.path == "/detail":
                for event in result["events"]:
                    if len(event[2]) > 4000:
                        event[2] = event[2][:4000] + "…"
            body = json.dumps(result).encode()
        except (ValueError,TypeError,KeyError,AttributeError):
            return self.respond(400)
        except LookupError:
            return self.respond(404)
        except Exception:
            return self.respond(503,b"Romacs did not confirm this request. Refresh before retrying.")
        self.respond(200,body,"application/json; charset=utf-8")


def make_server(password,port=PORT):
    server = ThreadingHTTPServer(("127.0.0.1",port),Handler)
    server.host = f"127.0.0.1:{server.server_port}"
    server.origin = "http://" + server.host
    server.auth = b"Basic "+base64.b64encode(("owner:"+password).encode()) if password else None
    server.lock = threading.Lock()
    server.requests = set()
    server.csrf = secrets.token_urlsafe(32)
    return server


if __name__ == "__main__":
    if sys.argv[1:] == ["enroll"]:
        with os.fdopen(os.open(KEY,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),"w") as f:
            f.write(secrets.token_urlsafe(32)+"\n")
        print("Owner password created in .owner-password (mode 0600).")
    elif len(sys.argv)==1:
        password = KEY.read_text().strip() if KEY.exists() else None
        if password is not None and (KEY.stat().st_mode & 0o077 or len(password)<32):
            sys.exit("Invalid owner credential file")
        make_server(password).serve_forever()
    else:
        sys.exit("Usage: python server.py [enroll]")
