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

query prints one JSON document with every matching row, each as its page ID, link and plain
property values ({"results": [...], "complete": true}). It reads up to 500 rows; when there
are more, "complete" is false: narrow the filter, never treat the list as the whole answer.
create-page and update-page print the same short form for the one row. A request Notion
refuses is printed as its HTTP status and Notion's message, with exit status 1.
"""
import json
import sys
import urllib.error
import urllib.request

from credentials import attach, read_json

MAX_ROWS = 500


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a):
        raise RuntimeError("redirect refused")


class NotionError(Exception):
    pass


def call(method, path, body=None):
    req = urllib.request.Request("https://api.notion.com/v1/" + path,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 method=method,
                                 headers={"Content-Type": "application/json", "Notion-Version": "2025-09-03"})
    attach(req, "notion", allowed_hosts=["api.notion.com"])
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=30) as r:
            return read_json(r)
    except urllib.error.HTTPError as e:
        text = e.read().decode("utf-8", "replace")
        try:
            text = json.loads(text).get("message", text)
        except ValueError:
            pass
        raise NotionError(f"HTTP {e.code}: {text[:500]}")
    except (urllib.error.URLError, OSError) as e:
        raise NotionError("no answer from api.notion.com: " + type(e).__name__)


def plain(prop):
    """One property of a row as a plain value."""
    kind = prop.get("type")
    v = prop.get(kind)
    if v is None:
        return None
    if kind in ("title", "rich_text"):
        return "".join(t.get("plain_text", "") for t in v)
    if kind in ("select", "status"):
        return v.get("name")
    if kind == "multi_select":
        return [o.get("name") for o in v]
    if kind == "date":
        return v.get("start") if not v.get("end") else [v.get("start"), v.get("end")]
    if kind == "unique_id":
        return f"{v['prefix']}-{v['number']}" if v.get("prefix") else v.get("number")
    if kind in ("url", "number", "checkbox", "created_time", "last_edited_time", "email", "phone_number"):
        return v
    return v  # a kind this helper does not know is passed on as Notion sent it


def short(page):
    """A row without Notion's wrapping: its page ID, link and plain property values."""
    out = {"page_id": page.get("id"), "url": page.get("url")}
    for name, prop in (page.get("properties") or {}).items():
        out[name] = plain(prop)
    return out


def query(data_source_id, row_filter=None):
    rows, cursor, complete = [], None, True
    while True:
        body = {"page_size": 100}
        if row_filter is not None:
            body["filter"] = row_filter
        if cursor:
            body["start_cursor"] = cursor
        out = call("POST", "data_sources/" + data_source_id + "/query", body)
        rows += out.get("results", [])
        cursor = out.get("next_cursor") if out.get("has_more") else None
        if not cursor:
            break
        if len(rows) >= MAX_ROWS:
            complete = False
            break
    return {"results": [short(r) for r in rows], "complete": complete}


def blocks(block_id):
    cursor = None
    while True:
        out = call("GET", "blocks/" + block_id + "/children?page_size=100" + ("&start_cursor=" + cursor if cursor else ""))
        yield from out.get("results", [])
        cursor = out.get("next_cursor") if out.get("has_more") else None
        if not cursor:
            return


def main(argv):
    if len(argv) < 2:
        sys.exit(__doc__.split("\n\n")[1])
    cmd = argv[1]
    if cmd == "search":
        out = call("POST", "search", {"query": argv[2]})
        for r in out.get("results", []):
            title = ""
            for v in r.get("properties", {}).values():
                if v.get("type") == "title" and v.get("title"):
                    title = "".join(t.get("plain_text", "") for t in v["title"])
            if not title and r.get("title"):
                title = "".join(t.get("plain_text", "") for t in r["title"])
            print(r["object"], r["id"], title)
    elif cmd == "query":
        print(json.dumps(query(argv[2], json.loads(argv[3]) if len(argv) > 3 else None), ensure_ascii=False))
    elif cmd == "create-page":
        print(json.dumps(short(call("POST", "pages", json.loads(argv[2]))), ensure_ascii=False))
    elif cmd == "update-page":
        print(json.dumps(short(call("PATCH", "pages/" + argv[2], json.loads(argv[3]))), ensure_ascii=False))
    elif cmd == "append":
        out = call("PATCH", "blocks/" + argv[2] + "/children", {"children": json.loads(argv[3])})
        print(json.dumps({"added": [b.get("id") for b in out.get("results", [])]}))
    elif cmd == "blocks":
        for b in blocks(argv[2]):
            kind = b["type"]
            value = b.get(kind, {})
            txt = "".join(x.get("plain_text", "") for x in value.get("rich_text", []))
            print(b["id"], kind, txt[:300])
    elif cmd == "source":
        print(json.dumps(call("GET", "data_sources/" + argv[2]))[:60000])
    else:
        sys.exit("unknown command " + cmd)


if __name__ == "__main__":
    try:
        main(sys.argv)
    except IndexError:
        sys.exit("error: an argument is missing\n" + __doc__.split("\n\n")[1])
    except (NotionError, RuntimeError, ValueError) as e:
        sys.exit("error: " + str(e))
