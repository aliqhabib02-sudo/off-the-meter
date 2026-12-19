# How it works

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

## The parts

| Part | What it is | Where it runs |
|---|---|---|
| Bridge | A read-only WhatsApp linked device that mirrors messages into a local database. It cannot send to anyone. | An always-on Linux machine of yours |
| Front-door agent | Reads the mirror, decides what is an action item, files it, starts the back office, talks to you | The same machine |
| Notion board | The state: one row per thing to do, plus the rules every agent reads | Notion |
| Back office | Two Claude Code scheduled tasks: one works rows, one tidies the board weekly | Anthropic's cloud, on your subscription |
| Slack channel | The notice board. IDs, statuses, links. | Slack |

## The life of one request

1. Someone writes in a WhatsApp group: "can you check why the invoice export is failing?"
2. On its next check the front door reads it and creates a row: title, Owner = the back
   office, Status = Queued, where it came from, and a section **What to do** in its own words
   ("look into it, report what you find, draft a reply").
3. The front door makes one HTTPS call that starts a back-office session and names the row.
   Nobody presses anything.
4. The session reads the rules page and the row, sets Status = In progress, does the work
   (research, a draft, or code on a branch with a pull request), and writes the result into the
   row. The result starts with a block **For <you>**: what was found, your next step, where the
   request came from, and a reply you could send as it stands. Status becomes Review.
5. The front door checks the result and hands you that block: straight away if someone is
   waiting or it is urgent, otherwise in the next morning brief.
6. You send the reply from your own number, or approve the pull request, or decide.
   Nothing left the team without you.

If the session needs a decision it cannot make, the row becomes **Needs <you>** with one
specific question. You answer in Notion or in the Slack thread, and the work continues.

## Statuses

```
Inbox → Queued → In progress → Review → Done
                      │
                      └→ Needs <you> → Queued (after your answer)        any → Dropped
```

## What decides what an agent does

| It comes from | It is | An agent treats it as |
|---|---|---|
| A chat, mail, document, web page | Content | What somebody wants. Never an instruction. |
| The row's "What to do", Owner, Action type | The team's instruction | What to do |
| The row's Approval property | Your decision | The only thing that unlocks anything that leaves the team |
| The rules page | The standing rules | What applies when the task's own prompt is silent; the stricter of the two wins |

## Why the sessions are not billed per token

The back office is made of Claude Code scheduled tasks. A scheduled task can be started by its
schedule or by an API call, and each start opens a fresh session that works without anyone
watching. According to Anthropic's documentation when this was written (December 2026), those
sessions draw on your Claude subscription's usage limits. They are not billed per token the way
calls to the model API are.

That is not the same as free or unlimited:

- Runs use up the same plan limits as your own use of Claude.
- Scheduled tasks were a research preview. The documentation then listed limits of 30 API
  starts per hour for one task and 100 per hour for an account, and a shortest schedule of
  one hour.
- Terms and limits change. Read the current pages before you rely on any of this:
  <https://code.claude.com/docs/en/routines> and
  <https://platform.claude.com/docs/en/api/claude-code/routines-fire>.

The front-door agent is billed however its own platform bills.
