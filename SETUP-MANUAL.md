# Setup by hand

The same setup as [`SETUP-FOR-AGENT.md`](SETUP-FOR-AGENT.md), done by a person. Use it if you
would rather not hand the job to a Claude Code session, or if the session could not do a step.
Allow about an hour. You need a computer with `python3`, `curl` and `git`.

Labels in Slack, Notion and Claude change over time. Where a label here does not match what
you see, the linked documentation is right.

## 1. Slack

Follow [`slack/README.md`](slack/README.md): one private channel, two bots. Note the channel
ID and your own member ID. The tokens stay on Slack's pages until a later step asks for them.

## 2. Notion

1. Open <https://www.notion.so/profile/integrations> → **New integration**. Name it
   `AI Team Back Office`, choose your workspace, type **Internal**. Save. Its
   **Internal Integration Secret** is the back office's Notion token; it stays on this page
   until step 3 asks for it.
2. Do the same again with the name `AI Team Front Door`.
3. Create an empty page, for example `AI team board`. On that page open `•••` →
   **Connections** and add both integrations. Everything the builder creates goes inside this
   page, and the integrations can see nothing outside it.

## 3. Build the board

```bash
git clone <this repository> off-the-meter && cd off-the-meter
cp config.example.json config.json        # then edit it: names, time zone, areas, Slack IDs
```

Give the two back-office tokens to this terminal without leaving them in your shell history:

```bash
read -rs NOTION_TOKEN && export NOTION_TOKEN          # paste the back-office Notion secret, press Enter
read -rs SLACK_BOT_TOKEN && export SLACK_BOT_TOKEN    # paste the back-office bot token (xoxb-), press Enter
```

```bash
python3 notion/build_board.py --config config.json --parent "<link to your page>" --dry-run
python3 notion/build_board.py --config config.json --parent "<link to your page>"
python3 scripts/selftest.py   --config config.json --ids ids.json
python3 scripts/render.py     --config config.json --ids ids.json
```

The page link is the one from **Share** → **Copy link**. The builder can be run again at any
time: it creates nothing twice. `config.json`,
`ids.json` and `rendered/` stay on your computer; git ignores them. A copy of the first two is
kept on the Notion page Setup record.

## 4. The Claude environment

In Claude Code on the web (claude.ai/code), create a cloud environment named
`ai-team-back-office`. Current steps:
<https://code.claude.com/docs/en/cloud-environments>.

- Network access: **Limited**, with package managers allowed.
- Under **Network secrets** add two entries, both sent as `Authorization: Bearer`:
  host `api.notion.com` with the back-office Notion secret, and host `slack.com` with the
  back-office bot token.
- No environment variables, no setup script.

Do not put either token into one of the cloud environment's variables: those can be read by
anything that runs in a session. A network secret cannot.

## 5. The two scheduled tasks

Open <https://claude.ai/code/routines> → **New task**. Current steps:
<https://code.claude.com/docs/en/routines>.

**Back office**

1. Name: `Back office`. Instructions: the whole content of
   `rendered/back-office/back-office.prompt.txt`.
2. Trigger → **Schedule** → custom cron: `CRON_TZ=<your time zone> 37 8,13,18 * * *`
   (three sweeps a day; without `CRON_TZ=` the times are UTC).
3. Trigger → `+` → **API**. The address it shows contains the task's ID, which starts with
   `trig_`: note it. Do **not** press Generate token yet. The token is shown only once, so it
   is made in step 7, when there is a secret store to put it in.
4. Cloud environment: `ai-team-back-office`.
5. Connectors: remove everything the back office does not need. All of your connectors are
   included by default.
6. Repository: add the ones the back office may change code in, or none.
7. Create.

**Weekly Notion sort**

The same, with the name `Weekly Notion sort`, the instructions from
`rendered/back-office/weekly-sort.prompt.txt`, the schedule
`CRON_TZ=<your time zone> 43 7 * * 1`, no API trigger, no connectors and no repository.

Then put the Back office task's ID into `config.json` as `back_office_trigger_id` and run:

```bash
python3 scripts/render.py     --config config.json --ids ids.json --strict
python3 notion/build_board.py --config config.json --parent "<link to your page>"
```

The second command creates nothing new. It refreshes the Notion page Setup record, so that the
copy of `config.json` kept there includes the task's ID.

## 6. Prove the loop

```bash
python3 scripts/selftest.py --config config.json --ids ids.json --queue
```

Open the Back office task and press **Run now**. Within a few minutes the test row in Action
Items should be in Review with a result that starts with "For <your name>", and the channel
should show one line from the back office.

The two tokens are no longer needed in this terminal:

```bash
unset NOTION_TOKEN SLACK_BOT_TOKEN
```

## 7. The front door and the bridge

1. On your always-on Linux machine, install the bridge: [`bridge/README.md`](bridge/README.md).
   Link a **dedicated WhatsApp Business account** named "<Your name>'s AI assistant", for
   example "John Doe's AI assistant". Never link your main number. Read
   [`docs/WHATSAPP-RISKS.md`](docs/WHATSAPP-RISKS.md) first.
2. Set up your front-door agent: [`agents/front-door/README.md`](agents/front-door/README.md).
   It needs `rendered/front-door/files/` and `rendered/values.txt`, and in its secret store its
   Slack bot token and app-level token and its Notion token (the second integration).
3. Now make the start token: the Back office task → Edit → Trigger → API → **Generate token**.
   It is shown once. Put it straight into the front door's secret store.
4. In the Notion database Keys and tokens, set Status to Active for each token that exists.

## If something fails

[`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md).
