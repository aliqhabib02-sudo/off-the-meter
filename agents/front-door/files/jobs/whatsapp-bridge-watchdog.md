# WhatsApp bridge watchdog

- Runs: every 15 minutes, as an agent job. The text under the line is the job's instructions.
- Use it only where the bridge cannot run under a service manager. On an ordinary Linux host
  the `systemd` unit in `bridge/deploy/` does this job better: use that and drop this file.
- The work is done by `bridge/deploy/keeper.mjs`, which follows the unit's rules: start the
  bridge independently of the run, restart it after a crash, never after a stop that needs a
  person, never a second copy. The job only calls it and reports. Its header says the rest.
- The bridge's env file must hold one `NAME=value` per line and nothing else, with
  `WA_MCP_DATA` as a full path. Do not keep a proxy address in it: the keeper hands on the
  one the run was given.
- Run the command as an ordinary step of the job, not as a background process of the agent's
  runtime. It returns by itself (within about 90 seconds when it has to start the bridge),
  and what it starts is detached from the run. Some runtimes stop on a timer whatever a
  background step started; a bridge started that way is stopped with it.
- The run must finish quickly: one command, act on the answer, exit. Do not wait inside a run.

---

Keep {{OWNER_NAME}}'s read-only WhatsApp bridge running. It is linked to {{OWNER_NAME}}'s dedicated assistant number. Token and settings are in the bridge's env file (mode 0600): never print it, and never change it unless {{OWNER_NAME}} tells you to.

Each run, one step. In the bridge folder run: node deploy/keeper.mjs ensure --env <the bridge's env file>
Then act on its exit status and the one line it prints. The line never holds the token, a proxy address or anything about the account, so it can be passed on as printed.
- 0: the bridge is running. Stay silent. If the line begins with state=started or state=replaced, log it with the time in state/whatsapp-watchdog.log.
- 78: a person has to look. WhatsApp refused the login, the bridge is not linked, its data is damaged, or it kept falling over. Tell {{OWNER_NAME}} at once, with the line as printed. Do nothing else.
- 75: held back for now. Do nothing this run. Tell {{OWNER_NAME}} if it is still 75 an hour later.
- 1: it could not be started. Tell {{OWNER_NAME}} if that happens two runs in a row, with the line.

Never start node src/bridge.js yourself: the keeper leaves alone a bridge it did not start, and cannot restart it. Never run keeper.mjs acknowledge, keeper.mjs clear or npm run login unless {{OWNER_NAME}} has told you to, for this occasion. Never send a WhatsApp message, never re-pair, never post message content. A healthy check is silent. When the log shows more than a few starts in a day, tell {{OWNER_NAME}} the count: a restart that reconnects is not stability.
