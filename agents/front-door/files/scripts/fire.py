#!/usr/bin/env python3
"""Start a back-office session.

    fire.py {{ID_PREFIX}}-2 [{{ID_PREFIX}}-3 ...] [new|approved|retry]

The payload carries row numbers only. Anything that is not a row number is refused before
the call is made, because every call starts a session and uses the plan's limits.

Prints the HTTP status and the answer on one line. Exit status: 0 when a session was started,
1 when it was not (the status says why; 0 means no answer at all), 2 when the arguments were
refused and no call was made.
"""
import json
import re
import sys
import urllib.error
import urllib.request

from credentials import attach, read_json

TASK = "{{BACK_OFFICE_TRIGGER_ID}}"
HOST = "api.anthropic.com"
ITEM_RE = re.compile(r"{{ID_PREFIX}}-[0-9]{1,9}")
REASONS = ("new", "approved", "retry")
MAX_ITEMS = 50


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a):
        raise RuntimeError("redirect refused")


def validate_items(items):
    if not items or not all(isinstance(i, str) and ITEM_RE.fullmatch(i) for i in items):
        raise ValueError("items must be one or more row numbers such as {{ID_PREFIX}}-12")
    if len(items) > MAX_ITEMS:
        raise ValueError(f"at most {MAX_ITEMS} rows in one start")


def fire(items, reason="new"):
    validate_items(items)
    if reason not in REASONS:
        raise ValueError("reason must be one of " + ", ".join(REASONS))
    if not re.fullmatch(r"trig_[A-Za-z0-9]+", TASK):
        raise ValueError("the task's ID is not filled in: set back_office_trigger_id in config.json and run scripts/render.py again")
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
        out = {"error": e.read().decode("utf-8", "replace")[:500]}
        if e.headers.get("Retry-After"):
            out["retry_after"] = e.headers["Retry-After"]
        return e.code, out
    except (urllib.error.URLError, OSError, RuntimeError) as e:
        # no usable answer: the call may or may not have started a session, so it is not repeated here
        return 0, {"error": "no answer: " + type(e).__name__}


if __name__ == "__main__":
    args = sys.argv[1:]
    reason = "new"
    if args and args[-1] in REASONS:
        reason = args.pop()
    try:
        validate_items(args)
        status, out = fire(args, reason)
    except ValueError as e:
        print("error: " + str(e) + "\nUsage: fire.py {{ID_PREFIX}}-<number> [...] [new|approved|retry]", file=sys.stderr)
        sys.exit(2)
    except RuntimeError as e:
        print("error: " + str(e), file=sys.stderr)
        sys.exit(2)
    print(status, json.dumps(out)[:1000])
    sys.exit(0 if status == 200 else 1)
