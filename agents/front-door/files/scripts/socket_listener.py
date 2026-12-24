#!/usr/bin/env python3
"""Slack Socket Mode listener for #{{SLACK_CHANNEL_NAME}}.

Keeps one connection to Slack open, acknowledges every event, and appends the events of the
team channel to state/slack-events.jsonl for the next check to read. Reconnects with backoff.
Goes through HTTPS_PROXY when that is set. Standard library only: the WebSocket framing is
done by hand so that nothing has to be installed.

A quiet channel is not a dead connection: after 30 seconds without a byte the listener sends
a ping, and only after three in a row without any answer does it reconnect.
"""
import base64, json, os, socket, ssl, struct, time
import urllib.request
from urllib.parse import urlparse, unquote

from credentials import attach, read_json

EVENTS = "state/slack-events.jsonl"
CHANNEL = "{{SLACK_CHANNEL_ID}}"
IDLE_SECONDS = 30      # how long a read waits before the listener sends a ping of its own
IDLE_LIMIT = 3         # this many silent waits in a row and the connection counts as dead
HELD_SECONDS = 60      # a connection that lasted this long starts the backoff again from 2 s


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


def read_head(s, what):
    """Read an HTTP answer's header. Returns (first line, any bytes that came after the header)."""
    resp = b""
    while b"\r\n\r\n" not in resp:
        chunk = s.recv(4096)
        if not chunk:
            raise RuntimeError(what + " closed")
        resp += chunk
    head, _, rest = resp.partition(b"\r\n\r\n")
    return head.split(b"\r\n")[0], rest


def connect_ws(url):
    """Open the WebSocket. Returns (socket, bytes already received after the handshake)."""
    u = urlparse(url)
    host, port = u.hostname, u.port or 443
    proxy = urlparse(os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or "")
    if proxy.hostname:
        s = socket.create_connection((proxy.hostname, proxy.port or 80), timeout=15)
        auth = ""
        if proxy.username:
            cred = f"{unquote(proxy.username)}:{unquote(proxy.password or '')}"
            auth = "Proxy-Authorization: Basic " + base64.b64encode(cred.encode()).decode() + "\r\n"
        s.sendall(f"CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n{auth}\r\n".encode())
        first, _ = read_head(s, "proxy")
        if b" 200" not in first:
            raise RuntimeError("proxy CONNECT refused: " + first.decode("latin1"))
    else:
        s = socket.create_connection((host, port), timeout=15)
    ctx = ssl.create_default_context()
    s = ctx.wrap_socket(s, server_hostname=host)
    key = base64.b64encode(os.urandom(16)).decode()
    path = (u.path or "/") + ("?" + u.query if u.query else "")
    s.sendall((f"GET {path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
               f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
    first, rest = read_head(s, "ws handshake")
    if b" 101" not in first:
        raise RuntimeError("ws handshake refused: " + first.decode("latin1"))
    s.settimeout(IDLE_SECONDS)
    return s, rest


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


class Reader:
    """Reads exact byte counts from the socket and keeps what it has across a quiet spell."""

    def __init__(self, s, first=b""):
        self.s, self.buf, self.idle = s, bytearray(first), 0

    def read(self, n):
        while len(self.buf) < n:
            try:
                chunk = self.s.recv(65536)
            except socket.timeout:
                self.idle += 1
                if self.idle >= IDLE_LIMIT:
                    raise RuntimeError(f"nothing received for {IDLE_SECONDS * IDLE_LIMIT} s")
                send_frame(self.s, b"", opcode=9)      # a ping; any answer resets the count
                continue
            if not chunk:
                raise RuntimeError("ws closed")
            self.idle = 0
            self.buf += chunk
        out = bytes(self.buf[:n])
        del self.buf[:n]
        return out


def record(ev):
    os.makedirs(os.path.dirname(EVENTS), mode=0o700, exist_ok=True)
    fd = os.open(EVENTS, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    with os.fdopen(fd, "a") as f:
        f.write(json.dumps({"received_at": time.time(), "event": ev}) + "\n")


def run_once():
    s, first = connect_ws(open_url())
    print("[socket] connected", flush=True)
    r = Reader(s, first)
    frag = b""
    try:
        while True:
            head = r.read(2)
            fin, opcode = head[0] & 0x80, head[0] & 0x0F
            masked, n = head[1] & 0x80, head[1] & 0x7F
            if n == 126:
                n = struct.unpack(">H", r.read(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", r.read(8))[0]
            mask = r.read(4) if masked else b""
            payload = r.read(n)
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
                if not isinstance(env, dict):
                    continue
                if env.get("envelope_id"):
                    send_frame(s, json.dumps({"envelope_id": env["envelope_id"]}))
                if env.get("type") == "disconnect":
                    # Slack renews connections now and then and says so first; this is routine
                    raise RuntimeError("Slack asked for a new connection (" + str(env.get("reason")) + ")")
                if env.get("type") == "events_api":
                    ev = (env.get("payload") or {}).get("event") or {}
                    if ev.get("channel") == CHANNEL:
                        record(ev)
                        print(f"[socket] event {ev.get('type')} ts={ev.get('ts')}", flush=True)
    finally:
        try:
            s.close()
        except OSError:
            pass


if __name__ == "__main__":
    delay = 2
    while True:
        started = time.monotonic()
        try:
            run_once()
        except Exception as e:
            if time.monotonic() - started >= HELD_SECONDS:
                delay = 2      # that connection held, so this is a new failure, not a repeat
            print(f"[socket] {type(e).__name__}: {e}; reconnect in {delay}s", flush=True)
            time.sleep(delay)
            delay = min(delay * 2, 300)
