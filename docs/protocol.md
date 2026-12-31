# LAN Link protocol

How two devices running LAN Link find, recognise and talk to each other. This describes version 1.1.0.

To use LAN Link from your own plugin you don't need any of this. See the [plugin guide](plugins.md).

**Contents:** [Overview](#overview) · [Pairing](#pairing) · [Connecting](#connecting) · [Messages](#messages) · [Files](#files) · [Plugins](#plugins) · [Data for other plugins](#data-for-other-plugins) · [Reconnecting](#reconnecting) · [Single transfers](#single-transfers) · [Security](#security) · [Limits](#limits) · [Changing the protocol](#changing-the-protocol)

## Overview

| Layer | Job |
| --- | --- |
| LAN Link messages | JSON text for control, binary for file contents |
| SCTP (WebRTC data channel) | Keeps everything complete and in order |
| DTLS | Encrypts everything, and proves who is on the other end |
| ICE / STUN | Finds an address that works, and notices when the link is gone |
| UDP over Wi-Fi | Carries the packets straight from device to device |

There is no server at any point. WebRTC normally needs one to exchange the connection details; here two QR codes do that. No STUN or TURN servers are configured, so only addresses on the local network are used.

Each connection is between exactly two devices. A device can have several, but doesn't pass anything on between them.

## Pairing

1. Device A shows a code, the **offer**.
2. Device B scans it and shows a code of its own, the **answer**.
3. A scans the answer.

A QR code contains a link, `obsidian://lan-link?c=CODE`. The bare `CODE` is accepted too.

`CODE` is a JSON array, as UTF-8, in base64url without padding:

<!-- checked by tests/docs.test.ts -->
```json
[1, 0, "afgeqj", "Alice", "50u9", "LlCct2aOeXWw2ZhOboSpcr4q", "rjFguzbLJyKgOVzTzzT0C1ogTVbBj8qqp0EawANHmsM=", "192.168.1.5|44481"]
```

<!-- checked by tests/docs.test.ts -->
```text
WzEsMCwiYWZnZXFqIiwiQWxpY2UiLCI1MHU5IiwiTGxDY3QyYU9lWFd3MlpoT2JvU3BjcjRxIiwicmpGZ3V6YkxKeUtnT1Z6VHp6VDBDMW9nVFZiQmo4cXFwMEVhd0FOSG1zTT0iLCIxOTIuMTY4LjEuNXw0NDQ4MSJd
```

| Position | Meaning |
| --- | --- |
| 0 | Format version, `1`. `2` is for [single transfers](#single-transfers), and any other is refused |
| 1 | `0` for an offer, `1` for an answer |
| 2 | Id of this attempt. The answer repeats the offer's id. Since 1.1.0, an offer for a single plugin has a dot and the plugin's id at the end, such as `x7k2mq.raf` |
| 3 | Name of the device, up to 30 characters |
| 4, 5 | ICE user name (`ufrag`) and password |
| 6 | SHA-256 fingerprint of the device's certificate, as base64 of its 32 bytes |
| 7 to 11 | One to five addresses, each `address\|port` |

Only addresses of a local network are accepted: private or link-local IPv4, IPv6 starting with `fc` or `fd`, and the `.local` names that browsers use to hide a private address.

## Connecting

Each side turns the other's code back into the session description (SDP) that WebRTC expects. Everything that isn't in the code is always the same. The offer above becomes:

<!-- checked by tests/docs.test.ts -->
```sdp
v=0
o=- 1 2 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0
m=application 9 UDP/DTLS/SCTP webrtc-datachannel
c=IN IP4 0.0.0.0
a=candidate:1 1 udp 2122260223 192.168.1.5 44481 typ host
a=ice-ufrag:50u9
a=ice-pwd:LlCct2aOeXWw2ZhOboSpcr4q
a=fingerprint:sha-256 AE:31:60:BB:36:CB:27:22:A0:39:5C:D3:CF:34:F4:0B:5A:20:4D:56:C1:8F:CA:AA:A7:41:1A:C0:03:47:9A:C3
a=setup:actpass
a=mid:0
a=sctp-port:5000
a=max-message-size:65536
```

An answer has `a=setup:active` instead, so the answering side starts the encryption.

The offering side creates one data channel called `lan-link`, reliable and ordered. Everything goes through it.

This is how a connection between two copies on one computer looked in a recording:

```text
 0.0 ms  B → A  STUN binding request, user name "50u9:94eH"
 0.6 ms  A → B  STUN binding success
 1.2 ms  B → A  DTLS ClientHello
33.5 ms  A → B  DTLS ServerHello, and encrypted from here on
36.7 ms  both   {"t":"hello", …}
```

## Messages

A **text** message is one JSON object, and `t` says what it is. A **binary** message is a piece of the file being sent. Each side handles messages strictly one after another, in the order they arrive.

| `t` | Fields | Meaning | Since |
| --- | --- | --- | --- |
| `hello` | `name` | The first message, sent by both sides as soon as the channel opens | 0.2.0 |
| `msg` | `text` | A chat message | 0.2.0 |
| `file` | `id`, `path`, `size`, `hash`, `plugin`? | Offers a [file](#files), or a [plugin](#plugins) | 0.2.0 |
| `want` | `id` | Go ahead and send it | 0.2.0 |
| `same` | `id` | Not needed, an identical file is already there | 0.2.0 |
| `saved` | `id`, `path` | It arrived, and this is where it was saved | 0.2.0 |
| `error` | `id`, `reason` | It was refused or couldn't be saved. `reason` is shown to the user | 0.2.0 |
| `app` | `ch`, `data` | [Data for another plugin](#data-for-other-plugins) | 0.2.0 |
| `standby` | `code`, `credentials` | How to [reconnect](#reconnecting) | 0.3.0 |
| `bye` | | Disconnected on purpose, don't reconnect | 0.3.0 |
| `plugin-result` | `text` | What became of a plugin, for the user to read | 0.6.0 |

After `bye`, the sender waits 300 ms before it closes the connection, so that the message still gets out.

## Files

```text
A → B  {"t":"file","id":1,"path":"Shopping.md","size":40000,"hash":"c5wp8ro9ya"}
B → A  {"t":"want","id":1}
A → B  16384 bytes, 16384 bytes, 7232 bytes
B → A  {"t":"saved","id":1,"path":"Shopping.md"}
```

- `id` is a number the sender counts up from 1. Replies repeat it. Both sides count for themselves.
- Each side sends **one file at a time**. The next `file` follows only after `saved`, `same` or `error`. Because of that, the pieces need no label.
- Pieces are 16 KiB, and the last one is whatever is left. An empty file has none.
- The file is complete once `size` bytes have arrived.
- The sender pauses while more than 1 MiB is waiting to go out.
- Other text messages may come between the pieces.

**Paths** are relative to the vault, with `/` between folders. The receiver answers `error` with `Path not allowed` if any part starts with a dot, such as `.obsidian` or `..`, and with `Unsupported file name` if it contains control characters or any of `\ : * ? " < > |`.

**Nothing is overwritten.** If a different file has that name, the new one is saved as `Note (from Alice).md`, then `Note (from Alice 2).md`, and `saved` says which.

**The hash** is [cyrb53](https://github.com/bryc/code/blob/master/jshash/experimental/cyrb53.js) with seed 0 over the bytes of the file, written in base 36. It only serves to skip files that are already there, and gives no protection against tampering. DTLS does that.

<!-- checked by tests/docs.test.ts -->
| Contents | Hash |
| --- | --- |
| nothing | `wvjl67o803` |
| `hello` | `19jqrdkps12` |
| 40,000 times `A` | `c5wp8ro9ya` |

## Plugins

A plugin travels as a file with `"plugin": true` and the path `.plugin/<id>`. Its content is JSON:

```json
{
  "files": { "manifest.json": "…", "main.js": "…", "styles.css": "…" },
  "repo": "owner/name"
}
```

- `styles.css` is optional. `repo` is the repository that the sender's BRAT has for it, or `null`.
- Settings (`data.json`) are never included.
- `saved` only means that it **arrived**. The receiver then asks its user, about one plugin at a time, and nothing is installed without a yes.
- The outcome follows later as `plugin-result`. It may never come, for example if the connection drops first.
- Versions before 0.6.0 don't know the `plugin` field, but refuse the path because it starts with a dot. The sender takes `Path not allowed` to mean that the other device is too old.

## Data for other plugins

```json
{ "t": "app", "ch": "tap-counter", "data": { "v": 1, "type": "tap" } }
```

`ch` is the channel, by convention the id of the plugin. `data` is any JSON value. The whole message may have up to 60 KiB. If nothing listens on that channel, it is dropped without a reply. What goes into `data` is up to the plugin; the [plugin guide](plugins.md#message-format) recommends a format.

Plugins that use [`api.sync`](sync.md) share data through the channel `sync <id>`. What goes through it is described under [How it works](sync.md#how-it-works). Versions before 1.0.0 drop it like any channel that nobody listens on.

## Reconnecting

Phones use new random ports each time, so there is no address to go back to. Instead, each device keeps a spare connection open for the other one:

1. Once connected, each side opens a **standby** connection and creates a random user name and password for whoever will dial it.
2. It sends both: `{"t":"standby","code":"…","credentials":{"ufrag":"…","pwd":"…"}}`. The `code` is an offer like in [Pairing](#pairing).
3. If the link drops, or one app restarts, a device dials the other's standby. It answers the offer with the agreed `credentials` instead of its own, because it can't tell the other side anything at that point.
4. Once connected again, both make a new standby.

| Detail | Value |
| --- | --- |
| `ufrag` | 4 to 64 letters, digits or `_` |
| `pwd` | 22 to 64 letters, digits or `_` |
| A standby can be used for | 24 hours |
| One attempt takes up to | 8 seconds |
| Tries for | 2 minutes, then again when Obsidian comes back to the front or the network returns |

If both apps stayed open, both would dial. The device with the lower fingerprint, compared as upper-case hex text, starts at once, and the other waits 2.5 seconds. If two connections open anyway, both keep the one whose standby belongs to the lower fingerprint.

Two vaults on the same device share a certificate, so neither fingerprint is lower. They can be paired, but reconnecting fails if both dial.

If Obsidian was closed on both ends, both standbys are gone and the devices must be paired again.

Step 3 relies on changing the ICE user name and password in a local description. Chrome plans to forbid that. Reconnecting would then stop working, and pairing would not.

## Single transfers

*Since 0.9.0. Experimental, and off by default since 0.9.1. A device that has it off refuses these codes.*

A connection for one transfer. Both devices make a new certificate for it and keep nothing: there is no `standby`, and `app` messages are ignored. Once everything is sent, the sender says `bye`.

The code has the same layout as in [Pairing](#pairing), with `2` in position 0. Position 1 says what the device showing it does:

| Position 1 | The device showing the code | Scans |
| --- | --- | --- |
| `0` | sends | one |
| `1` | receives | one |
| `2` | sends | two. The reply is an ordinary answer |

**How one scan can be enough.** WebRTC needs the fingerprint of the other device's certificate before it lets it in, and doesn't tell who is calling. So the device showing the code, A, also opens a UDP socket of its own and lists it as the first addresses in the code. Only computers can do that.

1. The scanning device, B, answers the offer locally. It uses the 43 base64 characters of its own fingerprint (without `=`) as its ICE user name, and A's password from the code as its own.
2. B's first STUN requests go to every address in the code, so one reaches A's socket. Its user name is `<A's ufrag>:<B's fingerprint>`, and it is signed (HMAC-SHA1) with the password from the code.
3. A checks the signature, reads the fingerprint and closes the socket. It never replies from there.
4. A now has everything a reply code would have contained, and connects as usual. DTLS checks the fingerprints on both sides.

If the code was opened as a link instead of scanned in LAN Link, B asks its user first. Like reconnecting, step 1 relies on changing the ICE user name. If a browser refuses that, B says that two scans are needed.

## Security

- **Recognising the other device:** the codes contain the fingerprint of each side's certificate, and DTLS refuses any other. A device keeps its certificate for up to a year, so the fingerprint is also its lasting id.
- **Privacy:** everything after the handshake is encrypted. Others on the network see addresses, ports, sizes and times.
- **Codes are secrets while pairing.** Someone who can photograph both screens doesn't get the private keys, but could try to answer the offer first. Only scan a reply from the device in front of you.
- **With a single scan, the code is all it takes.** Whoever scans it first gets the transfer, or can send one. Others on the network can't: they don't know the password, so they can neither read the code's secrets nor sign a request. With two scans, both people see who they connect to.
- **Other plugins only see the devices they may use** (since 1.1.0). Each device keeps its own list of plugins for every fingerprint, and drops `app` messages for any other. Nothing about this is sent, except for the plugin in the code's id. A code can only name one plugin, and the scanning device shows which.
- **A paired device is not trusted with everything.** It can add files to the vault, but not overwrite any or reach hidden folders, and can only install a plugin if the user agrees.

## Limits

| What | Limit |
| --- | --- |
| One text message | 65,536 bytes |
| One `app` message | 60 KiB, including the part around the data |
| One file | 200 MiB |
| Device name | 30 characters |
| `plugin-result` text | 300 characters, the rest is cut off |

## Changing the protocol

There is no version number in the messages. Devices with different versions of LAN Link connect to each other, so a change must not break older ones:

- **New fields** are safe. Unknown ones are ignored.
- **New messages** are safe if they have no `id`. Unknown ones are ignored, but an `id` could be mistaken for the reply to a running transfer.
- **Don't wait for a reply** to something an older version doesn't know. It won't come.
- **Changing the QR code** means a new number in position 0, and that devices with different versions can't be paired.
