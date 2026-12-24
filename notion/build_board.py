#!/usr/bin/env python3
"""Build the Notion side of the kit under one page you have shared with your integration.

    python3 notion/build_board.py --config config.json --parent <page id or page URL>

What it creates, in this order (each step is recorded in ids.json, so a second run
continues where the first one stopped and never creates anything twice):

  1. the rules text, written into the parent page
  2. three databases on that page: Action Items, Daily Briefs, Keys and tokens
  3. a page "Sort notes"
  4. one folder page per area and one page per project, each with an "Open" view
  5. one row per credential in Keys and tokens (names only, never a value)
  6. a page "Setup record" holding a copy of config.json and ids.json (neither holds a
     secret), so that both files can be restored if this folder is lost

The Notion token is read from the environment variable NOTION_TOKEN. If it is not set,
the literal word "placeholder" is sent, which is what a Claude Code cloud session needs
when the token is saved on its environment as a network secret for api.notion.com.

Standard library only; requests are made with the curl command.
"""
import argparse
import datetime
import json
import os
import pathlib
import re
import subprocess
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "scripts"))
import kit  # noqa: E402

API = "https://api.notion.com/v1"
VERSION = "2025-09-03"


def notion(method, path, body=None, tries=4):
    token = os.environ.get("NOTION_TOKEN") or "placeholder"
    cmd = ["curl", "-sS", "--max-time", "60", "-w", "\n%{http_code}", "-X", method, API + path,
           "-H", "Authorization: Bearer " + token, "-H", "Notion-Version: " + VERSION,
           "-H", "Content-Type: application/json"]
    if body is not None:
        cmd += ["--data-binary", json.dumps(body)]
    last = (0, {"message": "no answer"})
    for attempt in range(tries):
        proc = subprocess.run(cmd, capture_output=True, text=True)
        text, _, code = proc.stdout.rpartition("\n")
        try:
            status = int(code)
        except ValueError:
            status = 0
        try:
            data = json.loads(text) if text else {}
        except json.JSONDecodeError:
            data = {"message": text[:300] or proc.stderr[:300]}
        last = (status, data)
        if status == 429 or status >= 500 or status == 0:
            time.sleep(2 * (attempt + 1))
            continue
        return last
    return last


def must(status, data, what):
    if status == 200:
        return data
    message = data.get("message", "") if isinstance(data, dict) else str(data)
    hint = ""
    if status in (401, 403):
        hint = "\nThe token was refused. Check NOTION_TOKEN, or the network secret for api.notion.com."
    elif status == 404:
        hint = "\nNotion cannot see that page. Open the page, the ... menu, Connections, and add your integration."
    elif status == 409 and "prefix" in message.lower():
        hint = "\nAnother database in this workspace already uses that ID prefix. Change id_prefix in config.json."
    elif status == 0:
        hint = "\nNo answer from api.notion.com. Check the network, or that this host is allowed."
    kit.die(f"{what} failed (HTTP {status}): {message}{hint}")


def page_id_from(value):
    """Accept a page ID (with or without hyphens) or a page link, and return the ID with hyphens.

    In a link the ID is the last 32 hex characters of the last path part, after the page's
    title: .../My-page-title-0123456789abcdef0123456789abcdef?pvs=4. The title is cut off
    first, so that a title ending in a letter a-f or a digit cannot shift the ID.
    """
    last = value.strip().split("?")[0].split("#")[0].rstrip("/").rsplit("/", 1)[-1]
    compact = last.replace("-", "")
    h = compact[-32:].lower()
    if not re.fullmatch(r"[0-9a-f]{32}", h):
        kit.die("--parent must be a Notion page ID or the page's link (open the page, Share, Copy link)")
    return f"{h[0:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:32]}"


def text(content):
    return [{"type": "text", "text": {"content": content}}]


def options(names, colors=None):
    colors = colors or {}
    return [{"name": n, "color": colors.get(n, "default")} for n in names]


def schema_action_items(cfg):
    o, f, b = cfg["owner_name"], cfg["front_door_name"], cfg["back_office_name"]
    area_colors = {a["name"]: a["color"] for a in cfg["areas"]}
    project_colors = {p["name"]: a["color"] for a in cfg["areas"] for p in a["projects"]}
    return {
        "Item": {"title": {}},
        "ID": {"unique_id": {"prefix": cfg["id_prefix"]}},
        "Status": {"status": {"options": options(
            ["Inbox", "Queued", "In progress", f"Needs {o}", "Review", "Done", "Dropped"],
            {"Inbox": "gray", "Queued": "blue", "In progress": "yellow", f"Needs {o}": "red",
             "Review": "purple", "Done": "green", "Dropped": "brown"})}},
        "Owner": {"select": {"options": options([o, f, b], {o: "default", f: "pink", b: "orange"})}},
        "Approval": {"select": {"options": options(
            ["Not needed", f"Needs {o}", "Approved", "Rejected"],
            {"Not needed": "gray", f"Needs {o}": "red", "Approved": "green", "Rejected": "brown"})}},
        "Action type": {"select": {"options": options(
            ["Reply draft", "Code", "Research", "Schedule", "Decision", "FYI", "Monitor", "Other"])}},
        "Priority": {"select": {"options": options(
            ["Urgent", "High", "Normal", "Low"], {"Urgent": "red", "High": "orange", "Normal": "default", "Low": "gray"})}},
        "Area": {"select": {"options": options(list(area_colors), area_colors)}},
        "Project": {"select": {"options": options(list(project_colors), project_colors)}},
        "Source": {"select": {"options": options(["WhatsApp", "Slack", "Email", "Calendar", "Morning brief", "Manual"])}},
        "Source key": {"rich_text": {}},
        "Source time": {"date": {}},
        "Came through": {"rich_text": {}},
        "Due": {"date": {}},
        "Fired at": {"date": {}},
        "Brief date": {"date": {}},
        "Result": {"rich_text": {}},
        "Slack thread": {"url": {}},
        "Claude session": {"url": {}},
        "Created": {"created_time": {}},
        "Last edited": {"last_edited_time": {}},
    }


def schema_daily_briefs(cfg):
    return {
        "Brief": {"title": {}},
        "Date": {"date": {}},
        "Status": {"status": {"options": options(
            ["Not started", "Back office part ready", "Final", "Sent"],
            {"Not started": "gray", "Back office part ready": "blue", "Final": "purple", "Sent": "green"})}},
        "Created": {"created_time": {}},
        "Last edited": {"last_edited_time": {}},
    }


def schema_keys(cfg):
    o, f, b = cfg["owner_name"], cfg["front_door_name"], cfg["back_office_name"]
    return {
        "Key": {"title": {}},
        "Service": {"select": {"options": options(["Slack", "Notion", "Claude Code", "WhatsApp bridge", "GitHub", "Google", "Other"])}},
        "Type": {"select": {"options": options(
            ["Bot token", "App-level token", "API token", "Start token", "Local secret", "Session credential", "Access grant"])}},
        "Used by": {"select": {"options": options([b, f, "Both", o])}},
        "Status": {"select": {"options": options(
            ["Not created", "Pending", "Active", "To confirm", "Revoked"],
            {"Not created": "gray", "Pending": "yellow", "Active": "green", "To confirm": "orange", "Revoked": "red"})}},
        "What it does": {"rich_text": {}},
        "Access": {"rich_text": {}},
        "Stored in": {"rich_text": {}},
        "Revoke or rotate": {"rich_text": {}},
        "Notes": {"rich_text": {}},
        "Created": {"date": {}},
        "Last rotated": {"date": {}},
    }


def key_rows(cfg):
    f, b = cfg["front_door_name"], cfg["back_office_name"]
    ch = "#" + cfg["slack_channel_name"]
    return [
        (f"Slack bot token, {b}", "Slack", "Bot token", b, f"Lets {b} post and read in {ch}",
         f"Only {ch}: chat:write, groups:history, groups:read, reactions:write",
         "Cloud environment of the back-office task, as a network secret for slack.com",
         "Slack app settings, Install App, Revoke; then save the new token in the same place"),
        (f"Slack bot token, {f}", "Slack", "Bot token", f, f"Lets {f} post and read in {ch}",
         f"Only {ch}: chat:write, groups:history, groups:read, reactions:write",
         f"{f}'s secret store", "Slack app settings, Install App, Revoke"),
        (f"Slack app-level token, {f}", "Slack", "App-level token", f, f"Lets {f} hear new messages in {ch} within seconds (Socket Mode)",
         "connections:write; opens a connection, reads nothing by itself",
         f"{f}'s secret store", "Slack app settings, Basic Information, App-Level Tokens"),
        (f"Notion token, {b}", "Notion", "API token", b, f"Lets {b} read and write this workspace's shared pages",
         "Only pages its integration was connected to",
         "Cloud environment of the back-office task, as a network secret for api.notion.com",
         "Notion, Settings, Integrations, the integration, Refresh or delete"),
        (f"Notion token, {f}", "Notion", "API token", f, f"Lets {f} read and write this workspace's shared pages",
         "Only pages its integration was connected to", f"{f}'s secret store",
         "Notion, Settings, Integrations, the integration, Refresh or delete"),
        ("Start token for the back-office task", "Claude Code", "Start token", f,
         f"Lets {f} start a back-office session through the API",
         "Starts that one scheduled task; cannot read anything",
         f"{f}'s secret store", "The task's edit page: Regenerate (old token stops at once) or Delete token"),
        ("WhatsApp bridge API token", "WhatsApp bridge", "Local secret", f, "Protects the bridge's local API on 127.0.0.1",
         "Read-only access to the mirrored messages on that machine",
         "The bridge's env file on its machine, mode 0600", "Edit the env file and restart the bridge"),
        ("WhatsApp linked-device session", "WhatsApp bridge", "Session credential", f, "The bridge's login as a linked device of the assistant number",
         "Everything that number can see", "The bridge's auth folder on its machine, mode 0700",
         "On the phone: WhatsApp, Linked devices, log the device out"),
    ]


def open_filter(cfg, prop, name):
    return {"and": [
        {"property": prop, "select": {"equals": name}},
        {"or": [{"property": "Status", "status": {"equals": s}} for s in kit.open_statuses(cfg)]},
    ]}


def heading(name):
    return {"object": "block", "type": "heading_2", "heading_2": {"rich_text": text(name)}}


def paragraph(content):
    return {"object": "block", "type": "paragraph", "paragraph": {"rich_text": text(content)}}


def code_block(content):
    # one rich-text item holds at most 2000 characters
    parts = [content[i:i + 1900] for i in range(0, len(content), 1900)] or [""]
    return {"object": "block", "type": "code", "code": {"language": "json", "rich_text": [
        {"type": "text", "text": {"content": part}} for part in parts]}}


def write_setup_record(parent, ids, config_path, save):
    """Keep a copy of config.json and ids.json on a page, so a lost folder can be restored."""
    if not ids.get("setup_record_page_id"):
        created = must(*notion("POST", "/pages", {
            "parent": {"type": "page_id", "page_id": parent},
            "properties": {"title": {"title": text("Setup record")}},
        }), "Creating the page Setup record")
        ids["setup_record_page_id"] = created["id"]
        save()
    record = ids["setup_record_page_id"]
    old = must(*notion("GET", f"/blocks/{record}/children?page_size=100"), "Reading the page Setup record")
    for block in old.get("results", []):
        must(*notion("DELETE", f"/blocks/{block['id']}"), "Clearing the page Setup record")
    config_text = pathlib.Path(config_path).read_text(encoding="utf-8").strip()
    must(*notion("PATCH", f"/blocks/{record}/children", {"children": [
        paragraph("Written by notion/build_board.py. A copy of the two local setup files. Neither holds a secret. "
                  "To restore: save the first block as config.json and the second as ids.json in the kit's folder."),
        heading("config.json"), code_block(config_text),
        heading("ids.json"), code_block(json.dumps(ids, indent=2)),
    ]}), "Writing the page Setup record")


def main():
    ap = argparse.ArgumentParser(description="Build the Notion board for the AI team kit.")
    ap.add_argument("--config", default="config.json")
    ap.add_argument("--parent", required=True, help="ID or URL of the page you shared with your integration")
    ap.add_argument("--ids", default="ids.json", help="where the created IDs are recorded (default ids.json)")
    ap.add_argument("--dry-run", action="store_true", help="check the config and the page, print the plan, change nothing")
    args = ap.parse_args()

    try:
        cfg = kit.load_config(args.config)
    except kit.ConfigError as e:
        kit.die(str(e))
    parent = page_id_from(args.parent)
    ids = kit.load_ids(args.ids)
    if ids.get("rules_page_id") and ids["rules_page_id"] != parent:
        kit.die(f"{args.ids} was written for another page ({ids['rules_page_id']}). Use that page, or remove {args.ids} to start again on a new one.")

    page = must(*notion("GET", f"/pages/{parent}"), "Reading the parent page")
    if page.get("in_trash") or page.get("archived"):
        kit.die("The parent page is in the trash.")
    if not ids:
        # no ids.json: make sure this page does not already hold a board, or a second one would be built
        # the rules text alone is close to 100 blocks, so every page of the list is read
        cursor = ""
        while True:
            kids = must(*notion("GET", f"/blocks/{parent}/children?page_size=100" + (f"&start_cursor={cursor}" if cursor else "")),
                        "Reading the parent page's content")
            for block in kids.get("results", []):
                if block.get("type") == "child_database" and block["child_database"].get("title") == "Action Items":
                    kit.die(f"This page already holds a board, but {args.ids} was not found, so a second board would be built.\n"
                            "Restore config.json and ids.json from the page \"Setup record\" inside it and run this again,\n"
                            "or choose an empty page.")
            cursor = kids.get("next_cursor") if kids.get("has_more") else ""
            if not cursor:
                break

    projects = [(a, p) for a in cfg["areas"] for p in a["projects"]]
    if args.dry_run:
        print("Config is valid and the page is reachable. A real run would create:")
        print("  rules text on the page; databases Action Items, Daily Briefs, Keys and tokens; page Sort notes")
        print(f"  {len(cfg['areas'])} area pages and {len(projects)} project pages, each with an Open view")
        print(f"  {len(key_rows(cfg))} rows in Keys and tokens")
        print("  a page Setup record with a copy of config.json and ids.json")
        return

    def save():
        kit.save_ids(args.ids, ids)

    ids["rules_page_id"] = parent
    ids.setdefault("setup_date", datetime.date.today().isoformat())
    save()

    # 1. rules text
    if not ids.get("rules_written"):
        template = (kit.ROOT / "notion" / "rules-page.template.md").read_text(encoding="utf-8")
        body, missing = kit.render(template, kit.values(cfg, ids))
        if missing:
            kit.die("rules-page.template.md uses placeholders with no value: " + ", ".join(missing))
        sections = [part for part in re.split(r"(?m)^(?=## )", body) if part.strip()]
        # progress is saved after every section, so a run that stops halfway continues there
        for number, part in enumerate(sections):
            if number < ids.get("rules_sections_written", 0):
                continue
            must(*notion("PATCH", f"/pages/{parent}/markdown",
                         {"type": "insert_content", "insert_content": {"content": part.strip() + "\n"}}),
                 "Writing the rules text")
            ids["rules_sections_written"] = number + 1
            save()
        ids["rules_written"] = True
        save()
        print("rules text written")

    # 2. databases
    for key, title, schema in (
        ("action_items", "Action Items", schema_action_items(cfg)),
        ("daily_briefs", "Daily Briefs", schema_daily_briefs(cfg)),
        ("keys", "Keys and tokens", schema_keys(cfg)),
    ):
        if ids.get(key + "_ds_id"):
            continue
        db = must(*notion("POST", "/databases", {
            "parent": {"type": "page_id", "page_id": parent},
            "title": text(title),
            "initial_data_source": {"properties": schema},
        }), f"Creating the database {title}")
        ids[key + "_db_id"] = db["id"]
        ids[key + "_ds_id"] = db["data_sources"][0]["id"]
        save()
        print(f"database {title} created")
    ds = ids["action_items_ds_id"]

    # 3. Sort notes
    if not ids.get("sort_notes_page_id"):
        f, o, b = cfg["front_door_name"], cfg["owner_name"], cfg["back_office_name"]
        created = must(*notion("POST", "/pages", {
            "parent": {"type": "page_id", "page_id": parent},
            "properties": {"title": {"title": text("Sort notes")}},
            "children": [
                paragraph(f"Notes for the weekly sort. {f} and {o} write here during the week. The {b} session that runs the sort reads this page, acts on each note, reports the outcome in that day's brief, and removes the note. A note it could not act on stays, with a line saying why."),
                paragraph(f"What belongs here: a topic that keeps coming up and has no project yet; rows that look like duplicates; rows that look misfiled; a page {o} wants created. Write topic names and {cfg['id_prefix']} numbers only. No message text, no phone numbers."),
                heading("Open notes"),
            ],
        }), "Creating the page Sort notes")
        ids["sort_notes_page_id"] = created["id"]
        save()
        print("page Sort notes created")

    # 4. area and project pages
    ids.setdefault("areas", {})
    ids.setdefault("projects", {})
    for area in cfg["areas"]:
        entry = ids["areas"].setdefault(area["name"], {"color": area["color"]})
        if not entry.get("page_id"):
            created = must(*notion("POST", "/pages", {
                "parent": {"type": "page_id", "page_id": parent},
                "properties": {"title": {"title": text(area["name"])}},
                "children": [paragraph(f"Folder for the area {area['name']}: one page per project. Tasks live in Action Items; the view below shows this area's open ones.")],
            }), f"Creating the area page {area['name']}")
            entry["page_id"] = created["id"]
            save()
        if not entry.get("view"):
            must(*notion("POST", "/views", {
                "data_source_id": ds, "name": "Open", "type": "table",
                "create_database": {"parent": {"type": "page_id", "page_id": entry["page_id"]}},
                "filter": open_filter(cfg, "Area", area["name"]),
            }), f"Creating the Open view on {area['name']}")
            entry["view"] = True
            save()
        for project in area["projects"]:
            pentry = ids["projects"].setdefault(project["name"], {})
            if not pentry.get("page_id"):
                created = must(*notion("POST", "/pages", {
                    "parent": {"type": "page_id", "page_id": entry["page_id"]},
                    "properties": {"title": {"title": text(project["name"])}},
                    "children": [
                        paragraph(f"{project['what']}. Rows are filed here with Project = {project['name']}."),
                        heading("Goal"), heading("People"), heading("Repo and links"), heading("Decisions"), heading("Open tasks"),
                    ],
                }), f"Creating the project page {project['name']}")
                pentry["page_id"] = created["id"]
                save()
            if not pentry.get("view"):
                must(*notion("POST", "/views", {
                    "data_source_id": ds, "name": "Open", "type": "table",
                    "create_database": {"parent": {"type": "page_id", "page_id": pentry["page_id"]}},
                    "filter": open_filter(cfg, "Project", project["name"]),
                }), f"Creating the Open view on {project['name']}")
                pentry["view"] = True
                save()
        print(f"area {area['name']}: {len(area['projects'])} project page(s) ready")

    # 5. key register rows
    if not ids.get("keys_seeded"):
        for name, service, kind, used_by, what, access, stored, revoke in key_rows(cfg):
            if name in ids.get("keys_added", []):
                continue
            must(*notion("POST", "/pages", {
                "parent": {"type": "data_source_id", "data_source_id": ids["keys_ds_id"]},
                "properties": {
                    "Key": {"title": text(name)},
                    "Service": {"select": {"name": service}},
                    "Type": {"select": {"name": kind}},
                    "Used by": {"select": {"name": used_by}},
                    "Status": {"select": {"name": "Not created"}},
                    "What it does": {"rich_text": text(what)},
                    "Access": {"rich_text": text(access)},
                    "Stored in": {"rich_text": text(stored)},
                    "Revoke or rotate": {"rich_text": text(revoke)},
                },
            }), f"Adding the register row {name}")
            ids.setdefault("keys_added", []).append(name)
            save()
        ids["keys_seeded"] = True
        save()
        print("Keys and tokens register filled (names only)")

    # 6. setup record
    write_setup_record(parent, ids, args.config, save)
    print("page Setup record written (copy of config.json and ids.json)")

    # check
    rows = must(*notion("POST", f"/data_sources/{ds}/query", {"page_size": 1}), "Reading Action Items back")
    print(f"\nDone. Action Items answers (rows so far: {len(rows.get('results', []))}). IDs are in {args.ids}:")
    for key in ("rules_page_id", "action_items_ds_id", "daily_briefs_ds_id", "keys_ds_id", "sort_notes_page_id"):
        print(f"  {key}: {ids[key]}")


if __name__ == "__main__":
    main()
