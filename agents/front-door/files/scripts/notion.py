#!/usr/bin/env python3
"""Notion helper for the board.

    notion.py search <query>
    notion.py query <data_source_id> [json_filter]
    notion.py create-page <json_body>
    notion.py update-page <page_id> <json_body>
    notion.py append <block_id> <json_children>
    notion.py blocks <block_id>
    notion.py source <data_source_id>

Uses Notion API version 2025-09-03, where rows live in a data source. A new row's parent is
{"type": "data_source_id", "data_source_id": "<id>"}.
"""
import json
import sys
import urllib.request

from credentials import attach, read_json


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a):
        raise RuntimeError("redirect refused")


def call(method, path, body=None):
    req = urllib.request.Request("https://api.notion.com/v1/" + path,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 method=method,
                                 headers={"Content-Type": "application/json", "Notion-Version": "2025-09-03"})
    attach(req, "notion", allowed_hosts=["api.notion.com"])
    with urllib.request.build_opener(NoRedirect()).open(req, timeout=30) as r:
        return read_json(r)


if __name__ == "__main__":
    cmd = sys.argv[1]
    if cmd == "search":
        out = call("POST", "search", {"query": sys.argv[2]})
        for r in out.get("results", []):
            title = ""
            for v in r.get("properties", {}).values():
                if v.get("type") == "title" and v.get("title"):
                    title = "".join(t.get("plain_text", "") for t in v["title"])
            if not title and r.get("title"):
                title = "".join(t.get("plain_text", "") for t in r["title"])
            print(r["object"], r["id"], title)
    elif cmd == "query":
        body = {"filter": json.loads(sys.argv[3])} if len(sys.argv) > 3 else {}
        print(json.dumps(call("POST", "data_sources/" + sys.argv[2] + "/query", body))[:8000])
    elif cmd == "create-page":
        print(json.dumps(call("POST", "pages", json.loads(sys.argv[2])))[:4000])
    elif cmd == "update-page":
        print(json.dumps(call("PATCH", "pages/" + sys.argv[2], json.loads(sys.argv[3])))[:4000])
    elif cmd == "append":
        print(json.dumps(call("PATCH", "blocks/" + sys.argv[2] + "/children", {"children": json.loads(sys.argv[3])}))[:2000])
    elif cmd == "blocks":
        out = call("GET", "blocks/" + sys.argv[2] + "/children?page_size=100")
        for b in out.get("results", []):
            kind = b["type"]
            value = b.get(kind, {})
            txt = "".join(x.get("plain_text", "") for x in value.get("rich_text", []))
            print(b["id"], kind, txt[:300])
    elif cmd == "source":
        print(json.dumps(call("GET", "data_sources/" + sys.argv[2]))[:60000])
    else:
        sys.exit("unknown command " + cmd)
