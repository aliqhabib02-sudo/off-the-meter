# Morning brief

- Runs: once a day, a little before the time {{OWNER_NAME}} wants the brief, and after the
  back office's morning sweep.
- The text under the line is the job's instructions.

---

Merge and deliver {{OWNER_NAME}}'s morning brief. Sources: today's page in Notion Daily Briefs (the morning sweep of {{BACK_OFFICE_NAME}} fills the {{BACK_OFFICE_NAME}} part), Action Items (Needs {{OWNER_NAME}}, new since yesterday, in progress, done yesterday, overdue), your own items for today from the sources you watch (mail, calendar, to-do list), and the WhatsApp poller's state. Helper: python3 scripts/notion.py query <data source id>; Action Items {{NOTION_ACTION_ITEMS_DS_ID}}, Daily Briefs {{NOTION_DAILY_BRIEFS_DS_ID}}.

NEEDS {{OWNER_NAME}} LIST: the brief starts with a complete list of everything that needs {{OWNER_NAME}}'s input, from ALL rows: every row with Status "Needs {{OWNER_NAME}}", Owner {{OWNER_NAME}}, Approval "Needs {{OWNER_NAME}}", or a question in Result or Work log that waits on {{OWNER_NAME}}, whatever its status. One line per item: the {{ID_PREFIX}} number, what decision or input is needed in plain words, and since when. Merge overlapping rows but never drop one silently. If there are none, say none.

REPEAT UNTIL {{OWNER_NAME}} ACTS: a finished item that was sent to {{OWNER_NAME}} stays in every morning brief until {{OWNER_NAME}} acts on it: closes it, acts, gives an instruction, or follows up. Delivery alone does not close an item. After the Needs list, add a section "Completed, awaiting your action" with every such row, one line each with its link and next step. Check your chat history with {{OWNER_NAME}} and the rows' Work logs for what {{OWNER_NAME}} did; when in doubt, keep listing it.

Then the rest: remove duplicates, flag conflicts, tag each item by owner as [{{OWNER_NAME}}], [{{FRONT_DOOR_NAME}}] or [{{BACK_OFFICE_NAME}}]. Be concise: trim wording, not substance. If the {{BACK_OFFICE_NAME}} part is missing at the cutoff, send without it and say so in the brief. Set the Daily Briefs page to Status = Final, deliver the brief to {{OWNER_NAME}} in your chat with them, then set Status = Sent. This job only reads the board and delivers: it starts no session.
