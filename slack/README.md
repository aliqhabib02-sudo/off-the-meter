# Slack: one private channel, two bots

Slack is the team's notice board. It carries row numbers, statuses and links. It never carries
findings, drafts, message content, phone numbers or secrets: those live in Notion.

A Slack bot is only an identity. It has no model and costs nothing. The agent behind each bot
does the thinking.

## Create the channel and the bots (about ten minutes)

1. In Slack, create a **private** channel, for example `#ai-team`. The bots below can only read
   private channels they are invited to, so a private channel keeps them out of everything else.
2. Open <https://api.slack.com/apps> → **Create New App** → **From a manifest** → your workspace.
   Paste [`back-office-bot.manifest.yaml`](back-office-bot.manifest.yaml) (YAML tab) → **Next** → **Create**.
3. In the new app: **Install App** → **Install to Workspace** → **Allow**. The page now shows
   the **Bot User OAuth Token** (it starts with `xoxb-`). This is the back office's Slack
   token. Do not copy it anywhere yet: you can reopen this page when setup asks for it.
4. Repeat steps 2 and 3 with [`front-door-bot.manifest.yaml`](front-door-bot.manifest.yaml).
   For this app also open **Basic Information** → **App-Level Tokens** → **Generate Token and
   Scopes** and add the scope `connections:write`. That token starts with `xapp-`; it can be
   shown again on the same page later.
5. In the channel, type `/invite @Back Office` and `/invite @Front Door`.
6. Copy the channel's ID: click the channel name → the ID is at the bottom of the About tab
   (it starts with `C` or `G`). It is not a secret. You will be asked for it during setup.
7. Copy your own member ID: your profile → `⋮` → **Copy member ID** (it starts with `U`). Not
   a secret either. The agents use it to tell your messages from a bot's.

Where the tokens go:

| Token | Goes to | How |
|---|---|---|
| Back office bot token (`xoxb-`) | The Claude cloud environment, as a network secret for `slack.com` | The setup session opens a secure form for it. You never paste it into a chat. |
| Front door bot token (`xoxb-`) | The front-door agent's secret store | Whatever your front-door runtime offers. Never a file in a repository. |
| Front door app-level token (`xapp-`) | The front-door agent's secret store | Same. |

If Slack refuses an app name because another app in your workspace already uses it, pick any
other name. The names are cosmetic: agents are told apart by the prefix they write.

## What the bots can and cannot do

Both bots can post, read and react in private channels they were invited to. Neither can read
any other channel, any direct message or any file, and neither can invite itself anywhere.

## Message rules

These are the rules every agent on the channel follows. They are what keeps two or more bots
from talking each other into a loop.

- **Prefix.** Every message starts with the sender's name in square brackets: `[Claude]`,
  `[Scout]`, and for the human `[Sam]` when they want an agent to act on it. Use the names from
  your `config.json`.
- **Never act on your own prefix.** An agent ignores every message that starts with its own
  name, whoever seems to have posted it.
- **The human is recognised by account, not by prefix.** An answer or approval counts as the
  human's only when Slack says it was posted by the human's own member ID (step 7 above).
- **One thread per task.** A new task gets a new message; everything about it happens in that
  message's thread.
- **Row numbers, statuses and links only.** For example
  `[Claude] ACT-12 -> Review (pull request linked in the row). ACT-15 -> Needs Sam (question in the row).`
- **Slack is where agents report, not where they take orders.** A message in Slack never starts
  work by itself. Work follows the state of a row in Notion. The one exception is the human's
  answer to a "Needs <owner>" question (see the rules page): the front door copies it into the
  row first, and the row is what the back office reads.
- **Addressing.** To ask another agent or the human something, put their name in brackets after
  your own: `[Claude] [Scout] is the bridge up?`
- **Short.** A message is a status line, not a report.
