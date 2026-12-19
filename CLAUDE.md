# For Claude Code sessions working in this repository

- Asked to **set this up** for someone: follow [`SETUP-FOR-AGENT.md`](SETUP-FOR-AGENT.md)
  exactly, in order.
- Never commit `config.json`, `ids.json` or anything under `rendered/`. They hold a person's
  names and IDs and are ignored by git on purpose.
- Never write a real name, ID, token, phone number or message into a tracked file. Templates
  use `{{PLACEHOLDERS}}`; examples use Sam, Scout, Claude and "Client A".
- Before every commit run `python3 scripts/check_public.py`. It must print `ok`.
- The bridge in `bridge/` is read-only by design. Do not add a way to send. Its tests never
  contact WhatsApp: keep it that way, and never link a real number from a session.
- After changing anything under `bridge/`: `cd bridge && npm ci --ignore-scripts && npm test`.
- After changing a script:
  `python3 -m py_compile scripts/*.py notion/*.py agents/front-door/files/scripts/*.py`.
