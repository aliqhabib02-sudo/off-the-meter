"""Shared helpers for the setup scripts: read the config, check it, fill placeholders.

Standard library only. Placeholders in templates look like {{OWNER_NAME}}.
"""
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
PLACEHOLDER = re.compile(r"\{\{([A-Z0-9_]+)\}\}")
COLORS = ["default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"]
OPEN_STATUSES = ["Inbox", "Queued", "In progress", "Needs {owner}", "Review"]


class ConfigError(Exception):
    pass


def _name(value, what, limit=40):
    if not isinstance(value, str) or not value.strip():
        raise ConfigError(f"{what} is empty")
    value = value.strip()
    if len(value) > limit:
        raise ConfigError(f"{what} is longer than {limit} characters: {value!r}")
    if re.search(r"[,{}<>|\[\]\n\r\t\"]", value):
        raise ConfigError(f"{what} contains a character that is not allowed (comma, quote, bracket, brace or |): {value!r}")
    return value


def load_config(path):
    """Read and check config.json. Returns a plain dict with cleaned values."""
    path = pathlib.Path(path)
    if not path.exists():
        raise ConfigError(f"{path} does not exist. Copy config.example.json to config.json and edit it.")
    try:
        cfg = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        raise ConfigError(f"{path} is not valid JSON: {e}")
    out = {}
    out["owner_name"] = _name(cfg.get("owner_name"), "owner_name", 20)
    out["front_door_name"] = _name(cfg.get("front_door_name"), "front_door_name", 20)
    out["back_office_name"] = _name(cfg.get("back_office_name"), "back_office_name", 20)
    names = [out["owner_name"], out["front_door_name"], out["back_office_name"]]
    if len({n.lower() for n in names}) != 3:
        raise ConfigError("owner_name, front_door_name and back_office_name must be three different names")
    tz = cfg.get("timezone", "")
    if not isinstance(tz, str) or not re.fullmatch(r"[A-Za-z_]+(/[A-Za-z0-9_+\-]+)+|UTC", tz):
        raise ConfigError(f"timezone must be an IANA name such as Europe/London, got {tz!r}")
    try:
        import zoneinfo
        zoneinfo.ZoneInfo(tz)
    except ImportError:
        pass
    except Exception:
        try:
            zoneinfo.ZoneInfo("Europe/London")
        except Exception:
            pass  # this machine has no time zone data at all, so the name cannot be checked here
        else:
            raise ConfigError(f"timezone {tz!r} is not a time zone this machine knows")
    out["timezone"] = tz
    prefix = cfg.get("id_prefix", "ACT")
    if not isinstance(prefix, str) or not re.fullmatch(r"[A-Z]{1,8}", prefix):
        raise ConfigError("id_prefix must be 1 to 8 capital letters, for example ACT")
    out["id_prefix"] = prefix
    channel = str(cfg.get("slack_channel_name", "ai-team")).lstrip("#")
    if not re.fullmatch(r"[a-z0-9][a-z0-9_\-]{0,79}", channel):
        raise ConfigError("slack_channel_name must be a Slack channel name: lower-case letters, digits, - and _")
    out["slack_channel_name"] = channel
    for key, pattern, example in (
        ("slack_channel_id", r"[CG][A-Z0-9]{8,}", "C0123ABCDEF"),
        ("slack_owner_user_id", r"[UW][A-Z0-9]{8,}", "U0123ABCDEF"),
        ("back_office_trigger_id", r"trig_[A-Za-z0-9]+", "trig_..."),
    ):
        v = str(cfg.get(key, "") or "").strip()
        if v and not re.fullmatch(pattern, v):
            raise ConfigError(f"{key} does not look right (expected something like {example}): {v!r}")
        out[key] = v
    sched = cfg.get("schedules") or {}
    out["schedules"] = {
        "back_office_sweeps": str(sched.get("back_office_sweeps", "37 8,13,18 * * *")),
        "weekly_sort": str(sched.get("weekly_sort", "43 7 * * 1")),
    }
    for key, value in out["schedules"].items():
        if len(value.split()) != 5:
            raise ConfigError(f"schedules.{key} must be a 5-field cron expression, got {value!r}")
    areas = cfg.get("areas")
    if not isinstance(areas, list) or not areas:
        raise ConfigError("areas must be a list with at least one area")
    seen_areas, seen_projects, clean = set(), set(), []
    for a in areas:
        if not isinstance(a, dict):
            raise ConfigError("every entry in areas must be an object with a name and a list of projects")
        aname = _name(a.get("name"), "an area name")
        if aname.lower() in seen_areas:
            raise ConfigError(f"area {aname!r} is listed twice")
        if aname.lower() in seen_projects:
            raise ConfigError(f"the name {aname!r} is used twice; every area and project needs its own name")
        seen_areas.add(aname.lower())
        color = a.get("color", "default")
        if color not in COLORS:
            raise ConfigError(f"area {aname!r}: color must be one of {', '.join(COLORS)}")
        projects = a.get("projects")
        if not isinstance(projects, list) or not projects:
            raise ConfigError(f"area {aname!r} needs at least one project")
        plist = []
        for p in projects:
            if not isinstance(p, dict):
                raise ConfigError(f"area {aname!r}: every project must be an object with a name and a 'what'")
            pname = _name(p.get("name"), f"a project name in {aname!r}")
            if pname.lower() in seen_projects or pname.lower() in seen_areas:
                raise ConfigError(f"the name {pname!r} is used twice; every area and project needs its own name")
            seen_projects.add(pname.lower())
            what = str(p.get("what", "") or "").strip().replace("\n", " ").replace("|", "/")
            source = str(p.get("source", "") or "").strip().replace("\n", " ").replace("|", "/")
            if not what:
                raise ConfigError(f"project {pname!r} needs a 'what': one line saying what is filed there")
            plist.append({"name": pname, "what": what, "source": source})
        clean.append({"name": aname, "color": color, "projects": plist})
    out["areas"] = clean
    return out


def load_ids(path):
    path = pathlib.Path(path)
    if not path.exists():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def save_ids(path, ids):
    path = pathlib.Path(path)
    path.write_text(json.dumps(ids, indent=2) + "\n", encoding="utf-8")


def open_statuses(cfg):
    return [s.format(owner=cfg["owner_name"]) for s in OPEN_STATUSES]


def filing_table(cfg):
    lines = ["| Project | Area | What goes here | Usual source |", "|---|---|---|---|"]
    for a in cfg["areas"]:
        for p in a["projects"]:
            lines.append(f"| {p['name']} | {a['name']} | {p['what']} | {p['source'] or '-'} |")
    return "\n".join(lines)


def folder_lines(cfg, ids):
    lines = []
    for a in cfg["areas"]:
        page = (ids.get("areas") or {}).get(a["name"], {}).get("page_id", "")
        lines.append(f"  - {a['name']}: {page or '{{MISSING_AREA_PAGE_ID}}'}, Area {a['name']}, colour {a['color']}")
    return "\n".join(lines)


def values(cfg, ids):
    """Every placeholder the templates may use, with its value ('' when not known yet)."""
    area_names = ", ".join(a["name"] for a in cfg["areas"])
    return {
        "OWNER_NAME": cfg["owner_name"],
        "FRONT_DOOR_NAME": cfg["front_door_name"],
        "BACK_OFFICE_NAME": cfg["back_office_name"],
        "TIMEZONE": cfg["timezone"],
        "ID_PREFIX": cfg["id_prefix"],
        "SLACK_CHANNEL_NAME": cfg["slack_channel_name"],
        "SLACK_CHANNEL_ID": cfg["slack_channel_id"],
        "SLACK_OWNER_USER_ID": cfg["slack_owner_user_id"],
        "BACK_OFFICE_TRIGGER_ID": cfg["back_office_trigger_id"],
        "NOTION_RULES_PAGE_ID": ids.get("rules_page_id", ""),
        "NOTION_ACTION_ITEMS_DS_ID": ids.get("action_items_ds_id", ""),
        "NOTION_DAILY_BRIEFS_DS_ID": ids.get("daily_briefs_ds_id", ""),
        "NOTION_KEYS_DS_ID": ids.get("keys_ds_id", ""),
        "NOTION_SORT_NOTES_PAGE_ID": ids.get("sort_notes_page_id", ""),
        "AREA_NAMES": area_names,
        "FILING_TABLE": filing_table(cfg),
        "FOLDER_LINES": folder_lines(cfg, ids),
        "SETUP_DATE": ids.get("setup_date", ""),
    }


def render(text, vals, optional=()):
    """Fill {{PLACEHOLDERS}}. Returns (text, missing) where missing lists placeholders with no value."""
    missing = []

    def sub(m):
        key = m.group(1)
        v = vals.get(key)
        if v is None or v == "":
            if key not in optional and key not in missing:
                missing.append(key)
            return m.group(0)
        return str(v)

    out = PLACEHOLDER.sub(sub, text)
    # values such as FOLDER_LINES can themselves hold a placeholder for something not built yet
    for m in PLACEHOLDER.finditer(out):
        if m.group(1) not in optional and m.group(1) not in missing:
            missing.append(m.group(1))
    return out, missing


def die(message):
    print("error: " + message, file=sys.stderr)
    sys.exit(1)
