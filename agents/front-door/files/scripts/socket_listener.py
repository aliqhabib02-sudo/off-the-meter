#!/usr/bin/env python3
"""Slack Socket Mode listener for #{{SLACK_CHANNEL_NAME}}.

Keeps one connection to Slack open, acknowledges every event, and appends the events of the
team channel to state/slack-events.jsonl for the next check to read. Reconnects with backoff.
Goes through HTTPS_PROXY when that is set. Standard library only: the WebSocket framing is
done by hand so that nothing has to be installed.
"""
import base64, hashlib, json, os, socket, ssl, struct, sys, time
import urllib.request
from urllib.parse import urlparse, unquote

from credentials import attach, read_json

EVENTS = os.path.expanduser("state/slack-events.jsonl")
CHANNEL = "{{SLACK_CHANNEL_ID}}"

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a):
        raise RuntimeError("redirect refused")

def open_url():
    req = urllib.request.Request("https://slack.com/api/apps.connections.open", data=b"",
                                 headers={"Content-Type": "application/x-www-form-urlencoded"})
    attach(req, "slack-app", allowed_hosts=["slack.com"])
    with urllib.request.build_opener(NoRedirect()).open(req, timeout=30) as r:
        d = read_json(r)
    if not d.get("ok"):
        raise RuntimeError(f"apps.connections.open failed: {d.get('error')}")
    return d["url"]

def connect_ws(url):
    u = urlparse(url)
    host, port = u.hostname, u.port or 443
    proxy = urlparse(os.environ.get("HTTPS_PROXY", ""))
    if proxy.hostname:
        s = socket.create_connection((proxy.hostname, proxy.port), timeout=15)
        auth = ""
        if proxy.username:
            cred = f"{unquote(proxy.username)}:{unquote(proxy.password or '')}"
            auth = "Proxy-Authorization: Basic " + base64.b64encode(cred.encode()).decode() + "\r\n"
        s.sendall(f"CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n{auth}\r\n".encode())
        resp = b""
        while b"\r\n\r\n" not in resp:
            chunk = s.recv(4096)
            if not chunk:
                raise RuntimeError("proxy closed")
            resp += chunk
        if b" 200" not in resp.split(b"\r\n")[0]:
            raise RuntimeError("proxy CONNECT refused: " + resp.split(b"\r\n")[0].decode("latin1"))
    else:
        s = socket.create_connection((host, port), timeout=15)
    ctx = ssl.create_default_context()
    s = ctx.wrap_socket(s, server_hostname=host)
    key = base64.b64encode(os.urandom(16)).decode()
    path = u.path + ("?" + u.query if u.query else "")
    s.sendall((f"GET {path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
               f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
    resp = b""
    while b"\r\n\r\n" not in resp:
        chunk = s.recv(4096)
        if not chunk:
            raise RuntimeError("ws handshake closed")
        resp += chunk
    if b" 101" not in resp.split(b"\r\n")[0]:
        raise RuntimeError("ws handshake refused: " + resp.split(b"\r\n")[0].decode("latin1"))
    return s

def send_frame(s, payload, opcode=1):
    data = payload if isinstance(payload, bytes) else payload.encode()
    mask = os.urandom(4)
    header = bytearray([0x80 | opcode])
    n = len(data)
    if n < 126:
        header.append(0x80 | n)
    elif n < 65536:
        header.append(0x80 | 126); header += struct.pack(">H", n)
    else:
        header.append(0x80 | 127); header += struct.pack(">Q", n)
    masked = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
    s.sendall(bytes(header) + mask + masked)

def recv_exact(s, n, buf):
    while len(buf) < n:
        chunk = s.recv(65536)
        if not chunk:
            raise RuntimeError("ws closed")
        buf += chunk
    return buf[:n], buf[n:]

def run_once():
    s = connect_ws(open_url())
    print("[socket] connected", flush=True)
    buf = b""
    frag = b""
    while True:
        head, buf = recv_exact(s, 2, buf)
        fin, opcode = head[0] & 0x80, head[0] & 0x0F
        masked, n = head[1] & 0x80, head[1] & 0x7F
        if n == 126:
            ext, buf = recv_exact(s, 2, buf); n = struct.unpack(">H", ext)[0]
        elif n == 127:
            ext, buf = recv_exact(s, 8, buf); n = struct.unpack(">Q", ext)[0]
        mask = b""
        if masked:
            mask, buf = recv_exact(s, 4, buf)
        payload, buf = recv_exact(s, n, buf)
        if masked:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        if opcode == 9:
            send_frame(s, payload, opcode=10); continue
        if opcode == 8:
            raise RuntimeError("ws close frame")
        if opcode in (1, 2, 0):
            frag += payload
            if not fin:
                continue
            msg, frag = frag, b""
            try:
                env = json.loads(msg)
            except Exception:
                continue
            if env.get("envelope_id"):
                send_frame(s, json.dumps({"envelope_id": env["envelope_id"]}))
            if env.get("type") == "events_api":
                ev = env.get("payload", {}).get("event", {})
                if ev.get("channel") == CHANNEL:
                    os.makedirs(os.path.dirname(EVENTS), exist_ok=True)
                    with open(EVENTS, "a") as f:
                        f.write(json.dumps({"received_at": time.time(), "event": ev}) + "\n")
                    print(f"[socket] event {ev.get('type')} ts={ev.get('ts')}", flush=True)

if __name__ == "__main__":
    delay = 2
    while True:
        try:
            run_once()
        except Exception as e:
            print(f"[socket] {type(e).__name__}: {e}; reconnect in {delay}s", flush=True)
            time.sleep(delay)
            delay = min(delay * 2, 300)
