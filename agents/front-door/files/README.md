# Front-door reference files

The helper scripts and job instructions of the one front door this kit has been run with,
cleaned of names, IDs and secrets. `python3 scripts/render.py` (at the top of the repository)
fills in your values and writes a ready copy to `rendered/front-door/files/`.

| File | What it is |
|---|---|
| `scripts/credentials.py` | Where the scripts get their tokens. **The one file to adapt to your runtime.** |
| `scripts/fire.py` | Starts a back-office session for the named rows. Refuses anything that is not a row number. |
| `scripts/notion.py` | Small Notion helper: search, query, create and update rows, read and append page content |
| `scripts/slack_bot.py` | Posts to and reads the team channel as the front-door bot |
| `scripts/socket_listener.py` | Keeps a Socket Mode connection open and writes the channel's events to `state/slack-events.jsonl` |
| `jobs/whatsapp-action-poller.md` | The main job: every 15 minutes, turn new messages into rows and start the back office |
| `jobs/morning-brief-merge.md` | Once a day: one brief for the human, the "needs you" list first |
| `jobs/whatsapp-bridge-watchdog.md` | Only where the bridge cannot run under `systemd` |
| `jobs/email-action-poller.md` | Optional: the same workflow for mail |

A job is a piece of text that your agent runtime runs on a schedule as instructions to the
agent. It is not a program. The scripts are what the agent calls while doing a job.

## Using them

1. Run `scripts/render.py` at the top of the repository, then copy
   `rendered/front-door/files/` to the machine the front-door agent runs on.
2. Give the agent its four secrets through its secret store, under the names in
   `scripts/credentials.py`: `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `NOTION_TOKEN`,
   `BACK_OFFICE_START_TOKEN`.
3. Check each connection, from the copied folder:
   `python3 scripts/slack_bot.py auth-test` and
   `python3 scripts/notion.py source <Action Items data source ID from values.txt>`.
4. Create one scheduled job per file in `jobs/`, with the text under the line as its
   instructions. Start `scripts/socket_listener.py` as a long-running process.
5. Give the agent [`../CONTRACT.md`](../CONTRACT.md) and [`../LESSONS.md`](../LESSONS.md).

## What was changed from the files that run

So that you know exactly how far "reference" goes:

- **Credentials.** The live setup's agent runtime attaches credentials at send time from its
  own secret store. That runtime-specific call is replaced by `scripts/credentials.py`, which
  reads environment variables. If your runtime can attach credentials for you, use that
  instead: a token the agent never holds is safer than one in its environment.
- **Notion.** `notion.py` was moved to Notion API version 2025-09-03 (data sources), to match
  the IDs this kit's board builder produces.
- **Job texts.** Names, chats, projects and setup-specific clauses were replaced by the kit's
  values or removed. The filing table is filled from your `config.json`.
- **Left out.** The runtime's own connector description files and scheduler metadata, and one
  job that belonged to an older agent-to-agent handoff flow.

`slack_bot.py`, `notion.py` and `credentials.py` were run against Slack and Notion after these
changes. `fire.py` was checked without making a start call. `socket_listener.py` and the job
texts have not been run in their cleaned form.
