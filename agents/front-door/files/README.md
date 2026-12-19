# Front-door reference files

The helper scripts and job instructions of the one front door this kit has been run with,
cleaned of names, IDs and secrets. `python3 scripts/render.py` (at the top of the repository)
fills in your values and writes a ready copy to `rendered/front-door/files/`. The folder
`rendered/` is never committed, so the command is run on the machine that needs the copy.

| File | What it is |
|---|---|
| `scripts/credentials.py` | Where the scripts get their tokens. **The one file to adapt to your runtime.** |
| `scripts/fire.py` | Starts a back-office session for the named rows. Refuses anything that is not a row number. |
| `scripts/notion.py` | Small Notion helper: search, query, create and update rows, read and append page content |
| `scripts/slack_bot.py` | Posts to and reads the team channel as the front-door bot |
| `scripts/socket_listener.py` | Keeps a Socket Mode connection open and writes the channel's events to `state/slack-events.jsonl` |
| `jobs/whatsapp-action-poller.md` | The main job: every 15 minutes, turn new messages into rows and start the back office |
| `jobs/morning-brief-merge.md` | Once a day: one brief for the human, the "needs you" list first |
| `jobs/whatsapp-bridge-watchdog.md` | Only where the bridge cannot run under `systemd`. Calls `bridge/deploy/keeper.mjs` |
| `jobs/email-action-poller.md` | Optional: the same workflow for mail |

A job is a piece of text that your agent runtime runs on a schedule as instructions to the
agent. It is not a program. The scripts are what the agent calls while doing a job.

## Using them

On the machine the front-door agent runs on, after `scripts/render.py` has written
`rendered/front-door/files/` there (see [`../README.md`](../README.md), step 2):

1. Give the agent its four secrets under the names in `scripts/credentials.py`:
   `FRONT_DOOR_SLACK_BOT_TOKEN`, `FRONT_DOOR_SLACK_APP_TOKEN`, `FRONT_DOOR_NOTION_TOKEN` and
   `BACK_OFFICE_START_TOKEN`. Use your runtime's secret store if it has one. If it only has
   environment variables, keep them in a file that only your user can read (mode 0600),
   outside any repository, loaded by the scheduler that starts the jobs.
2. Check each connection, from the rendered folder:
   `python3 scripts/slack_bot.py auth-test` and
   `python3 scripts/notion.py source <Action Items data source ID from values.txt>`.
3. Create one scheduled job per file in `jobs/`, with the text under the line as its
   instructions. Start `scripts/socket_listener.py` as a long-running process.
4. Give the agent [`../CONTRACT.md`](../CONTRACT.md) and [`../LESSONS.md`](../LESSONS.md).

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
