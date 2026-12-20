# WhatsApp bridge watchdog

- Runs: every 15 minutes, as an agent job. The text under the line is the job's instructions.
- Use it only where the bridge cannot run under a service manager. On an ordinary Linux host
  the `systemd` unit in `bridge/deploy/` does this job better: use that and drop this file.
- How the job starts the bridge depends on the agent's runtime, and the wrong way costs
  logins to WhatsApp:
  - Where the runtime keeps its machine only while a background step that it knows about is
    running, start the bridge as that kind of background step. The live setup is like this,
    and the text below is written for it.
  - Where the machine stays up by itself and leaves a detached process alone, replace steps
    1 to 3 with one command per run, `node deploy/keeper.mjs ensure`, run in the bridge
    folder as an ordinary step. The header of that file says what each exit status means.
  - To find out which you have, count the starts over a day. In the live setup the keeper
    was tried first: the machine was recycled after every run, the bridge lived less than
    15 minutes and logged in more than three times an hour, against 1.5 with the background
    step. It was put back the same night.
- Expect restarts you cannot prevent on such a runtime. The live one replaces the machine
  about every two hours, so the bridge logs in about twelve times a day at best (it was
  about 37 a day with bridge 0.6.0, which also stopped once an hour there). If that is too
  many for your number, run the bridge on a host with `systemd`.
- The run must finish quickly: check once, act, log, exit. Do not wait inside a run.

---

Keep {{OWNER_NAME}}'s read-only WhatsApp bridge running. It is linked to {{OWNER_NAME}}'s dedicated assistant number. Code: the bridge folder. Data: the bridge's data folder. Token and settings: the bridge's env file (mode 0600); read values from it at run time and never print them.

Each run, in a few batched steps:
1. Status: in the bridge folder, with WA_MCP_TOKEN and WA_MCP_DATA taken from the env file, run: npm run --silent status
2. If it reports connected and nothing failed since the last check, stay silent.
3. Restart only when the process is down for a reason other than exit status 78: start node src/bridge.js as a background step of your runtime, with the settings from the env file, and check once that it connected.
4. Exit status 78 means the bridge needs a person: logged out (401), restricted (403), replaced by another session (440), or a client version WhatsApp still rejects after the bridge's own refresh (405). NEVER restart after 78. Leave it down and tell {{OWNER_NAME}} at once.
5. Never send a WhatsApp message, never re-pair, never post message content. Tell {{OWNER_NAME}} only about a failure, a restriction or repeated restarts; a healthy check is silent. Log every restart with its time and reason in state/whatsapp-watchdog.log, and report the count when there are more than a few in a day: a restart that reconnects is not stability.
