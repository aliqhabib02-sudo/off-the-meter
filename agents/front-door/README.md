# Front-door agent

The front door is the always-on half of the team: it reads the WhatsApp mirror, decides what
is an action item, files it on the board, starts the back office and talks to the human.

| File | Read it for |
|---|---|
| [`CONTRACT.md`](CONTRACT.md) | What a front door has to do. It does not depend on which agent product you use. **Start here.** |
| [`files/`](files/) | The helper scripts and job instructions of the one front door this kit has been run with, cleaned of names, IDs and secrets |
| [`LESSONS.md`](LESSONS.md) | Rules that front door wrote for itself after its mistakes. Worth giving to yours. |

The reference files come from an agent runtime that provides three things: a persistent Linux
home on the machine that runs the bridge, a scheduler that runs a piece of text as the agent's
instructions on a cron cadence, and a secret store. Any runtime with those three can use them.
Nothing else has been tried.

## What the front door needs from the rest of the setup

| Thing | Where it comes from |
|---|---|
| Names, time zone, Slack channel ID, Notion IDs, the task's ID | `rendered/values.txt` after `python3 scripts/render.py` |
| Its Slack bot token and app-level token | Your Slack app "AI Team Front Door" ([`../../slack/README.md`](../../slack/README.md)) |
| Its Notion token | Your second Notion integration, connected to the board's page |
| The start token | The "Back office" scheduled task's edit page: Trigger → `+` → API → Generate token |
| The bridge | [`../../bridge/`](../../bridge/) on the same machine |

None of the four tokens goes into a chat, a file in a repository or Slack. They go into the
agent's secret store.

## Linking your agent, step by step

1. Install the bridge on the machine and link the dedicated WhatsApp Business account
   ([`../../bridge/README.md`](../../bridge/README.md)). Connect your agent to the bridge's MCP
   server, or let it read the bridge's database read-only.
2. Copy `rendered/front-door/files/` to the machine. Put the four tokens into the agent's
   secret store.
3. Check the connections: [`files/README.md`](files/README.md), "Using them".
4. Create the scheduled jobs from `files/jobs/` and start the Slack listener.
5. Give the agent `CONTRACT.md` and `LESSONS.md`, and tell it the board's rules page is the
   standing rules.
6. Send a test message in a mirrored group and watch a row appear, move to Review, and come
   back to you with a "For <your name>" block.
