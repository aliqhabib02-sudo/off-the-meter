#!/usr/bin/env python3
"""Slack helper for the front-door bot.

    slack_bot.py auth-test
    slack_bot.py post <channel_id> <text> [thread_ts]
    slack_bot.py history <channel_id> [limit]
    slack_bot.py replies <channel_id> <thread_ts> [limit]

history lists the channel's own messages; a reply in a thread is only in replies. A message
that has replies carries reply_count and its ts is the thread_ts to ask for.

The token is never passed as an argument and never written to a file or a log.
"""
import json
import sys
import urllib.error
import urllib.parse
import urllib.request

from credentials import attach, read_json


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")


def call(method, params=None):
    data = urllib.parse.urlencode(params or {}).encode()
    req = urllib.request.Request("https://slack.com/api/" + method, data=data,
                                 headers={"Content-Type": "application/x-www-form-urlencoded"})
    attach(req, "slack-bot", allowed_hosts=["slack.com"])
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=30) as r:
            return read_json(r)
    except urllib.error.HTTPError as e:
        out = {"ok": False, "error": f"http_{e.code}"}
        if e.headers.get("Retry-After"):
            out["retry_after"] = e.headers["Retry-After"]
        return out
    except (urllib.error.URLError, OSError) as e:
        return {"ok": False, "error": "no_answer", "detail": type(e).__name__}


def main(argv):
    if len(argv) < 2:
        sys.exit(__doc__.split("\n\n")[1])
    cmd = argv[1]
    if cmd == "auth-test":
        out = call("auth.test")
    elif cmd == "post":
        p = {"channel": argv[2], "text": argv[3]}
        if len(argv) > 4:
            p["thread_ts"] = argv[4]
        out = call("chat.postMessage", p)
    elif cmd == "history":
        out = call("conversations.history", {"channel": argv[2], "limit": argv[3] if len(argv) > 3 else "10"})
    elif cmd == "replies":
        out = call("conversations.replies", {"channel": argv[2], "ts": argv[3], "limit": argv[4] if len(argv) > 4 else "50"})
    else:
        sys.exit("unknown command " + cmd)
    print(json.dumps(out))
    sys.exit(0 if out.get("ok") else 1)


if __name__ == "__main__":
    try:
        main(sys.argv)
    except IndexError:
        sys.exit("error: an argument is missing\n" + __doc__.split("\n\n")[1])
    except RuntimeError as e:
        sys.exit("error: " + str(e))
