# WhatsApp bridge watchdog

- Runs: every 15 minutes, as an agent job. The text under the line is the job's instructions.
- Use it only where the bridge cannot run under a supervisor. On an ordinary Linux host the
  `systemd` unit in `bridge/deploy/` does this job better: use that and drop this file.
- The run must finish quickly: check once, act, log, exit. Do not wait inside a run.

---

Keep {{OWNER_NAME}}'s read-only WhatsApp bridge running. It is linked to {{OWNER_NAME}}'s dedicated assistant number. Code: the bridge folder. Data: the bridge's data folder. Token and settings: the bridge's env file (mode 0600); read values from it at run time and never print them.

Each run, in a few batched steps:
1. Status: in the bridge folder, with WA_MCP_TOKEN and WA_MCP_DATA taken from the env file, run: npm run --silent status
2. If it reports connected and nothing failed since the last check, stay silent.
3. Restart only when the process is down for a reason other than exit status 78: start node src/bridge.js in the background with the settings from the env file, independently of this run, and check once that it connected.
4. Exit status 78 means the bridge needs a person: logged out (401), restricted (403), replaced by another session (440), or a client version WhatsApp still rejects after the bridge's own refresh (405). NEVER restart after 78. Leave it down and tell {{OWNER_NAME}} at once.
5. Never send a WhatsApp message, never re-pair, never post message content. Tell {{OWNER_NAME}} only about a failure, a restriction or repeated restarts; a healthy check is silent. Log every restart with its time and reason in state/whatsapp-watchdog.log, and report the count when there are more than a few in a day: a restart that reconnects is not stability.
