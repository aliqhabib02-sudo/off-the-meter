# WhatsApp: read this before you link a number

The bridge is not a WhatsApp product. It is not made by, endorsed by, or affiliated with
WhatsApp or Meta. It connects as a linked device using Baileys, an unofficial open-source
library that speaks WhatsApp Web's protocol.

## What can go wrong

- **The number can be restricted or banned.** WhatsApp's terms do not allow unofficial
  clients. Read-only use with ordinary traffic lowers the risk; nothing removes it.
- **A ban is on the number**, including everything else that number does.

## What to do about it

- **Use a dedicated WhatsApp Business account.** Never link your main personal or business
  number. Put a separate number in the WhatsApp Business app and add it to the groups you want
  mirrored.
- **Name it for what it is.** Set the account's name to **"<Your name>'s AI assistant"**, for
  example "John Doe's AI assistant". The name is what people see in the group's member list,
  so nobody has to guess what the extra number is.
- **Keep it read-only.** Do not add sending. The agents draft; you send from your own number.
- **Do not link and unlink repeatedly**, and do not run two bridges on one number.

## The people in the groups

A number that sits in a group and stores its messages is recording that group.

- **Tell the people in each group** that an assistant number is present and what it does.
  The account's name ("John Doe's AI assistant") is the first signal; a line in the group
  description is a simple second one.
- **Laws on recording, consent and personal data differ by country** and by what the messages
  contain. Whether you may mirror a group, how long you may keep messages, and what you must
  tell people are your responsibility. Nothing here is legal advice.
- **Client confidentiality.** Summaries of client messages end up in your Notion workspace and
  are read by the agents' model providers. Check that this fits your agreements with clients.

## Keeping the footprint small

- The bridge's **blocklist** keeps named chats and people out of the database entirely.
- Messages live in one folder on your machine. Delete it and they are gone from the mirror.
- To stop: on the phone, open WhatsApp → Linked devices → log the bridge out.
