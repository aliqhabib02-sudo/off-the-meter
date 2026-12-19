# Back office: two Claude Code scheduled tasks

The back office is not a program you host. It is two scheduled tasks in Claude Code on the web
(the documentation's older name for them is "routines"). Each run opens a fresh cloud session
that reads its instructions, works, writes to Notion and ends.

| Task | Instructions | Runs | Started by |
|---|---|---|---|
| **Back office** | [`back-office.prompt.md`](back-office.prompt.md) | Three sweeps a day by default | Its schedule, and the front door through the API |
| **Weekly Notion sort** | [`weekly-sort.prompt.md`](weekly-sort.prompt.md) | Monday morning by default | Its schedule |

The two `.prompt.md` files are templates. `python3 scripts/render.py` fills in your names and
IDs and writes the text to paste to `rendered/back-office/`.

## The environment both tasks run in

Create one cloud environment for these two tasks and nothing else, for example
`ai-team-back-office`. Tokens saved on an environment are used by every session that runs in
it, so a dedicated one keeps the bot tokens away from your other sessions.

| Setting | Value |
|---|---|
| Network access | Limited, with package managers allowed |
| Network secret for `api.notion.com` | The back-office Notion integration's secret, sent as `Authorization: Bearer` |
| Network secret for `slack.com` | The back-office Slack bot token (`xoxb-`), sent as `Authorization: Bearer` |
| Environment variables | None needed |
| Setup script | None needed |

A session never sees either token. It sends the literal word `placeholder` and the
environment's network puts the real token in. Saving a network secret for a host also allows
that host, so nothing else has to be added to the allowed list.

## Task settings

| Setting | Back office | Weekly Notion sort |
|---|---|---|
| Instructions | `rendered/back-office/back-office.prompt.txt` | `rendered/back-office/weekly-sort.prompt.txt` |
| Schedule | `CRON_TZ=<your time zone> 37 8,13,18 * * *` | `CRON_TZ=<your time zone> 43 7 * * 1` |
| Each run | A new session | A new session |
| Cloud environment | The dedicated one | The dedicated one |
| API trigger | Yes. Its token is the start token the front door uses. | No |
| Connectors | Only what the work needs. See below. | None |
| Repositories | The ones the back office may change code in | None |
| Completion notifications | Push on, if the task offers it. The instructions only notify when a row needs you or a run failed. | Push on |

Notes:

- A schedule cannot run more often than once an hour. Fast reaction comes from the API
  start, not from the schedule; the sweeps only catch rows whose start was missed.
- A five-field cron expression without `CRON_TZ=` is read as UTC.
- Minutes such as 37 and 43 are deliberate: runs set for the top of the hour can start late.
- New tasks include all of your connected connectors by default. Remove the ones the back
  office does not need. Every connector is something a mistaken run could touch.
- The start token is created by a person in the task's edit page (Trigger → `+` → API →
  Generate token) and shown once. An agent cannot create it for you.
- Code changes are pushed to branches whose names start with `claude/`, and merged by you.

## Optional connectors

| Connector | What it adds |
|---|---|
| Google Drive | Results that may go to someone outside the team are written as a Google Sheet or Google Doc in a folder "AI team outputs", private to you |
| Google Sheets, Google Docs | Changing a file that already exists. Without them the back office asks instead of making a second copy. |
| Anything else | Whatever a row's "What to do" may need. The prompt's rules on drafts and approval apply to every connector. |

If more than one Google account is connected, say on the rules page which account belongs to
which area (section "How results reach <owner>, and in what form"). Until then the back office
puts the content in the row's page instead of guessing an account.

## Changing the instructions later

Edit the template, run `scripts/render.py` again, and paste the new text into the task's edit
page. The rules page in Notion is read on every run, so most changes belong there and need no
edit of the task at all.
