# Security notes

> Commit hashes in this document refer to the bridge's original development history,
> which is not part of this repository. "The owner" is whoever runs the bridge.

What was wrong with upstream `nelcolon/whatsapp-mcp@f695dcc`, what this fork does instead,
and which test proves each point. Then the same for this fork's own first version
(`97518ff`), which a second, adversarial audit showed was not as closed as it claimed. Then
the one deliberate exception to "never sends" that the owner asked for after `bd4982a`: a
request to the account's own phone for a copy of a message this device could not read.
Last, an opt-in way to reach WhatsApp through an HTTP proxy, for a machine with no other
way out. Then what keeps a refused login from being repeated, and the keeper for machines without
a usable service manager. Run `npm test` to check all of it; nothing in the test suite contacts WhatsApp or
any other host.

## Findings in upstream and their fixes

| # | Upstream | Here | Proof |
|---|---|---|---|
| C1 | The bridge API had no authentication unless `WA_MCP_TOKEN` happened to be set, and accepted requests any web page could make from a browser on the same machine. `/send_file` took a path, so a page could send the session keys to any number. | The token is mandatory (≥ 32 chars) on every route; the bridge exits with status 78 before touching disk or network if it is missing. Since the second audit it is no longer sent at all: requests and answers are signed with it (see A4 below). Requests with an `Origin` or `Sec-Fetch-Site` header, a `Host` other than `127.0.0.1:<port>`/`localhost:<port>`, or a POST body that is not `application/json` are refused. There is no route that reads a file path. | `test/api.test.js`, `test/daemon.test.js` |
| H1 | `WA_MCP_READONLY=1` only hid MCP tools. `/send`, `/send_file`, `/read`, `/presence` stayed live in the daemon. | Those routes and the code behind them are deleted. The API has two routes: `GET /status`, `POST /download`. The Baileys socket is wrapped by `lockDown()` (`src/wa.js`): every function on it except `groupMetadata`, `requestPairingCode`, `end` and the narrow `askPhoneToResend` described below is replaced with one that throws, and the rest of the program only ever sees a frozen object with those four plus `ev` and `user`. There is no read-only flag to turn off. | `test/readonly.test.js`, `test/api.test.js`, `test/daemon.test.js` |
| H2 | Media was saved under a name built from the message id and file name, both chosen by the sender: path traversal out of the media directory. | `safeMediaPath()` (`src/guards.js`) builds the name from a sanitised id and a whitelisted extension and checks containment. The download source is fixed (see A3 below). Files are streamed to a `.part` file with a size cap and renamed. | `test/api.test.js` |
| M1 | Any disconnect, including being logged out, reconnected after a fixed short delay forever and re-requested a pairing code or QR each time. | `src/reconnect.js`: 401 / 403 / 411 / 440 / 500 stop the process (status 78). 405 (client version rejected) gets a lookup of the current version and one more login, then stops the same way (see "The version lookup after a 405"). Other drops back off 2 s → 5 min with jitter, one socket at a time. Linking happens only with `--login --phone`, the code is requested once per run, and a bridge that finds itself unlinked exits. | `test/reconnect.test.js`, `test/daemon.test.js` |
| M2 | Send tools were exposed to an agent that also reads untrusted message text (prompt injection could trigger sends). | No send tools exist. Transcript rendering marks continuation lines so a message cannot imitate another line; names and file names are flattened to one line. The MCP instructions tell the reader that transcript content is data. | `test/readonly.test.js`, `test/ingest.test.js` |
| M3 | The blocklist matched only the name known at the moment a message arrived, missed LID-addressed chats, and never removed data already stored. | Persistent `blocked` table; matching on JID, phone number, saved name, WhatsApp name and group subject; LID and phone-number addresses of one person are linked; a late match purges earlier rows and truncates the WAL; reads filter as well. | `test/blocklist.test.js` (scans the raw database files for the blocked text) |
| M4 | `/presence` and "typing" calls made the device visibly active. | Removed. `markOnlineOnConnect` is `false`, so Baileys announces `unavailable` and acknowledges deliveries as `inactive`. | `test/readonly.test.js`, `test/daemon.test.js` |
| L | Version looked up from GitHub at start-up; QR via an extra dependency; data directories created with the default umask; Baileys logging configurable down to protocol traces; raw error objects printed; caret-ranged dependencies with 13 open advisories. | Nothing is fetched from GitHub or at start-up (the version comes from the library or `WA_MCP_WA_VERSION`; after a 405, and only then, from WhatsApp's own host, see "The version lookup after a 405"); pairing code only, `qrcode-terminal` removed; `umask 077`, directories forced to 0700; log level clamped to `warn` or quieter, and nothing Baileys attaches to a log call is written (see A2 below); errors are reported by code or class name only; every dependency pinned exactly, `npm audit` reports 0. | `test/daemon.test.js`, `test/egress.test.js` |

## Second audit: findings in `97518ff` and their fixes

Three independent adversarial reviews of the first version, one of which drove the real
Baileys library over a loopback socket. Nothing below was found by the first version's
tests, because those used a fake socket: they proved the bridge's own code never sends, and
said nothing about what the library does by itself.

| # | Sev. | In `97518ff` | Now | Proof |
|---|---|---|---|---|
| A1 | High | **The account could be made to send.** Baileys keeps every received message in a cache and re-sends one when it gets a "retry" receipt naming its id. Any contact — or any member of a shared group — could make the account re-send a message as its owner, to them or to the whole group. `lockDown()` did not help: the library calls its own internals, not the wrapped object. | The socket is configured so there is nothing to re-send and no way to send it (`src/socket.js`): the cache is off, `getMessage` returns nothing, and `patchMessageBeforeSending` — which every outgoing message passes through — refuses. The request to the owner's phone ("re-send what I could not read") is itself a message stanza; Baileys is never allowed to make it by itself. Since `bd4982a` the bridge may make it under the conditions in the next section, and `WA_MCP_PHONE_RESEND=0` closes it again. | `test/wire.test.js` (real library; the old configuration is run as a control and does re-send) |
| A2 | High | **Signal session keys in the journal.** A dependency of Baileys (libsignal) prints complete session records with `console.info` when a session is replaced. The log redaction did not apply to it. Baileys' own warnings also carried sender ids, message ids and group ids in fields the redaction did not cover. | `src/quiet.js` makes `console` silent for the whole process, before anything else is loaded; the unit also discards stdout. `src/log.js` no longer redacts by field name: it writes only Baileys' fixed description of an event, scrubbed of anything that looks like an id or number, plus the error's class and code. | `test/log.test.js`, `test/wire.test.js` |
| A3 | High | **Download source check could be bypassed; a network error could crash the daemon.** A crafted message could carry a second media description or a `url` that Baileys preferred over the checked path, and redirects were followed: a blind request to any `*.whatsapp.*` host or to this machine. A connection dropped mid-download raised an unhandled stream error and the bridge exited. | The bridge has its own downloader (`src/media.js`). The address is always `https://mmg.whatsapp.net` + the path from the message; a host named in the message is never used; redirects are errors. The file is authenticated with the message's key (the 10-byte HMAC WhatsApp appends) before it is kept. All streams run in one pipeline, so any failure is an ordinary 502. Only the few fields a download needs are stored for a message, re-encoded and size-capped. | `test/media.test.js`, `test/api.test.js`, `test/daemon.test.js` |
| A4 | High | **The MCP server sent the token to whoever held the port**, and believed any answer. A local program that took port 8776 while the bridge was down received the token and could feed the agent arbitrary "status" text and file paths. | The token is never transmitted. Each request carries an HMAC over method, path, time, a single-use nonce and the body hash; each answer carries an HMAC over that nonce, the status and the body. The MCP server discards unsigned answers unread; the bridge rejects replays and stale requests. | `test/api.test.js`, `test/readonly.test.js` |
| A5 | High | **A stored message could be rewritten.** Message ids are chosen by senders, and a second message with the same id replaced the stored row — text, sender and time. A group member could re-attribute or alter what someone else had said, as the agent would later read it. | Stored rows are immutable to everyone but their author: a re-delivery may fill in fields that were empty and changes nothing else; a message that re-uses someone else's id is stored beside the original under a derived id. | `test/ingest.test.js` |
| A6 | High | **Blocklist gaps.** A blocked number that WhatsApp addressed by hidden id (LID) in a group was stored when the number appeared only in the "alt" field; a person blocked late kept their earlier group messages; numbers written with `+` or spaces never matched; name entries matched as substrings of numbers and JIDs; downloaded files were removed only at restart. | Entries are typed and validated at start-up (number / JID / name; bad entries stop the bridge). Numbers match whole numbers only, names match names only. Every number ↔ hidden-id pair WhatsApp reveals is recorded and a block applies to both. A late match erases the person's messages in every chat and the files downloaded for them, immediately. Status updates are attributed to their sender. | `test/blocklist.test.js`, `test/blocklist-entries.test.js` |
| A7 | Medium | **Presence leaked.** Baileys sent a `<presence/>` stanza with no type on every credentials update that did not mention a name — which the server reads as "available" — and announced the owner's new name whenever it changed on the phone. | Credentials updates are completed with the stored identity before Baileys sees them, so it never finds a name change to announce. The one presence stanza ever sent is `unavailable`, on connect. | `test/wire.test.js` |
| A8 | Medium | The egress guard checked hostnames at lookup time only: a caller-supplied `lookup` function, an options object with a getter, `dns.setServers`, a worker thread or `process.binding` got round it. Loopback and Unix sockets were open to the bridge process. | The guard checks the destination at connect time, by name, forces its own resolver onto every connection, and refuses addresses, loopback and Unix sockets (bridge), every direct DNS function, UDP, child processes, worker threads and native bindings. The MCP server runs under the same guard in "this machine only" mode. | `test/egress.test.js` |
| A9 | Medium | Timestamps and counters from the network were stored as given: one value above 2^53 made every query touching that row throw. Names, mime types and file names were not flattened in every tool result, so they could forge lines. No limit on connections, on parallel downloads, on the size of one answer, or on disk use. | Numbers are bounded before storage and future timestamps replaced by arrival time. Every interpolated value goes through `oneLine` (which also removes bidirectional-override and zero-width characters). Connection cap 32, three downloads at a time, free-space floor, 200,000-character transcript cap. | `test/ingest.test.js`, `test/log.test.js`, `test/api.test.js` |
| A10 | Low | The view handed to the rest of the bridge exposed Baileys' live event emitter (anything could be emitted into the library). A link attempt that was never completed counted as "linked". The pid lock was not atomic. Non-HTTP errors were echoed to API and MCP callers. The MCP server's database handle could write. A symbolic link planted inside the media directory was followed (only a program already running as the same user could plant one; nothing a sender controls can). | The view exposes `on`/`off` only. Linked means the account record exists; half-linked leftovers are moved aside. The lock is created with `O_EXCL` and stale locks are verified against `/proc`. Unexpected errors are reported by kind. The MCP server opens the database read-only with `query_only`, and exits if there is none rather than creating one. Downloads resolve links before reading or writing and refuse a path that leaves the media directory. | `test/readonly.test.js`, `test/daemon.test.js`, `test/api.test.js` |

What the second audit tried and found sound: the token comparison and header handling,
routing, the Host / Origin / Sec-Fetch-Site gates, body parsing and limits, the media path
builder (fuzzed), the full-text query builder (no SQL injection: every statement is
prepared, user text reaches SQLite only as a bound value or a quoted FTS token), ingest of
malformed messages, argument validation in the MCP tools, the reconnect and pairing state
machine (one pairing code per run, no automatic re-link), and `lockDown()` covering every
function on the socket object.

## The one message this bridge can send

Up to `bd4982a` the bridge could not produce a `<message>` stanza at all. The owner then
decided to allow exactly one, because without it a message this device cannot decrypt, and
that the sender's automatic retry does not repair, stays missing from the mirror for good.

**What is sent.** When a message arrives that this device could not read, the bridge waits
8 seconds (the sender's device is asked to encrypt again by the retry receipt, and often
has by then). If the message is still missing, it asks the account's own phone for a copy.
On the wire that is:

```
<message to="<own number>@s.whatsapp.net" type="text" category="peer" push_priority="high_force">
  <enc v="2" type="pkmsg|msg"/>        encrypted to the phone (device 0 of the account) and to nothing else
  <device-identity/>                   only when the session with the phone is new
  <meta appdata="default"/>
</message>
```

and, decrypted by the phone, exactly this and nothing more:

```
deviceSentMessage { destinationJid: <own number>,
  message { protocolMessage { type: PEER_DATA_OPERATION_REQUEST_MESSAGE,
    peerDataOperationRequestMessage { peerDataOperationRequestType: PLACEHOLDER_MESSAGE_RESEND,
      placeholderMessageResendRequest: [ { messageKey: { remoteJid, fromMe, id, participant } } ] } } } }
```

It names the unreadable message (chat, message id, sender) and carries no text. It is the
request WhatsApp's own linked devices make in the same situation. It is not visible in any
chat, on the phone or anywhere else. No client, group or contact receives anything.

**What keeps it to that.** All of it is in `src/socket.js`:

- Every message Baileys sends passes through one function (`patchMessageBeforeSending`).
  Here that is a gate which accepts a message only if it is a plain object with exactly the
  fields above and no others, names the one message the bridge is asking about at that
  moment, is addressed to exactly one recipient, and that recipient is the account's own
  number. Each of the two forms Baileys passes (bare, and wrapped for its own devices) is
  accepted once per request. Anything else — text, media, reactions, edits, deletions,
  receipts dressed as messages, a history request, the same request to another number, the
  same request twice — throws `outbound message blocked`, as before.
- Baileys would make this request by itself, on every decryption failure. It is not allowed
  to: the cache it consults answers "already asked" for every id. Only the bridge's own
  `askPhoneToResend` opens a request, for one message at a time.
- At most 20 requests per hour, counted in the database so a restart does not reset it, and
  at most one per message, ever. Nothing is asked for view-once messages (a phone never
  hands those to a linked device), for messages older than 14 days, for blocked chats or
  people, or for anything that arrived in a history batch.
- `WA_MCP_PHONE_RESEND=0` turns it off. The gate is then the old one that refuses
  everything, nothing is ever asked, and the bridge is back to sending no message of any
  kind. `whatsapp_status` and `GET /status` say which mode is running.

**The answer.** The phone replies with the message, encrypted to this device. The bridge
acknowledges it like any other delivery from the account's own devices (a `peer_msg`
receipt addressed to the account itself). The content is accepted only for a message the
bridge asked about in the last 24 hours, and only the content: chat, sender, id and time
stay as WhatsApp's server delivered them, so the answer cannot move a message into another
chat or put it in someone else's mouth. From there it goes through the same path as every
other message, blocklist included.

**Proof.** `test/wire.test.js` drives the pinned library over a loopback socket in three
configurations. As shipped: the only `<message>` stanzas written during the whole run are
the requests the bridge made, each to the account's own number with `category="peer"`,
each decrypted by the test's stand-in phone to exactly the payload above; Baileys left to
itself asks for nothing; a retry receipt from the "phone" re-sends nothing; the hourly
limit holds; a duplicate and a malformed request are refused. With `WA_MCP_PHONE_RESEND=0`:
no `<message>` stanza at all. With stock settings (control): Baileys asks by itself and
stores a forged answer, which shows the test would notice. `test/phone.test.js` feeds the
gate 29 near-misses (text added, another recipient, two recipients, another device of the
owner, a history request, a different message, a class instance in place of a plain object
…) and each is refused, as is a replay of the real one. `test/daemon.test.js`
runs two real bridge processes side by side and checks that the default one asks once and
the strict one never. Each guarantee was also checked by weakening it on purpose and
confirming that a test fails.

**What this costs, plainly.**

- Anyone who can send the account a message can make it unreadable on purpose (garbage
  ciphertext), and so cause a request. The request goes to the owner's phone and nowhere
  else, has the fixed shape above, and is capped at 20 an hour. They learn nothing from it
  and receive nothing.
- WhatsApp's server sees that a linked device sent its own phone a small peer message, as
  it does for every WhatsApp Web session. It cannot read it.
- The bridge now accepts message content from the account's own phone, not only from the
  sender. Someone holding the owner's phone could already send as the owner; what they gain
  here is nothing more than supplying the content of a message the bridge asked about.
- Whether a real phone answers this request could not be tested here (no real account was
  used, by instruction). If it does not, the note stays "still missing".

| # | Sev. | In `bd4982a` (and stock Baileys) | Now | Proof |
|---|---|---|---|---|
| A11 | Low | **An answer nobody asked for was stored.** A "here is the message you asked for" answer from any of the account's own devices was stored as an ordinary message, whether or not anything had been asked, with whatever chat, sender and text it claimed. Reaching this needs control of one of the owner's own devices. | The phone's answer is believed only for a message the bridge asked about, and only for its content. An unasked answer becomes a message without a chat or id and is dropped. | `test/wire.test.js` (forged answer), `test/phone.test.js` |

## Unreadable messages are counted

Before this change a message the bridge could not read left no trace: no row, nothing to
report. Now each one leaves a note in a table of its own (`gaps`): chat, message id, time
of arrival, the reason (`undecryptable`, `unavailable`, `view_once`), when the phone was
asked, and when a readable copy arrived. No text, no sender, no error text, no keys. The
message id is kept because it is the only way to recognise the readable copy when it comes;
it is an opaque string chosen by the sender's app. `whatsapp_status` gives the totals,
`list_unreadable` lists the notes, and `read_chat` shows a `⚠` line at that point in the
transcript while the message is still missing.

Limits: only live deliveries to chats with people and groups are noted (not history
batches, status updates or channels). A few kinds WhatsApp withholds from linked devices
are acknowledged inside the library without being reported, as are placeholders older than
14 days; those cannot be counted. A note has no sender, so blocking a *person* later does
not remove notes about their unreadable messages in groups (blocking the chat does, and a
person already blocked when the message arrives is never noted). Messages waiting to be
asked about are held in memory: after a restart they stay counted as missing and are not
asked about. The table is capped at 10,000 notes, oldest dropped first.

## Outbound connections

The bridge process connects to two hosts, both WhatsApp's:

1. `web.whatsapp.com`:
   - the WhatsApp Web socket, `wss://web.whatsapp.com` (`baileys/lib/Socket/Client/websocket.js`);
   - after WhatsApp rejects the client version with 405, `GET https://web.whatsapp.com/sw.js`
     (`src/version.js`; see "The version lookup after a 405" below): once when it is
     answered, repeated while it cannot get through. The bridge makes this request at
     no other time; `npm run check-version` makes it once when a person runs it;
2. WhatsApp's media host, `https://mmg.whatsapp.net`:
   - attachments, on `POST /download`, fetched by `src/media.js`;
   - history-sync and settings blobs that the account's own phone or WhatsApp's server
     announce after linking, fetched by Baileys itself (`baileys/lib/Utils/messages-media.js`).
     Baileys only acts on such announcements when they come from the account's own devices.

Every other network-capable call site in the pinned Baileys build is listed, with the reason
it is not reachable, in `test/egress.test.js`; that test fails if a different Baileys build
adds, moves or removes one. A second test fails if any installed package outside a reviewed
list contains network-capable code. `test/wire.test.js` runs the real library with the guard
in "this machine only" mode and confirms it attempts no other connection.

Behind that review, `src/egress.js` is installed before any dependency is loaded. In the
bridge it allows connections to `*.whatsapp.net` and `*.whatsapp.com` by name and nothing
else: no literal addresses, no loopback, no Unix sockets, no resolver but its own, no direct
DNS queries, no UDP, no child processes, no worker threads, no native bindings. In the MCP
server it allows this machine only.

This is a backstop behind the review, not a sandbox. It works by replacing the functions
Node offers for these things, so it stops a dependency that reaches for the network in any
ordinary way. It would not stop code written to defeat it from inside the process, and it
cannot tell which address a WhatsApp name resolves to (DNS is trusted, as it is by every
client; TLS still authenticates the server). The systemd unit and the optional hardening
drop-in add limits the process cannot remove. For a hard guarantee, add a firewall rule for
the service's user.

There is no telemetry, no update check and no code loaded at run time from anywhere.

### The version lookup after a 405 (on by default, `WA_MCP_VERSION_LOOKUP=0` turns it off)

Added at the owner's decision (2026-12-14): where the bridge can put a rejected client
version right without a person, it should. Until `0.5.1` a 405 was retried for ever; in
`0.5.1` it stopped the bridge until someone set `WA_MCP_WA_VERSION` by hand.

| Property | How | Proof |
|---|---|---|
| The bridge does it after a 405 and at no other time. | `onClose()` (`src/reconnect.js`) returns `lookup-version` for code 405 only, and only when no lookup has been made since the last connection that held. Nothing runs at start-up or on a schedule. The one other caller is a person: `--check-version` makes the same request once, prints the two versions, and exits; it does so with `WA_MCP_VERSION_LOOKUP=0` too, since that switch is about what the bridge does unasked. | `test/reconnect.test.js` (policy; every other code unaffected), `test/daemon.test.js` (a normal run, 401, 403, a restart with a saved version: no request; `--check-version`: one) |
| One answer per rejected login; never a login loop. | `src/wa.js` holds one mark per lookup and clears it only after a connection has stayed open for a minute. A second 405 before that stops the bridge (78), whether the looked-up version was refused at login or connected first and was refused seconds later. So does an answer that is no use: the file refused (403, 404) or redirected (the redirect is not followed; it is reported as the HTTP status it is), no version in it, too large, or the version just rejected. The login that follows a lookup waits the ordinary backoff. While linking, a lookup does not add to the three attempts. | `test/reconnect.test.js` (second 405, 405 within the minute after opening, other drops in between, stop during a lookup, five rejections over a long run), `test/daemon.test.js` (two logins and one request, then 78), `test/version.test.js` (a redirect with Node's own `fetch` and through the tunnel: HTTP 302, target never requested) |
| A lookup that did not get through is repeated; a login is not. | When the request fails for a reason that says nothing about the version, the same request is made again, for as long as it takes. Network or proxy failure (which includes a proxy that refuses with 403, asks for credentials with 407, or presents a certificate that is not WhatsApp's): after the reconnect backoff, 2 s doubling to 5 minutes with jitter. WhatsApp's server answering 408, 429 or 5xx: every 5 minutes from the first time, never sooner (a `Retry-After` header is not read; five minutes is the slowest the bridge goes). That is the bridge's rule for every network failure: wait, do not exit. No socket is opened meanwhile, so nothing is repeated towards the account. The traffic settles at one small GET every five minutes, about 290 a day, to a host the bridge talks to anyway, and it has no upper limit in time: a route that never comes back means that request for ever, until someone stops the service. `stop()` cancels the wait. While linking (`--login`) nothing is waited out: a person is at the terminal, and the command ends with the reason. | `test/reconnect.test.js` (forty failures in a row: one timer, the documented waits, no socket, then one login; busy server: five-minute waits from the first; linking: stop at once), `test/daemon.test.js` (unreachable, 503 and 429, directly and through a proxy that refuses, hangs up or opens TLS) |
| The request says nothing about this installation. | `GET https://web.whatsapp.com/sw.js`, no body, redirects not followed. The code sets two headers (`sec-fetch-site: none` and a fixed browser `user-agent`, the same two the library's own unused lookup sends); their purpose is to make the request look like a browser opening the page, which is what that server expects. On the direct route Node's `fetch` adds its own defaults (`accept`, `accept-language`, `accept-encoding`, `sec-fetch-mode`, `connection`, `host`); through the tunnel the request has `accept`, `connection` and `host` besides the two. None of these differs between installations. No cookie, credential, phone number or device identifier exists in `src/version.js` to send: it imports `node:fs` only, reads no setting, and is handed its `fetch` by `bridge.js`. | `test/version.test.js` (the request as built; as a server receives it through the tunnel; with Node's own `fetch` against a local server), `test/readonly.test.js` (what the file imports and mentions), `test/daemon.test.js` (the request as the running bridge makes it) |
| It takes the bridge's route. | The `fetch` it is handed is the process's: direct to a WhatsApp name under the guard, or the tunnel when `WA_MCP_PROXY=1`, with the same certificate rules as every other connection. There is no direct attempt in proxy mode. | `test/version.test.js` (through a stand-in proxy: one `CONNECT web.whatsapp.com:443`; an untrusted certificate is refused), `test/daemon.test.js` (the running bridge behind a proxy that opens TLS, refuses, or hangs up: `CONNECT web.whatsapp.com:443` and nothing else, repeated with backoff, no direct attempt and no login; `--check-version` behind a refusing proxy: one `CONNECT`, exit 1) |
| One number is taken from the answer; nothing is executed. | At most 8 MiB is read, within 20 s, as text. A regular expression takes the digits after `client_revision` (6 to 10 of them, at most 2³²−1, and only if a `,` or `}` follows, so a number cut short or continued is not taken). The version becomes `[2, 3000, n]`. The rest of the answer is dropped: not stored, not logged, not evaluated. Failures are reported as one of four fixed sentences plus, for a refusal, the HTTP status. | `test/version.test.js` (parsing, oversize, timeouts, a number split across chunks, errors carrying none of the answer), `test/daemon.test.js` (output scanned for a marker planted in every answer and error) |
| What is stored, and when. | Nothing until WhatsApp has accepted a login with the looked-up version. Then `wa-version.json` in the data directory, mode 0600, written to a newly created temporary file and renamed: the version, the version the settings gave at the time (`base`), and the time. If the looked-up version is refused, the file is removed, an older one included. At start the file is used only if it is a regular file under 1 KiB, holds a version of the shape a lookup produces (`[2, 3000, n]`), and its `base` equals what the settings give now (`WA_MCP_WA_VERSION`, else the library's version). So a setting that is changed, added or removed is obeyed as given, whatever was saved. A file placed there by someone else who can write to the data directory and knows the current setting would be believed; that person can already replace the credentials. | `test/version.test.js` (the rule case by case; junk, oversized, wrong-shaped and linked files; a leftover temporary file), `test/daemon.test.js` (saved only after the login is up; gone after a refusal; restarts with the setting unchanged, changed, removed; junk files ignored and never printed) |
| Nothing about sending changes. | The lookup changes one socket option, `version`. | `test/daemon.test.js` (the second socket's options equal the first's except `version`) |

What the answer can do: whoever can answer for `web.whatsapp.com` with a certificate
Node trusts (in practice WhatsApp) chooses the revision number the bridge announces
next. A wrong number costs one refused login, after which the bridge stops and keeps
nothing of it. It does not change what the bridge reads, stores or is able to send.
They can also keep the bridge waiting, by answering 5xx for ever: one request every five
minutes and no login, which is also what a network outage looks like.

What is not known: the real `sw.js` was never fetched in testing here (by instruction
nothing in this repository's testing contacts WhatsApp). The format assumed is the one
the pinned library's own lookup parses, with one addition: the number must be followed
by `,` or `}`, as a value in that list is. If WhatsApp writes it differently the lookup
reports "did not contain a version" and the bridge stops with 78; nothing worse. Whether WhatsApp serves that file to a request
with these two headers through the target machine's proxy is first known there:
`npm run check-version` answers it without touching the link. Whether WhatsApp treats a
linked device differently after its announced version changes is also not known here.

### Through a proxy (`WA_MCP_PROXY=1`, off by default)

Added at the owner's request, relayed by the operator of the target machine, whose only
route out is an HTTP proxy. It changes the route of the connections above and nothing
else: the same hosts, the same requests, the same traffic.

Off (the default): `src/config.js` is the only place that reads `WA_MCP_PROXY`, and nothing
reads `HTTPS_PROXY`, `ALL_PROXY` or any other proxy variable. The guard refuses a
connection to a proxy like any other non-WhatsApp destination, so a proxy configured for
Node itself (`NODE_USE_ENV_PROXY`) is refused rather than used.

On, the bridge is stricter than without it:

| Property | How | Proof |
|---|---|---|
| The proxy is asked for WhatsApp hosts on port 443 and nothing else. | `createTunnel().open()` (`src/proxy.js`) checks the destination with the same `isWhatsAppHost` the guard uses, before it contacts the proxy. The request is exactly `CONNECT host:443`, a `Host` line, and `Proxy-Authorization` if the address carried credentials. | `test/proxy.test.js` (other hosts, ports, look-alike names, URLs with credentials, non-GET: refused, and the stand-in proxy heard nothing); `test/wire.test.js` (the real library through a stand-in proxy: one `CONNECT web.whatsapp.com:443`); `test/daemon.test.js` (downloads: `CONNECT mmg.whatsapp.net:443`) |
| Nothing else in the process can connect anywhere. | In this mode the guard allows no direct connection at all: not to WhatsApp, not to the proxy, and no name lookup. It hands out one argument-less function that connects to the configured proxy, once, to the bridge's own start-up code, which gives it to the tunnel. | `test/proxy.test.js` (a real process tries every ordinary route, with and without `NODE_USE_ENV_PROXY`), `test/readonly.test.js` (which files may mention the capability) |
| No fallback to a direct connection. | There is no code path for one: with the switch on, the socket's agent and `fetch` are the tunnel's, and the guard would refuse a direct attempt anyway. A proxy that is unreachable, stalls, closes, answers anything but a clean `2xx`, or sends bytes after its answer fails that attempt; the usual backoff applies. | `test/proxy.test.js`, `test/daemon.test.js` |
| The proxy cannot read or alter the traffic. | TLS runs between the bridge and WhatsApp inside the tunnel. The certificate is checked for the WhatsApp host name against the public certificate authorities compiled into Node, and no others: `NODE_EXTRA_CA_CERTS` and the system store are not consulted, so a TLS-inspecting proxy is refused even where its authority is installed. Inside TLS, the WhatsApp session has its own handshake, which the pinned Baileys verifies against WhatsApp's key. | `test/proxy.test.js` (a certificate from an untrusted authority, a certificate for another name, and a child process with `NODE_EXTRA_CA_CERTS` pointing at the test authority: all refused) |
| The proxy address and credentials are never written anywhere. | The parsed address keeps credentials in a non-enumerable field; errors carry a code and, for a refusal, the HTTP status. Start-up prints the name of the variable. `/status` and tool replies say `proxy` or `direct`. | `test/proxy.test.js`, `test/daemon.test.js` (output, replies, status and the log scanned for the password, the port and the address) |
| Nothing about sending changes. | The switch adds an `agent` to the socket options and replaces the process's `fetch`; `lockDown()`, the gate for the phone request and the two API routes are untouched. | `test/readonly.test.js` (socket options identical except `agent`), `test/wire.test.js` (stanza for stanza the same traffic as without a proxy; the same three permitted messages, to the account's own phone) |

A setting that cannot work stops the bridge with status 78 before it touches disk or
network: a value other than `1`/`0`, no address, an address that is not an `http://` proxy
(`https://` and SOCKS proxies are not supported), or one that cannot be parsed. The message
names the variable, never its value. Start-up after that needs no network, so a proxy that
is down later means "disconnected and retrying", not an exit.

What the proxy's operator learns: that this machine connects to `web.whatsapp.com` and
`mmg.whatsapp.net`, when, for how long and how many bytes; and the proxy credentials. A
download's size and timing are visible in the same way they are to any network observer.

The throwaway certificates under `test/fixtures/` exist so the tests can stand in for
WhatsApp's TLS on this machine. The authority's private key was deleted when they were
made; nothing outside the tests trusts them, and the tests check that the bridge does not.

## A refused login is not repeated (v0.7.0)

Exit status 78 and `RestartPreventExitStatus=78` stop a service manager from restarting a
bridge WhatsApp has refused. That holds only for as long as the manager remembers. On a
machine that is rebuilt or restarted on a schedule, whatever starts the bridge next would
send the same login again, hour after hour: the pattern that turns a restriction into a
ban. So the bridge keeps the refusal itself, where it survives.

| Claim | How | Test |
|---|---|---|
| A refusal by WhatsApp (403, 405, 411, 440, 500) is noted before the bridge exits. | `onFatal` writes `refused.json` in the data directory (0600, written whole): the code, the time, the bridge's fixed sentence, and the `WA_MCP_WA_VERSION` in force. Nothing about the account, a chat or a message. If the note cannot be written whole, an empty one is left, which holds like one that cannot be read. | `test/daemon.test.js` (each code; the file's keys, mode and content), `test/refusal.test.js` |
| Only what WhatsApp said counts as a refusal. | The library reports a failure of the WebSocket, TLS or the proxy tunnel in its own wrapper, with status 500 for anything it does not recognise. `transportFailure` (wa.js) tells these from WhatsApp's answers by that wrapper; they reconnect with backoff and note nothing. An HTTP 4xx answer to the connection itself stops the bridge (78), said as what it is, with no note and the credentials untouched. | `test/transport.test.js` (the pinned library, the bridge's tunnel, a stand-in proxy answering 407, 403, hanging up, absent, or opening TLS), `test/reconnect.test.js`, `test/daemon.test.js` |
| A rejected client version is not announced twice, even if the bridge is stopped mid-lookup. | The 405 is noted when it arrives, marked `pending`, with the version that was rejected. A start that finds it makes no login: it asks `web.whatsapp.com` first, and logs in only with a different version. Accepted: the note goes. Refused as well, the same version named, or the lookup switched off: the note stops being pending and holds. | `test/daemon.test.js` (four starts stopped mid-lookup: one login in all; then each ending), `test/reconnect.test.js` |
| While the note is there, no start contacts WhatsApp. | The check comes after the token and the data directory and before the lock, the database and the socket. The start ends with status 78 and says what was refused and what allows a start. | `test/daemon.test.js` (three further starts per code: no socket, no lookup, no outbound attempt; the note keeps its first time) |
| Only a person ends it. | `npm run acknowledge` removes the note and contacts nobody. It runs before the token and proxy checks, so it works from any shell; it names the data directory it acted on, creates none, and does not say "acknowledged" unless the note is gone. A login WhatsApp accepts removes the note. For 405 alone, a changed `WA_MCP_WA_VERSION` releases it, because that is the fix the message asks for. | `test/daemon.test.js`, `test/refusal.test.js` |
| A note that cannot be read still holds. | Unreadable, damaged or not what the bridge wrote: treated as a refusal of unknown kind; none of the file is printed. | `test/daemon.test.js`, `test/refusal.test.js` |
| Nothing else is held. | A dropped connection, a connection that could not be made (proxy, TLS, no route), a stop by signal, a bad setting and a logged-out session (401: the credentials are set aside, so the next start finds no link and stops before the network) leave no note. Linking is never held back, and giving up on it changes nothing on record. | `test/daemon.test.js` |

## The keeper (`deploy/keeper.mjs`), for machines without a usable service manager

It is the unit file as a program: start detached, restart after a crash (60 s; after 5
starts in 10 minutes, down until someone has looked), not after 78, one bridge at a time.
It is outside `src/` on purpose: nothing in `src/` may start a program
(`test/readonly.test.js`), and the bridge does not depend on it: the bridge writes its own
log lines, and a keeper that is killed takes nothing with it.

| Claim | How | Test (`test/keeper.test.js`, against a stand-in that serves the real signed status route) |
|---|---|---|
| It opens no network connection and reads neither the database nor the session keys. | Its only question to the bridge is `src/status.js` on 127.0.0.1, signed like the MCP server's. Of the answer it keeps five fields; the account's identity is dropped. | output, log and records scanned for the token, proxy addresses and the stand-in's account id and name |
| The bridge gets a clean environment, and all of its settings or none. | The `WA_MCP_*` settings of the environment file, the proxy address (only with `WA_MCP_PROXY=1`), and `PATH HOME LANG LC_ALL TZ TMPDIR`. Nothing else of the calling run reaches a process that outlives it. The file is read strictly: a line that is not `NAME=value`, or a value with a control character, stops `ensure` with the line's number or the variable's name and nothing of its content, so the blocklist cannot be dropped in silence. A relative `WA_MCP_DATA` means the same directory to every command. | the stand-in records the names it was given; a file with Windows line endings; three files that must be refused |
| The proxy address is never written anywhere. | It travels in the process environment only, as from a shell. The calling run's own address wins over the environment file's. Addresses are compared by a hash that stays in memory. | same scan; the stand-in's view of the address per start |
| A refused login is not retried, and neither is any other 78 on the same boot. | `ensure` reads the bridge's note and starts nothing until `keeper.mjs acknowledge` (the same step as `npm run acknowledge`, for the data directory the environment file names). Any other 78 is recorded with the boot it happened in and held until `clear`; on a restarted machine there is one new try, which ends before the network if the cause is still there. A record of the hold that cannot be read holds too. | each case, with three further `ensure` calls |
| A bridge that keeps falling over is not kept logging in. | 5 starts in 10 minutes and the keeper records a hold like the one for 78: no start until `clear` or a restart of the machine, however often `ensure` is called. | a crashing stand-in: three starts, then four `ensure` calls that start nothing |
| It cannot start a second bridge. | The data directory's pid file (checked against the process's command line), a lock for concurrent `ensure`, and the bridge's own lock behind both. A lock names its holder by process id and start time, so a number that was handed to another program does not keep a dead lock alive or leave the keeper unable to start. A bridge started another way is left alone. | six `ensure` at once; stale locks naming a dead process, an earlier boot, and a living stranger; a hand-started bridge |
| A running bridge is replaced in one case only. | The keeper started it, its status carries `proxy_error: HTTP 407`, the calling run holds a different address, the last replacement is at least 20 minutes back, and the start limit has room. All of that is checked before the running bridge is touched. Stop first, then start. | every other combination leaves the process untouched; `test/daemon.test.js` shows the real bridge reporting `proxy_error` after a stand-in proxy answered 407 |
| The bridge does not need its keeper to keep running. | Its log lines go into the log file through its own descriptor, not through a pipe the keeper holds, and a writer with nobody reading is not an error in the bridge (`quiet.js`). | keeper killed with SIGKILL: the bridge writes on and `ensure` starts no second one; `test/daemon.test.js`: the reader of the bridge's lines goes away |
| An environment file others can read is refused. | Mode with any group or other bit set: nothing is started. | mode 644, and a missing file |

Not covered by tests here: a real service manager's absence is simulated by not using one.
`ensure --dry-run` exists so that a machine can be looked at before anything is started
there.

What happened on the machine it was written for, an agent runtime without a usable service
manager: the keeper itself behaved as described (clean stops, one start per `ensure`, no
status 78, nothing held), and it still made things worse. That runtime keeps its machine
only while a background step it knows about is running. A detached bridge did not count,
so the machine was recycled after nearly every scheduled run and the bridge logged in more
than three times an hour instead of 1.5. It was taken out of use there the same night; the
bridge is started by the runtime's own background step again. The keeper is for a machine
that stays up by itself, and README, "Run as a service", says how to check.

One change of this version did help there, and it came out of the review, not out of the
design. Under 0.6.0 the bridge on that machine stopped about once an hour on top of the
machine replacements, about 37 restarts a day, and none of the hourly stops was ever noted
with a signal. Under 0.7.0, started the same way, the hourly stops have not come back:
15 restarts in the first 31 hours, all about two hours apart, which is the machine being
replaced. The likely cause, not proven because the old output was not kept: 0.6.0 ended
when whatever read its status lines went away, and 0.7.0 does not (`quiet.js`).

### Reviewed before release

v0.7.0 was reviewed adversarially by a second reader before anyone ran it. What that
found, all fixed above and each with a test that fails without the fix:

| Found | Fixed by |
|---|---|
| A proxy or TLS failure on the WhatsApp socket was taken for WhatsApp's "500 bad session": exit 78, advice to link again, and (new in this version) a refusal note. Present since v0.5.0 for the exit; the note would have made it permanent. | `transportFailure`; such failures reconnect |
| A 405 left no note while its lookup was pending, so every restart repeated the rejected login. | the note is written when the 405 arrives, `pending` |
| The keeper's 407 replacement keyed on text the real bridge never puts in `/status`. | `proxy_error` in `/status`; the keeper reads that |
| The keeper's environment-file parser dropped lines it could not parse (a CRLF file lost its blocklist). | strict parsing, refusal with the line number |
| After 5 starts the keeper gave up only until the next scheduled `ensure`: 5 starts every 10 minutes for ever. | a hold, as after 78 |
| A keeper killed outright ended the bridge at its next log line (broken pipe). | the bridge logs through its own descriptor and ignores a missing reader |
| `npm run acknowledge` needed the bridge's token and proxy settings, and answered "nothing on record" about a wrong, freshly created data directory. | handled first; creates nothing; names the directory; `keeper.mjs acknowledge` |
| Keeper locks were honoured for any live process with the same number. | locks carry the holder's start time |
| A relative `WA_MCP_DATA` meant different directories to `ensure` and to the bridge. | resolved against the checkout everywhere |
| A replacement stopped the running bridge before checking that a new start was allowed, and also stopped bridges the keeper had not started. | all checks first; foreign bridges are left alone |
| A damaged environment file could make Node print a setting's value in an error. | control characters refused; errors of starting a process are never printed |

## Dependencies

Four direct dependencies, pinned: `baileys 7.0.0-rc14`, `@modelcontextprotocol/sdk 1.32.2`,
`pino 10.3.1`, `zod 4.6.7`. 191 packages in the lockfile (161 used at run time), all from
`registry.npmjs.org` with sha512 integrity. `npm audit` reports 0 vulnerabilities at every
severity (run again on 2026-12-14 for this version). `npm ci --ignore-scripts` is sufficient: the only install scripts in the
tree are a Node version check (baileys) and a version notice (protobufjs).

- **baileys** is pinned to `7.0.0-rc14`, the build upstream used and the one reviewed here
  (tarball hash checked, outbound calls inventoried as above). A stable 7.x line began on
  2026-12-01 (7.0.0) and reached 7.2.1 on 2026-12-11, two days before this fork was built.
  It was deliberately **not** adopted: it replaces the crypto and protocol packages with new
  ones (`baileys-core`, `protococktail`, `libsignal` 7) that are days old and have not been
  reviewed. Moving to it is a separate piece of work: review the new packages, then update
  the pin and the inventory in `test/egress.test.js`. Do not `npm update` it in place.
  Known issues in rc14, all found by the second audit rather than published anywhere (there
  is no advisory against any Baileys version in the npm audit database): A1, A2 and A7
  above. A brief read of 7.2.1 shows the bare-presence problem (A7) fixed upstream and the
  retry handling reworked, with the message cache still on by default. This fork does not
  depend on either: A1 and A7 are closed by configuration and checked on the wire against
  the pinned build, and that check must be re-run against any other build before adopting it.
- **whatsapp-rust-bridge** (Baileys' crypto, WebAssembly) and **libsignal** were unpacked and
  checked at the pinned versions: no network imports, hashes match the lockfile.
- **sharp**, **music-metadata**, **express**, **hono** and friends are transitive, used only by
  code paths this bridge never calls (sending media; the MCP SDK's HTTP transports).
- `npm audit signatures` could not be run where this was built (the signature host was not
  reachable). Worth running once on the target machine.

## What is stored, and how it is protected

Session keys (`auth/`), messages (`whatsapp.db`, plaintext, not encrypted at rest), the
content-free notes about unreadable messages described above (same file) and downloaded
media. Directories are 0700 and files 0600, enforced on every start, including on
directories that already existed with wider modes. The token, the session keys and message
content are never written to the log; `test/daemon.test.js` checks the full output of a
bridge run for each of them, and `test/wire.test.js` does the same for the real library.
For a media message the database also keeps the attachment's decryption key and path (that
is what makes a later download possible); nothing else from the original message envelope
is kept. One exception to "never logged": the pairing code is printed on the terminal by
`--login`, which is why linking is done by hand and not under systemd. The used code also
remains in `auth/creds.json`; it is worthless once linking has completed.

Not protected against: anyone who can read the data directory as the owning user or root,
and whatever the agent does with text after reading it. Use full-disk encryption on the
host if the messages warrant it.

## Residual risks, stated plainly

- WhatsApp can restrict or ban numbers that use unofficial clients. Read-only, never-online
  behaviour lowers that risk; it does not remove it.
- The bridge is not silent on the wire, and cannot be: it acknowledges deliveries (the
  sender sees "delivered"), answers undecryptable messages with a retry receipt, and
  maintains its own keys. README, "What WhatsApp sees", lists everything.
- By the owner's decision the bridge sends one kind of message: the request to the
  account's own phone described above. "Read-only" therefore means: nothing is ever sent to
  a client, a group or any contact, and no read receipt, typing or online signal exists.
  `WA_MCP_PHONE_RESEND=0` restores "no message of any kind".
- A message stays missing when neither the sender's retry nor the phone supplies it:
  view-once messages always, anything else when the phone is offline for long, does not
  have the message, or does not answer. Each is counted (`list_unreadable`) and is still
  on the phone.
- A blocked chat is still received, decrypted in memory and acknowledged; only storing and
  exposing it are blocked. A number entry cannot recognise a person who so far has appeared
  only under a hidden id; it applies, and erases, once WhatsApp reveals the pair.
- Name entries in the blocklist can be triggered by whoever controls the name (a group
  renamed to contain a blocked word is erased). They also depend on WhatsApp reporting the
  name. Use numbers or JIDs for chats that must never be stored even briefly.
- Started by the keeper, the bridge holds a proxy address that was issued to the run that
  called `ensure`, for as long as the bridge lives. That is how a shell-started bridge
  works too, and nothing is written to disk; but a machine whose rules say a long-lived
  process must not keep a run's credentials has, strictly, no sanctioned way to host the
  bridge at all. That is the operator's decision to make, not the keeper's.
- No supervisor outlives its machine. Where the machine is replaced on a schedule, the
  bridge is down from then until the next scheduled `ensure`, and every replacement is a
  new login. Messages sent meanwhile arrive when it reconnects.
- The API token is in the service's environment and the MCP client's configuration. Any
  process running as the same user can read both, and the database, directly. The signed
  requests protect against other local users and against programs that take the port, not
  against the same user.
- Stored message text is whatever senders wrote. The transcript format stops it from
  imitating structure; it cannot stop an agent from being persuaded by content.
- Media that has expired from WhatsApp's servers cannot be downloaded.
- WhatsApp retires client versions. A login with a retired one is refused with 405, and
  until `0.5.1` this bridge retried that login for ever, every five minutes at the slowest.
  It now reads the current version from `web.whatsapp.com` and logs in again, once; if
  the answer is no use or that login is refused as well, it stops with status 78 and
  names `WA_MCP_WA_VERSION`, and until a person acts nothing is mirrored. While the
  lookup cannot get through at all it waits and asks again, without limit, and nothing
  is mirrored for that long either; `last_error` in `/status` says so, and nothing else
  does: the process stays up, so a supervisor that only watches for exits will not notice. The lookup has only
  been run against a stand-in (see above). Whatever restarts the service from outside (a
  watchdog, a timer) must not restart it after status 78: that would repeat a refused
  login, or a logged-out or banned session, on a schedule. Each such restart would also
  buy one more lookup and one more login, which is exactly the loop the bridge avoids.
- With `WA_MCP_PROXY=1`, whoever runs the proxy sees which WhatsApp hosts this machine
  talks to, when and how much, and holds the proxy credentials. They can cut the bridge
  off. They cannot read or change what passes. If that proxy inspects TLS, the bridge will
  not connect through it at all; trusting such a proxy's certificate authority would hand
  it the media URLs and the encrypted protocol stream, and is deliberately not a setting.
- Proxy mode was tested against a stand-in proxy and a stand-in TLS server on this machine
  only. Whether a particular real proxy passes a long-lived WebSocket to WhatsApp, or
  answers `CONNECT` in a way this code accepts, is first known on the target machine; the
  bridge reports which of the two it was (`proxy: …`) without printing the address.
- The systemd unit and the hardening drop-in were checked with `systemd-analyze` (syntax,
  and an offline exposure score of 7.8 without and 1.8 with the drop-in) but not run under
  a live systemd. Nothing in this repository's testing has been run against the real
  WhatsApp service: by instruction, it used a fake socket and the real library on a
  loopback socket only. First contact happened on the target machine. Its operator reports
  (2026-12-14, commit `37258d6`) that the bundled client version was refused with 405, and
  that with `WA_MCP_WA_VERSION` set the device linked and connected through the proxy.
  That is their observation, not something tested here. The request to the phone is in
  the same position: its shape is the library's own and is checked byte for byte against
  a stand-in phone, but no real phone has answered one in any test.
