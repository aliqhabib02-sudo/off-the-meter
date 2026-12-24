#!/usr/bin/env python3
"""Check that the back-office side can reach Notion and Slack, and optionally queue a test row.

    python3 scripts/selftest.py --config config.json --ids ids.json            # checks only, changes nothing
    python3 scripts/selftest.py --config config.json --ids ids.json --queue    # also adds one test row

Tokens are read from NOTION_TOKEN and SLACK_BOT_TOKEN. When one is not set, the word
"placeholder" is sent, which is what a Claude Code cloud session needs when the tokens are
saved on its environment as network secrets for api.notion.com and slack.com.

The test row is owned by the back office and asks it to report what a session can reach.
The next sweep of the back-office task (or one start through the API) works it, and the row
ends in Review with a "For <owner>" block. That is the whole loop, minus WhatsApp.
"""
import argparse
import json
import os
import pathlib
import subprocess
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import kit  # noqa: E402


def call(method, url, token, body=None, extra=()):
    cmd = ["curl", "-sS", "--max-time", "60", "-w", "\n%{http_code}", "-X", method, url,
           "-H", "Authorization: Bearer " + token, "-H", "Content-Type: application/json; charset=utf-8"]
    for h in extra:
        cmd += ["-H", h]
    if body is not None:
        cmd += ["--data-binary", json.dumps(body)]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    text, _, code = proc.stdout.rpartition("\n")
    try:
        return int(code), json.loads(text) if text else {}
    except ValueError:
        return 0, {"message": (text or proc.stderr)[:300]}


def main():
    ap = argparse.ArgumentParser(description="Check Notion and Slack access for the back office.")
    ap.add_argument("--config", default="config.json")
    ap.add_argument("--ids", default="ids.json")
    ap.add_argument("--queue", action="store_true", help="add one test row for the back office to work")
    args = ap.parse_args()
    try:
        cfg = kit.load_config(args.config)
    except kit.ConfigError as e:
        kit.die(str(e))
    ids = kit.load_ids(args.ids)
    if not ids.get("action_items_ds_id"):
        kit.die(f"{args.ids} has no Action Items ID. Run notion/build_board.py first.")
    ntoken = os.environ.get("NOTION_TOKEN") or "placeholder"
    stoken = os.environ.get("SLACK_BOT_TOKEN") or "placeholder"
    nh = ("Notion-Version: 2025-09-03",)
    ok = True

    def report(good, line):
        nonlocal ok
        ok = ok and good
        print(("ok    " if good else "FAIL  ") + line)

    s, d = call("GET", f"https://api.notion.com/v1/pages/{ids['rules_page_id']}", ntoken, extra=nh)
    report(s == 200, f"Notion: rules page readable (HTTP {s})" + ("" if s == 200 else f": {d.get('message', '')}"))
    s, d = call("POST", f"https://api.notion.com/v1/data_sources/{ids['action_items_ds_id']}/query", ntoken, {"page_size": 1}, nh)
    report(s == 200, f"Notion: Action Items answers (HTTP {s})" + ("" if s == 200 else f": {d.get('message', '')}"))

    s, d = call("POST", "https://slack.com/api/auth.test", stoken)
    report(bool(d.get("ok")), "Slack: token accepted" + (f" for bot user {d.get('user')}" if d.get("ok") else f": {d.get('error', 'HTTP %s' % s)}"))
    channel = cfg["slack_channel_id"]
    if not channel:
        report(False, "Slack: slack_channel_id is empty in the config, so the channel was not checked")
    else:
        s, d = call("GET", f"https://slack.com/api/conversations.info?channel={channel}", stoken)
        if d.get("ok"):
            ch = d["channel"]
            report(bool(ch.get("is_member")), f"Slack: bot is a member of #{ch.get('name')}" if ch.get("is_member") else f"Slack: the bot is not in #{ch.get('name')}. In the channel, type /invite and pick the bot.")
            if ch.get("name") != cfg["slack_channel_name"]:
                print(f"note  the channel is called #{ch.get('name')}, the config says #{cfg['slack_channel_name']}")
        else:
            error = d.get("error")
            hint = " Check the channel ID, that the channel is private, and that the bot was invited to it." if error == "channel_not_found" else ""
            report(False, f"Slack: cannot see channel {channel}: {error}.{hint}")

    if args.queue and ok:
        o, b = cfg["owner_name"], cfg["back_office_name"]
        # one waiting test row is enough: do not add a second while the first is still Queued
        s, d = call("POST", f"https://api.notion.com/v1/data_sources/{ids['action_items_ds_id']}/query", ntoken,
                    {"filter": {"and": [{"property": "Source key", "rich_text": {"equals": "manual:selftest"}},
                                        {"property": "Status", "status": {"equals": "Queued"}}]}}, nh)
        waiting = d.get("results", []) if s == 200 else []
        if waiting:
            num = (waiting[0].get("properties", {}).get("ID", {}).get("unique_id") or {}).get("number")
            print(f"ok    a test row is already waiting: {cfg['id_prefix']}-{num}. No second one was added.")
            sys.exit(0)

        def h(t):
            return {"object": "block", "type": "heading_2", "heading_2": {"rich_text": [{"type": "text", "text": {"content": t}}]}}

        def p(t):
            return {"object": "block", "type": "paragraph", "paragraph": {"rich_text": [{"type": "text", "text": {"content": t}}]}}

        body = {
            "parent": {"type": "data_source_id", "data_source_id": ids["action_items_ds_id"]},
            "properties": {
                "Item": {"title": [{"type": "text", "text": {"content": "Self-test: report what a back-office session can reach"}}]},
                "Status": {"status": {"name": "Queued"}},
                "Owner": {"select": {"name": b}},
                "Approval": {"select": {"name": "Not needed"}},
                "Action type": {"select": {"name": "Research"}},
                "Priority": {"select": {"name": "Normal"}},
                "Source": {"select": {"name": "Manual"}},
                "Source key": {"rich_text": [{"type": "text", "text": {"content": "manual:selftest"}}]},
                "Came through": {"rich_text": [{"type": "text", "text": {"content": f"Setup self-test, queued by {o} with scripts/selftest.py"}}]},
            },
            "children": [
                h("What to do"),
                p(f"Report what this session can reach: Notion (read and write), Slack (post in the team channel), which repositories are checked out, and which connectors are present. Change nothing else. {o} needs back: the list, in the \"For {o}\" block. No reply to anyone is needed."),
                h("What was asked"), p("Nothing from outside. This row was created by the setup self-test."),
                h("Context"), h("Media"), h("Work log"), h("Result"),
            ],
        }
        s, d = call("POST", "https://api.notion.com/v1/pages", ntoken, body, nh)
        if s == 200:
            num = (d.get("properties", {}).get("ID", {}).get("unique_id") or {}).get("number")
            print(f"ok    test row queued: {cfg['id_prefix']}-{num}. The next back-office sweep works it.")
        else:
            report(False, f"Notion: could not create the test row (HTTP {s}): {d.get('message', '')}")
    elif args.queue:
        print("The test row was not queued because a check above failed.")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
