# Troubleshooting

## Setup

| What you see | Cause | Fix |
|---|---|---|
| `build_board.py`: HTTP 404 on the parent page | The integration is not connected to the page | Open the page → `•••` → Connections → add your integration |
| `build_board.py`: HTTP 401 | Wrong or missing Notion token | Set `NOTION_TOKEN`, or save the token as a network secret for `api.notion.com` |
| `build_board.py`: "prefix is already in use" | Another database in the workspace uses that ID prefix | Change `id_prefix` in `config.json` and run again |
| `build_board.py` stopped halfway | Network or rate limit | Run the same command again. It continues where it stopped and creates nothing twice. |
| `build_board.py`: "This page already holds a board" | `ids.json` is not in this folder, for example because setup ran in another session | Copy `config.json` and `ids.json` back from the Notion page Setup record and run again |
| You no longer have `config.json` or `ids.json` | They live only where setup ran | Copy both back from the Notion page Setup record, inside the board's page |
| `selftest.py`: Slack `invalid_auth` | Wrong or missing Slack token | Set `SLACK_BOT_TOKEN`, or save the token as a network secret for `slack.com` |
| `selftest.py`: "the bot is not in #…" | The bot was not invited | In the channel: `/invite @Back Office` |
| `selftest.py`: `channel_not_found` | Wrong channel ID, the bot is not in the channel, or the channel is public (the bots can only see private channels) | Copy the ID again from the channel's About tab; invite the bot; use a private channel |
| `render.py --strict` fails on `SLACK_OWNER_USER_ID` | Your Slack member ID is not in `config.json` | In Slack: your profile → `⋮` → Copy member ID; put it in `slack_owner_user_id` |
| `render.py` lists placeholders without a value | Something is not filled in yet | Add it to `config.json` (channel ID, task ID) or run `build_board.py` first |

## Running

| What you see | Cause | Fix |
|---|---|---|
| A Queued row is never worked | Owner is not exactly the back office's name, or Approval is `Needs <owner>`, or no sweep has run yet | Check the row's Owner and Approval; open the task and use Run now |
| The back office posts "cannot reach Notion" with a status | The token for `api.notion.com` is missing or revoked in the task's environment | Save it again in the environment's settings under Network secrets |
| The back-office session says it has no Notion or Slack connector | Expected. It uses the saved tokens with `curl`. | Nothing to fix |
| A row asks for code but stops at "Needs <owner>: add repository …" | The repository is not attached to the scheduled task | Edit the task and add the repository |
| Starting a session answers 401 or 403 | The start token is wrong or was regenerated | Generate a new token in the task's edit page and store it in the front door's secret store |
| Starting a session answers 429 | Too many starts in an hour | Wait for `Retry-After`; the next check tries again |
| Two sessions started for one row | A start was repeated | Harmless: the second finds the row not Queued and stops. Check the front door's "one start per check" guard. |
| A row sits In progress for hours | The session ended early | The front door sets it to "Needs <owner>" after 2 hours. Set it back to Queued and clear "Fired at" to run it again. |
| The bridge keeps stopping and has to be restarted | It was started from a shell or from an agent's job, and that runtime ends background processes | Run it under a supervisor. On an ordinary Linux host use the `systemd` unit in [`../bridge/deploy/`](../bridge/deploy/). Where there is no service manager you can use, see [`../agents/front-door/files/jobs/whatsapp-bridge-watchdog.md`](../agents/front-door/files/jobs/whatsapp-bridge-watchdog.md): depending on the runtime, a scheduled job starts the bridge as a background step or calls `keeper.mjs ensure`. Never auto-restart after exit status 78. |
| The bridge exits with status 78 | It needs a person, for example the phone logged the device out | See [`../bridge/README.md`](../bridge/README.md) |
| The bridge logs a 405 at login | WhatsApp rejected the client version | The bridge looks up the current version once and reconnects by itself. If that login is refused too, it exits with status 78: see [`../bridge/README.md`](../bridge/README.md), "Client version (405)" |

## Undoing the setup

- Notion: delete the page you shared; everything the builder made is inside it.
- Claude: delete the two scheduled tasks and the environment `ai-team-back-office`.
- Slack: delete the two apps at <https://api.slack.com/apps> and archive the channel.
- WhatsApp: log the linked device out on the phone, then delete the bridge's data folder.
