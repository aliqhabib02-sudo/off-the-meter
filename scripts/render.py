#!/usr/bin/env python3
"""Fill the templates with your names and IDs.

    python3 scripts/render.py --config config.json --ids ids.json

Reads every *.prompt.md under agents/ and every file under agents/front-door/files/,
replaces {{PLACEHOLDERS}} with values from config.json and ids.json, and writes the
results to rendered/ (which git ignores). Nothing is sent anywhere.

A placeholder with no value yet is left in place and listed at the end, so you can see
what is still missing (for example the scheduled task's ID before the task exists).
With --strict the command fails until every value, including each line of values.txt, is set.
"""
import argparse
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import kit  # noqa: E402


def main():
    ap = argparse.ArgumentParser(description="Fill the kit's templates with your names and IDs.")
    ap.add_argument("--config", default="config.json")
    ap.add_argument("--ids", default="ids.json")
    ap.add_argument("--out", default="rendered")
    ap.add_argument("--strict", action="store_true", help="fail if any placeholder has no value")
    args = ap.parse_args()
    try:
        cfg = kit.load_config(args.config)
    except kit.ConfigError as e:
        kit.die(str(e))
    ids = kit.load_ids(args.ids)
    if not ids:
        print(f"note: {args.ids} not found, so Notion IDs will be left as placeholders. Run notion/build_board.py first.")
    vals = kit.values(cfg, ids)
    out = pathlib.Path(args.out)
    sources = []
    for p in sorted((kit.ROOT / "agents").rglob("*.prompt.md")):
        sources.append((p, out / p.relative_to(kit.ROOT / "agents").with_suffix("").with_suffix(".prompt.txt")))
    files_dir = kit.ROOT / "agents" / "front-door" / "files"
    if files_dir.is_dir():
        for p in sorted(files_dir.rglob("*")):
            if p.is_file() and p.name != "README.md":  # notes about the folder are not templates
                sources.append((p, out / "front-door" / "files" / p.relative_to(files_dir)))
    all_missing = {}
    for src, dst in sources:
        try:
            text = src.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        rendered, missing = kit.render(text, vals)
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(rendered, encoding="utf-8")
        for m in missing:
            all_missing.setdefault(m, []).append(str(src.relative_to(kit.ROOT)))
        print(f"wrote {dst}")
    summary = out / "values.txt"
    lines = ["Values the front-door agent needs (none of these is a secret):", ""]
    for key in ("OWNER_NAME", "FRONT_DOOR_NAME", "BACK_OFFICE_NAME", "TIMEZONE", "ID_PREFIX", "SLACK_CHANNEL_NAME",
                "SLACK_CHANNEL_ID", "SLACK_OWNER_USER_ID", "NOTION_RULES_PAGE_ID", "NOTION_ACTION_ITEMS_DS_ID",
                "NOTION_DAILY_BRIEFS_DS_ID", "NOTION_SORT_NOTES_PAGE_ID", "BACK_OFFICE_TRIGGER_ID"):
        lines.append(f"{key}={vals.get(key) or '(not set yet)'}")
        if not vals.get(key):
            all_missing.setdefault(key, []).append("values.txt")
    summary.parent.mkdir(parents=True, exist_ok=True)
    summary.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"wrote {summary}")
    if all_missing:
        print("\nStill without a value:")
        for key, where in sorted(all_missing.items()):
            print(f"  {key}  (used in {', '.join(sorted(set(where)))})")
        if args.strict:
            sys.exit(2)


if __name__ == "__main__":
    main()
