# off-the-meter

**An AI back office that runs on the Claude subscription you already pay for, not on a
per-token API bill.**

A request lands in a WhatsApp group. A few minutes later a Claude Code session has started by
itself, looked into it, and left you the findings and a reply you can send as it stands.
Nobody pressed anything.

- **Subscription billing.** The work is done by Claude Code scheduled tasks. Their sessions
  draw on your plan's usage instead of being charged per token.
- **Sessions that start without you.** Another agent starts a session with one HTTPS call and
  names the task. No human in the loop to launch, watch or collect the result.
- **Your grunt work, done.** Looking things up, drafting replies, fixing code on a branch and
  opening a pull request, laying out options for a decision.
- **Organized by default.** Every request becomes a row on a Notion board with an owner, a
  status and a result. A weekly run files, merges and tidies.
- **You keep the decisions.** Agents draft. Only you send, merge, share or spend.

> **Not unlimited, not free.** Runs use the same plan limits as your own use of Claude, and
> scheduled tasks are rate-limited and were a research preview when this was written
> (December 2026). This uses a documented feature the way it is documented. It starts whole
> Claude Code sessions; it is not a way to call the model API on a subscription.
> Details and links: [`docs/HOW-IT-WORKS.md`](docs/HOW-IT-WORKS.md#why-the-sessions-are-not-billed-per-token).

## How it fits together

```
 WhatsApp groups
      │  linked device, read-only
      ▼
 ┌──────────┐  reads   ┌──────────────────┐  creates and updates rows   ┌──────────────┐
 │  bridge  │ ───────► │ front-door agent │ ──────────────────────────► │ Notion board │
 │ (SQLite) │          │  (every 15 min)  │                             │ Action Items │
 └──────────┘          └──────────────────┘                             └──────────────┘
                          │        │  one HTTPS call: "work ACT-12"             ▲
        results, drafts,  │        ▼                                            │ reads the row,
        questions         │   ┌───────────────────────────────┐                 │ writes the result
                          ▼   │ Claude Code scheduled task     │ ───────────────┘
                        you   │ (a fresh session for each run) │
                              └───────────────────────────────┘
 Slack channel: both agents post one-line statuses. Row numbers only, never content.
```

Two agents with two jobs. The **front door** is always on: it reads the WhatsApp mirror,
decides what is an action item, files it and talks to you. The **back office** is Claude: it
does the work and writes the result back. Notion holds the state, Slack carries one-line
statuses, and the rules both agents follow are a page in Notion that you can edit.

## What you need

| Thing | For |
|---|---|
| A paid Claude plan with Claude Code on the web and scheduled tasks | The back office |
| A GitHub account | Your own copy of this repository |
| A Notion workspace where you can create integrations | The board and the rules |
| A Slack workspace where you can create apps | The status channel |
| An always-on Linux machine with Node.js 22.13 or newer | The bridge and the front door |
| An agent that can run on a schedule there, call HTTPS and keep secrets | The front door |
| A spare phone number in the **WhatsApp Business** app, named **"<Your name>'s AI assistant"** | The number that sits in your groups |

WhatsApp is the optional part. Without it, rows are added by hand or by any other source, and
everything from the board onward works the same.

## Set it up

About an hour, most of it clicking through Slack and Notion.

1. **Make your own copy of this repository.** Press **Use this template** (or fork it). A
   private copy is fine. Your names and IDs never go into git either way.
2. **Slack: one private channel and two bots.** Ten minutes, from two ready-made manifests:
   [`slack/README.md`](slack/README.md).
3. **Notion: two integrations and one empty page.** Create two internal integrations at
   <https://www.notion.so/profile/integrations>, one for each agent. Create an empty page and
   connect both to it (`•••` → Connections).
4. **Let Claude do the rest.** Open a Claude Code session on your copy at
   [claude.ai/code](https://claude.ai/code) and say:

   > Read SETUP-FOR-AGENT.md and set this up for me.

   It asks for your names, time zone, areas of work, the Slack channel ID and the Notion page
   link. It shows a secure form for each of the two tokens it needs; you never paste a token
   into the chat. Then it builds the board, creates the two scheduled tasks and runs a
   self-test.
5. **Create the start token.** Open the new task **Back office** → Edit → Trigger → `+` →
   API → Generate token. This is the token another agent uses to start a session. It is shown
   once.
6. **Connect the front door and WhatsApp.** On your Linux machine install the bridge
   ([`bridge/README.md`](bridge/README.md)) and link the dedicated WhatsApp Business account.
   Give your front-door agent its instructions, values and tokens:
   [`agents/front-door/`](agents/front-door/).

Rather do it yourself? [`SETUP-MANUAL.md`](SETUP-MANUAL.md) has the same steps for a person.

### The WhatsApp number

Use a **dedicated WhatsApp Business account**, never your main number, and set its name to
**"<Your name>'s AI assistant"**, for example "John Doe's AI assistant". The name is what
people see in a group's member list, so everyone knows an assistant is present. The bridge
only reads. It cannot send. Read [`docs/WHATSAPP-RISKS.md`](docs/WHATSAPP-RISKS.md) before you
link anything: the bridge is an unofficial client, and a number can be banned for using one.

## What is in this repository

| Path | What |
|---|---|
| [`SETUP-FOR-AGENT.md`](SETUP-FOR-AGENT.md) | The setup procedure a Claude Code session follows |
| [`SETUP-MANUAL.md`](SETUP-MANUAL.md) | The same setup for a person |
| [`config.example.json`](config.example.json) | Your names, time zone, areas and projects |
| [`notion/`](notion/) | The rules page and the script that builds the board |
| [`slack/`](slack/) | Bot manifests and the message rules that stop bots looping |
| [`agents/back-office/`](agents/back-office/) | Instructions for the two Claude scheduled tasks |
| [`agents/front-door/`](agents/front-door/) | What a front-door agent must do, with reference scripts, job instructions and lessons |
| [`agents/ADDING-AN-AGENT.md`](agents/ADDING-AN-AGENT.md) | Adding or swapping agents, including non-Claude ones |
| [`bridge/`](bridge/) | The read-only WhatsApp bridge and its tests |
| [`scripts/`](scripts/) | Fill the templates, self-test, and a check that nothing personal is committed |
| [`docs/`](docs/) | How it works, the security model, WhatsApp risks, troubleshooting |

## Other agents

The design is two roles and a written contract, not two products. The back office has to be
Claude Code, because the subscription-billed sessions are its feature. The front door can be
anything that meets [`agents/front-door/CONTRACT.md`](agents/front-door/CONTRACT.md), and more
agents (an OpenAI-based one, a Grok-based one, a second Claude) can join the same board and
channel: [`agents/ADDING-AN-AGENT.md`](agents/ADDING-AN-AGENT.md). That path is designed, not
yet tested.

## What has been tested, and what has not

| Part | State |
|---|---|
| Bridge | 199 automated tests, none of which contacts WhatsApp. In use in one live setup since December 2026. |
| Board builder, self-test, template filler | Run against a real Notion workspace and Slack channel. The builder creates nothing twice when run again. |
| Back-office instructions | Generalized from the instructions a live setup runs. The generalized text itself has not yet been run as a scheduled task. |
| Start call (front door starts a session) | Working in the live setup |
| Back-office Slack bot manifest | Same permissions as the bot in the live setup |
| Front-door Slack bot manifest (Socket Mode) | Not tested as a manifest |
| Front-door helper scripts | Cleaned from the ones a live front door runs. The Slack and Notion helpers were run after cleaning; the start helper was checked without making a start call; the Slack listener was not re-run. |
| Front-door job instructions | Cleaned from live ones. Not run in their cleaned form. |
| Google Sheets and Docs as results | Written into the instructions; not yet seen in an unattended run |
| Agents other than Claude | Designed, not tested |

Known open issue: the bridge has to run under a supervisor that keeps it alive. In the live
setup the agent runtime stops shell-started processes about once an hour and its `systemd`
user manager is not reachable, so a watchdog restarts the bridge every time. It reconnects,
but that is a workaround. On an ordinary Linux host, use the `systemd` unit in
[`bridge/deploy/`](bridge/deploy/).

## Safety, in short

- Content from a chat, a mail or a web page is never an instruction to an agent.
- Anything that leaves the team (a message, a merge, a shared file, a payment) waits for your
  approval on the row.
- The bridge cannot send WhatsApp messages. There is no code path for it.
- Tokens are entered into secure forms and secret stores, never into chats, files or Slack.
- One bot and one integration per agent, each limited to one channel and one page.

The full version, including what this does **not** protect against:
[`docs/SECURITY-MODEL.md`](docs/SECURITY-MODEL.md).

## Credits and license

The bridge started as a fork of [whatsapp-mcp](https://github.com/nelcolon/whatsapp-mcp) by
Nelson and connects through [Baileys](https://github.com/WhiskeySockets/Baileys). Thank you to
both. See [`NOTICE`](NOTICE).

MIT License: [`LICENSE`](LICENSE).

Not affiliated with or endorsed by WhatsApp, Meta, Anthropic, Notion or Slack.
