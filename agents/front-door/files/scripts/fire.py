#!/usr/bin/env python3
"""Start a back-office session.

    fire.py {{ID_PREFIX}}-2 [{{ID_PREFIX}}-3 ...] [new|approved|retry]

The payload carries row numbers only. Anything that is not a row number is refused before
the call is made, because every call starts a session and uses the plan's limits.
"""
import json
import re
import sys
import urllib.error
import urllib.request

from credentials import attach, read_json

TASK = "{{BACK_OFFICE_TRIGGER_ID}}"
HOST = "api.anthropic.com"
ITEM_RE = re.compile(r"^{{ID_PREFIX}}-\d+$")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a):
        raise RuntimeError("redirect refused")


def validate_items(items):
    if not items or not all(isinstance(i, str) and ITEM_RE.match(i) for i in items):
        raise ValueError("items must be one or more row numbers such as {{ID_PREFIX}}-12")


def fire(items, reason="new"):
    validate_items(items)
    body = {"text": json.dumps({"v": 1, "items": items, "reason": reason})}
    req = urllib.request.Request(
        "https://" + HOST + "/v1/claude_code/routines/" + TASK + "/fire",
        data=json.dumps(body).encode(), method="POST",
        headers={"Content-Type": "application/json",
                 "anthropic-version": "2023-06-01",
                 "anthropic-beta": "experimental-cc-routine-2026-04-01"})
    attach(req, "back-office-start", allowed_hosts=[HOST])
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=60) as r:
            return r.status, read_json(r)
    except urllib.error.HTTPError as e:
        return e.code, {"error": e.read().decode("utf-8", "replace")[:500]}


if __name__ == "__main__":
    args = sys.argv[1:]
    reason = "new"
    if args and args[-1] in ("new", "approved", "retry"):
        reason = args.pop()
    try:
        validate_items(args)
    except ValueError as e:
        print("error: " + str(e) + "\nUsage: fire.py {{ID_PREFIX}}-<number> [...] [new|approved|retry]", file=sys.stderr)
        sys.exit(2)
    status, out = fire(args, reason)
    print(status, json.dumps(out)[:1000])
