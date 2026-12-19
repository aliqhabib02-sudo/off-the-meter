# whatsapp-mcp-hardened (the bridge)

This folder is the WhatsApp side of [off-the-meter](../README.md). It works on its own too.
Before linking a number, read [`../docs/WHATSAPP-RISKS.md`](../docs/WHATSAPP-RISKS.md): use a
dedicated WhatsApp Business account whose name says what it is.

A **read-only** WhatsApp bridge. It links to a WhatsApp account as a linked device,
mirrors the messages it receives into a local SQLite database, and lets an agent read,
search and download attachments from that mirror over MCP.

It cannot send to anyone. There is no message, reply, reaction, read-receipt, typing or
presence code path in the daemon or the MCP server, no setting that adds one, and the
WhatsApp library underneath is configured so that it has nothing to re-send and no way to
send it. The single exception, added at the owner's request: when a message arrives that
this device cannot decrypt, the bridge asks **the account's own phone** for a copy. That
request goes to the account's own number and nowhere else, carries no text, and can be
switched off (`WA_MCP_PHONE_RESEND=0`). See [Unreadable messages](#unreadable-messages).

Forked from [nelcolon/whatsapp-mcp](https://github.com/nelcolon/whatsapp-mcp) (MIT) at
`f695dcc` and rewritten after two security reviews. What changed and why is in
[SECURITY.md](SECURITY.md).

## What runs

| Process | Started by | Does |
|---|---|---|
| `src/bridge.js` | systemd `--user` | Holds the WhatsApp socket, writes to SQLite, serves an authenticated API on `127.0.0.1` with two routes: `GET /status`, `POST /download` |
| `src/mcp.js` | the agent's MCP client (stdio) | Reads SQLite directly through a connection that cannot write; calls the bridge only for status and media download |

The two processes share `WA_MCP_TOKEN`. It is never sent over the socket: every request is
signed with it (HMAC, with a timestamp and a single-use nonce) and every answer is signed
back, so neither side can be impersonated by another program that takes the port.

MCP tools: `whatsapp_status`, `list_chats`, `read_chat`, `search_messages`,
`get_message_context`, `list_contacts`, `list_unreadable`, `download_media`.

Everything the bridge keeps lives in one directory (`WA_MCP_DATA`):

```
<data>/            0700
  auth/            0700   WhatsApp session keys — whoever has these IS the linked device
  media/           0700   downloaded attachments, 0600
  whatsapp.db*     0600   messages, chats, contacts (plaintext); notes about unreadable messages (no text)
  bridge.pid       0600   single-instance lock
```

## Requirements

Linux, Node.js **22.13 or newer** (tested on 22.23 and 24.24). No native build step, no
ffmpeg, no browser. The tests also need the `openssl` command: they generate their own
throwaway certificates on the first run.

## Install

```bash
git clone <this repo> ~/off-the-meter
cp -r ~/off-the-meter/bridge ~/whatsapp-mcp-hardened   # the service files expect this folder name
cd ~/whatsapp-mcp-hardened
npm ci --ignore-scripts            # exact versions from package-lock.json; no install scripts needed
npm audit                          # expect: found 0 vulnerabilities
npm test                           # 199 tests, about 3 minutes. Contacts nothing: a fake WhatsApp socket,
                                   # plus the real library pointed at a loopback socket on this machine.
```

## Configure

```bash
mkdir -p ~/.config/whatsapp-bridge
install -m 600 .env.example ~/.config/whatsapp-bridge/env
# edit it: set WA_MCP_TOKEN (openssl rand -hex 32) and WA_MCP_DATA
```

| Variable | Default | |
|---|---|---|
| `WA_MCP_TOKEN` | — | **Required**, ≥ 32 characters. The bridge exits without it; the MCP server refuses to call the bridge without it. Used to sign requests and answers; never transmitted. |
| `WA_MCP_DATA` | `./data` | The data directory above. |
| `WA_MCP_PORT` | `8776` | API port. The address is always `127.0.0.1`. |
| `WA_MCP_BLOCKLIST` | empty | Chats and people that must never be stored. See below. An entry that cannot work stops the bridge from starting. |
| `WA_MCP_FULL_HISTORY` | off | `1` asks WhatsApp for the full history dump on link. |
| `WA_MCP_PHONE_RESEND` | on | `0` stops the bridge asking the account's own phone for messages it could not read. With `0` the bridge sends no message of any kind; unreadable messages are still counted. |
| `WA_MCP_PROXY` | off | `1` reaches WhatsApp through the HTTP proxy named in `HTTPS_PROXY` (or `ALL_PROXY`). Any other value than `1`, `0` or empty stops the bridge from starting. See [Behind a proxy](#behind-a-proxy). |
| `WA_MCP_MEDIA_MAX_MB` | `200` | Largest attachment to download. |
| `WA_MCP_MIN_FREE_MB` | `500` | A download that would leave less free disk space than this is refused. |
| `WA_MCP_LOG` | `warn` | `warn`, `error`, `fatal` or `silent`. Lower levels are refused. |
| `WA_MCP_WA_VERSION` | bundled | The WhatsApp Web version to present, e.g. `2.3000.1058888057`. Rarely needed: the bridge finds the current one itself when WhatsApp rejects the one in use. A value that is not a version stops the start (status 78). See below. |
| `WA_MCP_VERSION_LOOKUP` | on | `0` stops the bridge reading the current WhatsApp Web version from `web.whatsapp.com` after a 405. With `0` a 405 stops the bridge (status 78) until `WA_MCP_WA_VERSION` is set by hand. `npm run check-version` still reads it, because a person asked. |

There is no read-only switch (it is always read-only) and no bind-address setting.
**Client version (405).** WhatsApp stops accepting old WhatsApp Web versions, and answers
a login with one by closing it with 405. The version bundled with the pinned library was
already refused at this bridge's first real link (reported 2026-12-14), and whichever
version is in use will be refused one day too. When that happens the bridge:

1. reads `https://web.whatsapp.com/sw.js`, over the same route as everything else
   (the proxy tunnel when `WA_MCP_PROXY=1`), and takes one number from it, the
   `client_revision`. The version is `2.3000.<client_revision>`;
2. logs in again after the usual wait, announcing that version. Once WhatsApp has
   accepted that login, and not before, the version is saved in `wa-version.json` in
   the data directory (mode 0600), and later starts use it from the first login on;
3. stops with status 78 if that login is refused as well (nothing is saved then), or if
   WhatsApp's answer is no use: the file is refused (403, 404) or redirected, holds no
   version, or names the version that was just refused. It never repeats a login with a
   version already refused, and a looked-up version earns a further lookup only after a
   connection with it has held for a minute;
4. keeps asking when the question itself did not get through. If the network or the
   proxy is down (a proxy that refuses, asks for credentials or inspects TLS counts as
   down), it asks again with the backoff of a dropped connection, 2 s doubling to
   5 minutes. If WhatsApp's server answers that it is busy (408, 429, 5xx), it asks again
   every 5 minutes. No login is attempted while it waits, and the stored history stays
   readable. This waiting has no end: at worst one small request every five minutes,
   until the route works or someone stops the service. While linking (`npm run login`)
   there is no waiting: the command ends with the reason.

The request carries no cookie, credential or account identifier, and nothing in the
answer is executed or stored except that number. The bridge makes it after a 405 and at
no other time; the only other thing that makes it is `npm run check-version`, below. The
link itself is unaffected throughout. While the bridge waits, `npm run status` shows
`"connection": "closed"` and a `last_error` saying the version could not be looked up yet.

`WA_MCP_WA_VERSION` still works and is used as given. A saved looked-up version takes
its place only while the setting is exactly what it was when that version was looked up
and accepted. Change the setting, add one or remove it, and the setting is obeyed and the
saved version ignored: that is the way out if a saved version is ever wrong. The same
holds for the library's own version when nothing is set. `WA_MCP_VERSION_LOOKUP=0` turns
the lookup after a 405 off. To see what the bridge would find, without touching the data
directory, the link or a running bridge:

```bash
set -a; . ~/.config/whatsapp-bridge/env; set +a; npm run check-version
# client version in use: 2.3000.1043857760 (the one the library carries)
# current at web.whatsapp.com: 2.3000.<n>        exit status 0; 1 when it could not be read
```

`npm run status` shows the version in use (`wa_version`) and where it came from
(`wa_version_source`: `bundled`, `configured` or `looked-up`).

`WA_MCP_PHONE_RESEND` is the only setting that changes what the bridge may transmit, and
the only thing it governs is the request to the account's own phone. `WA_MCP_PROXY` changes
the route the same traffic takes, not the traffic.

## Link the account (once, by a person, on purpose)

Link a **dedicated WhatsApp Business account**, never your main number. Before linking, set
its name in the WhatsApp Business app so that it says what it is, in the form
**"<Your name>'s AI assistant"**, for example "John Doe's AI assistant". Everyone in a group
then sees that an assistant is present.

Linking adds a device to the account, so it only happens when someone runs it by hand:

```bash
set -a; . ~/.config/whatsapp-bridge/env; set +a
node src/bridge.js --login --phone 15551234567     # the assistant number, digits with country code
```

It prints an 8-character pairing code on the terminal (stderr). On the phone: WhatsApp →
Linked devices → Link a device → *Link with phone number instead*. When it prints
`connected to WhatsApp`, stop it with Ctrl-C and start the service.

Run this in a terminal, not under systemd: the code is shown to whoever can read the
output, and under systemd that would be the journal. The code is requested once per run.
If linking does not complete the command exits; wait a few minutes before trying again
rather than looping. Leftovers of an attempt that was never completed are moved aside
(`auth.stale`) on the next start and can be deleted.

## Run as a service

```bash
mkdir -p ~/.config/systemd/user
cp deploy/whatsapp-bridge.service ~/.config/systemd/user/
# edit WorkingDirectory and the node path in ExecStart (command -v node)
systemctl --user daemon-reload
systemctl --user enable --now whatsapp-bridge
loginctl enable-linger "$USER"
journalctl --user -u whatsapp-bridge -f
set -a; . ~/.config/whatsapp-bridge/env; set +a; npm run status     # asks the running bridge, signed like the MCP server does
```

`deploy/whatsapp-bridge.hardening.conf` is an optional drop-in that makes the file system
read-only outside the data directory and filters system calls. Its header says how to
enable it and how to remove it if this machine cannot apply it.

Exit status **78** means "a person needs to look": no token, not linked, logged out (401),
restricted or banned (403), client version rejected and not correctable by the lookup
above (405), session replaced by another client (440), damaged database,
a second copy running, a blocklist entry that cannot work, a `WA_MCP_WA_VERSION` that is
not a version, `WA_MCP_PROXY=1` without a usable proxy address, or WhatsApp's server
turning the connection itself away with an HTTP 4xx before any login. The unit does not
restart after 78. Any other failure is restarted by systemd after 60 s, at most 5 times
in 10 minutes.

A connection that fails underneath the session is none of these: the proxy refusing or
asking for credentials, a certificate that does not check out, no route. The library
reports such failures with a status of its own (500 for anything it does not recognise),
which is not WhatsApp's 500. The bridge says `could not reach WhatsApp (…)` and tries
again with the backoff below; it does not stop, and it never advises a new link for it.

**A login WhatsApp refused is not repeated, whatever starts the bridge.** When WhatsApp
refuses the account, the session or the client (403, 405, 411, 440, 500, said by WhatsApp
inside the session), the bridge notes that in the data directory (`refused.json`: the
code, the time, its own sentence about the code) and from then on declines to start, with
status 78 and before it touches the network. A service manager that has forgotten, a
watchdog, a rebuilt machine: none of them can make it log in again. After a person has
looked:

```bash
npm run acknowledge        # removes the note; contacts nobody; needs no token or proxy
```

It acts on the data directory its own settings name, and says which one that is; on a
machine run by the keeper (below), use `node deploy/keeper.mjs acknowledge`, which reads
the keeper's environment file. Linking again (`npm run login`) is never held back, and a
login WhatsApp accepts removes the note. For a rejected client version (405), changing
`WA_MCP_WA_VERSION` is enough.

A rejected client version is noted the moment WhatsApp says so, before the lookup. If the
bridge is stopped while the current version is still unknown, the next start does not log
in with the rejected one again: it asks `web.whatsapp.com` first, however often it is
restarted, and logs in only once a different version has been named.

### Where there is no service manager you can use

Some machines have no systemd you can reach, or rebuild themselves so often that
nothing registered with it survives: an agent's own VM, a container, a sandbox whose
only clock is a job runner. For those, `deploy/keeper.mjs` does the unit's job by the
unit's rules. One command, called from whatever runs on a schedule there:

```bash
node deploy/keeper.mjs ensure --env ~/.config/whatsapp-bridge/env
```

It starts the bridge detached if it is not running and otherwise leaves it alone. It
prints one line beginning with `state=` and exits 0 (running), 78 (a person needs to
look; nothing was started), 75 (held back for now) or 1 (could not start, with the
reason). After a crash the bridge is restarted after 60 s; after 5 starts in 10 minutes,
or after status 78, not until `keeper.mjs clear` or a restart of the machine; after a
login WhatsApp refused, not until `keeper.mjs acknowledge` (the note above), restart or
no restart. `--dry-run` says what it would do. `status` and `stop` are the other
commands; the header of the file has the details.

**Check that it fits your machine before relying on it.** The keeper starts the bridge
detached, which only helps where the machine stays up by itself and leaves a detached
process alone. Some agent runtimes keep a machine only while a background step that they
know about is running, and recycle it otherwise. On one of those a bridge started by the
keeper was gone within minutes, and every scheduled `ensure` became one more login to
WhatsApp: more than three an hour, against 1.5 when the runtime's own background step
started `node src/bridge.js`. So count the `started the bridge` lines in the log over the
first hours, and if there is one for nearly every scheduled run, stop using the keeper
there (`keeper.mjs stop`) and start the bridge the way that runtime keeps alive.

The environment file is read strictly, one `NAME=value` per line (`export`, quotes,
blank lines and `#` comment lines are fine; anything after the `=` is the value,
a trailing comment included). A line that
is anything else stops `ensure` and is named by its number: a setting dropped in silence
could be the blocklist.

On such machines the proxy address often belongs to one run and changes with the next.
The keeper passes the calling run's address to the bridge in the process environment,
as a shell would, and writes it nowhere. So leave `HTTPS_PROXY` out of the environment
file there: a copy in a file is a stale credential at best. A running bridge is replaced
only when the keeper started it, its status says the proxy last answered HTTP 407
(`proxy_error`), and the calling run holds a different address; at most once in 20
minutes.

The log is `~/.local/state/whatsapp-bridge/bridge.log`. The bridge writes its status
lines into it itself, with the time in front (`WA_MCP_LOG_TIME=1`, which the keeper
sets), so it neither waits for the keeper nor ends with it.
What no keeper can do: outlive the machine. If the machine is replaced every hour, the
bridge is down from that moment until the next scheduled `ensure`. WhatsApp keeps
messages for a linked device that is briefly away, so they arrive late, not never.

While running, a dropped connection is retried by the bridge itself: 2 s, 4 s, 8 s … capped
at 5 minutes, with jitter, one socket at a time. The stored history stays readable
throughout.

## Behind a proxy

Off by default. Without `WA_MCP_PROXY=1` the bridge connects to WhatsApp directly, reads
none of the proxy variables in its environment (`HTTPS_PROXY`, `ALL_PROXY`, `HTTP_PROXY`,
`NO_PROXY`) and never contacts a proxy; if direct connections are not possible it stays
disconnected and keeps retrying. Do not set `NODE_USE_ENV_PROXY` for this service: where
Node itself routes requests to a proxy, the bridge refuses those connections in either
mode, because the only way to a proxy it allows is its own tunnel.

On a machine whose only way out is an HTTP proxy, put both of these in the service's
environment file (the one that is mode 600; a proxy address can contain a password):

```
WA_MCP_PROXY=1
HTTPS_PROXY=http://proxy.example.internal:3128
```

The address is read once at start from `HTTPS_PROXY`, `https_proxy`, `ALL_PROXY`,
`all_proxy`, the first that is set. `http://user:password@host:port` is accepted and sent
as `Proxy-Authorization: Basic`. Only plain HTTP proxies that support `CONNECT` are
supported (no `https://` proxies, no SOCKS); `NO_PROXY` is not consulted, because in this
mode nothing is ever connected directly.

What the mode does, and what it refuses:

- The proxy is asked for `web.whatsapp.com:443` and `mmg.whatsapp.net:443`, the same two
  hosts as without a proxy, and for nothing else. Its policy has to allow both.
- The bridge process can open one kind of connection: to the proxy, and only to say
  `CONNECT <WhatsApp host>:443`. A direct connection to WhatsApp, to any other host, or to
  the proxy for any other purpose is refused inside the process.
- There is no fallback. If the proxy is unreachable, refuses, stalls or answers with
  something other than a plain success, that connection attempt fails; the bridge reports
  it once (`proxy: …`) and retries with the usual backoff. It never tries a direct route.
  `/status` carries the proxy's last such answer as one fixed word (`proxy_error`:
  `HTTP 407`, `PROXY_TIMEOUT`, …) until a tunnel opens again.
- TLS runs end to end between the bridge and WhatsApp, inside the tunnel, and the
  certificate is checked against the public certificate authorities built into Node and
  nothing else. A proxy that opens TLS to inspect it is refused, even if its certificate
  authority is installed on the machine or named in `NODE_EXTRA_CA_CERTS`. The bridge then
  says `proxy: the connection it opened did not present WhatsApp's own certificate` and
  stays disconnected. (Making an exception for one named authority would be a code change,
  on purpose.)
- The proxy's address, port and credentials are never written to the log, to an error
  message, to `/status` or to a tool reply. Start-up prints only which variable was used.

What the proxy's operator can see: that this machine talks to `web.whatsapp.com` and
`mmg.whatsapp.net`, when, and how much; and the proxy credentials, if any. Not message
content, contacts or media: those are inside TLS, and the WhatsApp session inside that has
its own encryption, checked against WhatsApp's key.

`npm run status` shows the route in use (`"network": "proxy"` or `"direct"`), and
`whatsapp_status` adds a `network:` line when it is the proxy.

## Connect the agent

Register `src/mcp.js` as a stdio MCP server with the same token and data directory. This
puts the token into the MCP client's config file: keep that file readable by your user only
(mode 0600) and out of any repository, or have the client load the token from its secret
store if it has one.

```json
{
  "mcpServers": {
    "whatsapp": {
      "command": "node",
      "args": ["/home/USER/whatsapp-mcp-hardened/src/mcp.js"],
      "env": {
        "WA_MCP_TOKEN": "<same value as the bridge>",
        "WA_MCP_DATA": "/home/USER/whatsapp-bridge-data",
        "WA_MCP_NO_DOTENV": "1"
      }
    }
  }
}
```

Reading and searching work even when the bridge is stopped. `download_media` needs the
bridge running and connected; it returns a local path under `<data>/media/`.

Message text, names and file names in tool output were written by other people. The MCP
server says so in its instructions and marks multi-line messages so they cannot imitate
another transcript line, but the agent reading them must still treat them as data.

## Unreadable messages

Sometimes a message arrives that this device cannot read: its encryption session with the
sender is out of step, WhatsApp delivered a "not available on this device" placeholder, or
the message is view-once. The text is then not in the mirror. So that this is visible
instead of silent, the bridge keeps a note for each one: chat, message id, time, the
reason, whether the phone was asked and whether a readable copy arrived later. A note
never contains text, a sender or key material.

Where the agent sees them:

- `whatsapp_status` — `unreadable: 7 noted · 2 still missing · 3 in the last 7 days`, and
  whether the phone re-send is on;
- `list_unreadable` — the notes themselves, filterable by chat, time and state
  (`missing` / `recovered`);
- `read_chat` — a line starting with `⚠` at the place in the transcript where a message is
  still missing, so a summary can say "one message here could not be read";
- `GET /status` — `unreadable`, `unreadable_missing`, `unreadable_7d`, `phone_resend`.

What the bridge does about one:

1. Immediately, like every WhatsApp client, it answers with a retry receipt that asks the
   sender's device to encrypt the message again. That usually repairs it within seconds.
2. If it is still missing after 8 seconds, it asks the account's own phone for a copy —
   one request per message, at most 20 an hour, addressed to the account's own number and
   to nobody else, containing the message's id and no text. When the phone answers, the
   message is stored like any other and the note is marked recovered. The phone has to be
   online for that; a late answer is accepted for 24 hours.
3. View-once messages are never asked for (a phone does not hand them to a linked device);
   they are only counted.

`WA_MCP_PHONE_RESEND=0` removes step 2. The bridge then transmits no message of any kind,
and whatever the sender's retry does not repair stays missing (and counted). The exact
request, the checks that hold it to that, and its costs are in
[SECURITY.md](SECURITY.md#the-one-message-this-bridge-can-send).

Not counted: messages in history batches, status updates and channels, a few kinds WhatsApp
withholds from linked devices without telling the library, and anything from a blocked chat
or person. Messages waiting for step 2 when the bridge restarts stay counted as missing and
are not asked about afterwards.

## Blocklist

`WA_MCP_BLOCKLIST=+1 555 123-4567,120363000000000000@g.us,family`

Set it in the bridge's environment, comma-separated. Each entry is one of:

| Entry | Example | Matches |
|---|---|---|
| phone number | `+1 555 123-4567`, `0015551234567`, `15551234567` | That exact number, with country code. `+`, spaces, brackets, dots and dashes are ignored. Never part of a longer number. |
| JID | `120363000000000000@g.us`, `123456789012345@lid` | That exact chat or person. Use this for groups. |
| name | `family` | Any chat, group or contact whose name contains it (at least 3 characters; case, width and invisible characters are ignored). Names only — not numbers, not message text. |

An entry that cannot work — a number without its country code, a one- or two-letter name,
a malformed JID — stops the bridge at start-up (status 78) and says which position in the
list is wrong, without printing the entry.

What a match does:

- A blocked chat (direct or group) is never written: messages are dropped before they reach
  the database, and it is absent from every read.
- A blocked **person** is dropped everywhere: their direct chat, their messages in groups
  that are not themselves blocked, and their status updates.
- WhatsApp addresses people by phone number or by a hidden id (LID), and increasingly by
  the hidden id alone. The bridge records every number ↔ hidden-id pair WhatsApp reveals
  (in message envelopes, the contact list, history batches and mapping updates) and applies
  a block to both. **Until WhatsApp has revealed the pair, a number entry cannot recognise
  messages that arrive under the hidden id only.** The moment the pair is learned,
  everything stored under the other address is erased. If a person must never be stored
  even briefly, block the chat's JID as well once you know it (`list_chats` shows it).
- Phone numbers and JIDs otherwise work from the first message. Prefer them.
- A name can only match once WhatsApp has told the bridge that name. Anything stored before
  that moment is erased when the name is learned. Because names are chosen by other people,
  a name entry is also something they can trigger: a group renamed to contain a blocked
  word is erased and blocked. That fails safe, but it is a reason to keep name entries
  specific.
- Erasing means: rows deleted and overwritten (`secure_delete`), the write-ahead log
  truncated, and downloaded files for those messages removed — at the time of the match,
  not at the next restart. Notes about unreadable messages in a blocked chat are erased
  with it, and none are written for a blocked chat or person; the phone is never asked
  about their messages.
- Adding an entry and restarting erases what was already stored for it. Removing an entry
  un-blocks new messages; erased messages do not come back.

A blocked chat is still received and decrypted in memory by the WhatsApp library, and
acknowledged to WhatsApp like any other — the bridge cannot refuse delivery. It is the
storing and exposing that is blocked.

## What WhatsApp sees

A linked device that never appears online and never sends anyone a message, read receipt,
typing or presence update. Like every linked device it produces protocol traffic that
cannot be turned off without breaking reception. `test/wire.test.js` records exactly what the pinned
library writes, by running it against a socket on this machine; the complete list is:

- the connection handshake and keep-alive pings;
- one `unavailable` presence on connect (and never another presence);
- delivery-level receipts for incoming messages, marked `inactive` — these are what make
  the sender's phone show the message as delivered (two grey ticks). Read receipts (blue
  ticks) and "played" receipts are never sent;
- acknowledgements of server notifications, receipts and call offers (calls are neither
  answered nor rejected);
- a `retry` receipt when a message cannot be decrypted, which asks the sender's device to
  encrypt it again — standard for every client, and without it such messages are lost;
- unless `WA_MCP_PHONE_RESEND=0`: for a message still unreadable 8 seconds later, one
  request to the account's own phone for a copy (a `<message>` with `category="peer"`,
  addressed to the account's own number, at most 20 an hour), and a `peer_msg` receipt to
  the account itself when the phone answers. This is the only message stanza the bridge
  can write, and no contact or group ever receives one;
- maintenance of this device's own encryption keys (pre-key upload, key queries), device
  list and privacy-setting queries, and a group-metadata query the first time a group
  without a known name is seen and when WhatsApp says group data changed;
- downloads of history and settings blobs the account's own phone announces after linking,
  and of attachments on `download_media`, all from WhatsApp's media host.

One thing other clients do is switched off because it is a message sent from the account
to other people: re-sending a message when another device asks for it. Asking the owner's
phone to re-send a message this device could not read is allowed in the narrow form above;
the library is never allowed to do it by itself. What neither the sender's retry nor the
phone supplies (view-once media, always) stays missing from the mirror, is counted, and is
still on the phone.

`download_media` fetches the encrypted file from `https://mmg.whatsapp.net`, checks it
against the message's key and decrypts it locally. Nothing is sent to the chat or to the
sender. A file that has expired from WhatsApp's servers cannot be recovered (asking the
sender's phone to re-upload it would be a send); the tool reports that the download failed.

Unofficial clients are against WhatsApp's terms of service. This bridge is built to look
like an idle linked device, which is the lowest-risk way to run one, not a no-risk way.

## Backups and removal

Stop the service, copy the data directory, start it again. To unlink: remove the device in
WhatsApp → Linked devices on the phone, then delete the data directory.

## Upgrading dependencies

Baileys is pinned to the reviewed `7.0.0-rc14`; see SECURITY.md before moving to the newer
7.x line. Versions are pinned exactly, and `test/egress.test.js` pins the list of outbound calls in
the Baileys build. After changing any version: `npm audit`, `npm test`, and if the
inventory test fails, read the new call sites before updating the expected list.
