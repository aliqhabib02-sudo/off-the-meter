#!/usr/bin/env python3
"""Slack helper for the front-door bot.

    slack_bot.py auth-test
    slack_bot.py post <channel_id> <text> [thread_ts]
    slack_bot.py history <channel_id> [limit]

The token is never passed as an argument and never written to a file or a log.
"""
import json
import sys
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
    with urllib.request.build_opener(NoRedirect()).open(req, timeout=30) as r:
        return read_json(r)


if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "auth-test":
        print(json.dumps(call("auth.test")))
    elif cmd == "post":
        p = {"channel": sys.argv[2], "text": sys.argv[3]}
        if len(sys.argv) > 4:
            p["thread_ts"] = sys.argv[4]
        print(json.dumps(call("chat.postMessage", p)))
    elif cmd == "history":
        p = {"channel": sys.argv[2], "limit": sys.argv[3] if len(sys.argv) > 3 else "10"}
        print(json.dumps(call("conversations.history", p)))
    else:
        sys.exit("unknown command " + cmd)
