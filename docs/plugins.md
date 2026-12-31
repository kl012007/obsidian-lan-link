# Using LAN Link from your plugin

LAN Link makes the connection, and your plugin sends its data over it. You don't deal with codes, addresses or encryption.

**Contents:** [Quick start](#quick-start) · [Which devices you get](#which-devices-you-get) · [Reference](#reference) · [Message format](#message-format) · [Making sure it arrived](#making-sure-it-arrived) · [Good to know](#good-to-know) · [Testing](#testing)

## Quick start

The fastest way is to copy [`examples/lan-link-example`](../examples/lan-link-example): change the `id` and `name` in its manifest and edit `main.js`. It is a small tap counter in plain JavaScript, with no build step.

These are the parts that matter:

```js
const { Plugin } = require("obsidian");

module.exports = class MyPlugin extends Plugin {
  channel = null;
  cleanup = [];

  onload() {
    // Plugins load in any order, and LAN Link can be turned on later.
    this.app.workspace.onLayoutReady(() => this.attach());
    this.registerEvent(this.app.workspace.on("lan-link:ready", () => this.attach()));
  }

  onunload() {
    this.detach();
  }

  attach() {
    this.detach();
    const api = this.app.plugins.plugins["lan-link"]?.api;
    if (api?.version !== 1) return; // not installed, or turned off
    this.channel = api.channel(this.manifest.id);
    this.cleanup = [
      this.channel.onPeers((peers) => { /* who is connected: [{ id, name }] */ }),
      this.channel.onMessage((data, from) => { /* check data, then use it */ }),
    ];
  }

  detach() {
    this.cleanup.forEach((stop) => stop());
    this.cleanup = [];
    this.channel = null;
  }
};
```

## Which devices you get

Since 1.1.0, your plugin only gets the devices that the user connected for it, or allowed it in the LAN Link panel. All others don't exist for it: they aren't in `peers`, and nothing comes in or goes out.

So have a **Connect** button that calls `api.connect(this.manifest.id)`. The user can show or scan a code there, or allow a device that is connected already. The device is then for your plugin only, on both sides. Before 1.1.0 there is only `api.open()`, and every plugin gets every device:

```js
if (api.connect) api.connect(this.manifest.id);
else api.open();
```

The id for `channel` and `sync` says which plugin you are. It has to be the id of your plugin, or start with it, such as `my-plugin-photos`.

## Reference

The API is at `app.plugins.plugins["lan-link"].api`. The types are in [`src/api.ts`](../src/api.ts), and you can copy the ones you need.

**The chosen device** is the one marked in the LAN Link panel. If your plugin may not use that one, it is the first that it may use.

| `api.` | What it does |
| --- | --- |
| `version` | Currently `1`. It changes only if something here stops working the way it did |
| `connect(id)` | Lets the user connect a device for your plugin, see [above](#which-devices-you-get) (since 1.1.0) |
| `open()` | Opens the LAN Link panel |
| `channel(id)` | Your channel. Use the id of your plugin |
| `sync(id, options)` | Keeps your data the same on several devices, see [Syncing your plugin's data](sync.md) (since 1.0.0) |
| `peers`, `connected`, `peerName`, `isDemo`, `sendFile(file)` | Older ones that don't know which plugin asks. Since 1.1.0 they only cover devices with **Every plugin** turned on. Use those of the channel |

| `channel.` | What it does |
| --- | --- |
| `send(data, to?)` | Sends any JSON value to the device with the id `to`, or else to the chosen one. **Throws** if that device isn't connected, or if the message is over 60 KB |
| `sendFile(file, to?)` | Sends a `TFile` from the vault. Resolves to `{ status: "saved", path }` or `{ status: "same" }`, and rejects if it was refused (since 1.1.0) |
| `peers` | The connected devices that you may use, as `{ id, name }` (since 1.1.0) |
| `onMessage(cb)` | Calls `cb(data, from)` for each message. `from` is the sender's `{ id, name }` |
| `onPeers(cb)` | Calls `cb(peers)` right away, and whenever a device comes, goes or changes its name (since 0.4.0) |
| `onStatus(cb)` | Calls `cb(connected, peerName)` right away and on changes, for the chosen device |

The three `on…` functions return a function that unsubscribes.

## Message format

LAN Link passes on any JSON. This is the recommended format, so that messages can be told apart and your plugin can change later:

```json
{ "v": 1, "type": "tap" }
```

| Field | Use |
| --- | --- |
| `v` | Version of **your** format, a whole number. Required |
| `type` | What the message is, a short word. Required |
| `id` | A random text, if you expect a reply. The reply repeats it |
| `part`, `parts` | For data over 60 KB: which piece this is, counted from 1, and how many there are |

Put your own data in further fields.

1. **Ignore what you don't know.** Skip messages with an unknown `v` or `type` without an error, as the other device may have a newer version of your plugin.
2. **Raise `v` only if older versions would get it wrong.** For an extra field it isn't necessary.
3. **Say hello.** `onPeers` tells you that a device is there, but not whether your plugin runs on it. Send `{ "v": 1, "type": "hello" }` to new devices, and answer one with `{ "v": 1, "type": "welcome" }`. Don't answer a `welcome`, or it never ends.
4. **Make repeats harmless.** "The total is 5" can arrive twice, "add 1" can't.

## Making sure it arrived

Messages arrive complete and in order as long as the connection holds. They are lost without notice if it drops at the wrong moment, or if your plugin isn't running there. If that matters, ask for a confirmation:

<!-- checked by tests/docs.test.ts -->
```js
class Reliable {
  waiting = new Map();
  seen = new Set();

  constructor(channel, onData) {
    this.channel = channel;
    this.stop = channel.onMessage((m, from) => {
      if (m?.v !== 1 || typeof m.id !== "string") return;
      if (m.type === "ack") this.waiting.get(m.id)?.();
      if (m.type !== "data") return;
      try {
        channel.send({ v: 1, type: "ack", id: m.id }, from.id);
      } catch {
        // The connection has just dropped, so it will be sent again.
      }
      const key = `${from.id} ${m.id}`;
      if (this.seen.has(key)) return; // a repeat, because our confirmation got lost
      this.seen.add(key);
      onData(m.data, from);
    });
  }

  /** Resolves to whether the other device confirmed it. */
  async send(data, to, tries = 3, wait = 3000) {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2);
    let done = false;
    for (let i = 0; i < tries && !done; i++) {
      await new Promise((next) => {
        const timer = setTimeout(next, wait);
        this.waiting.set(id, () => {
          done = true;
          clearTimeout(timer);
          next();
        });
        try {
          this.channel.send({ v: 1, type: "data", id, data }, to);
        } catch {
          // Not connected at the moment. The next try may work.
        }
      });
    }
    this.waiting.delete(id);
    return done;
  }
}
```

A confirmation means that your plugin received the data, not that it has been saved.

To keep larger data the same on several devices, don't build it from messages. [`api.sync`](sync.md) compares both sides, sends only what differs, and merges.

## Good to know

- **Check everything you receive.** It comes from another device, which may have an older version of your plugin or a changed one. Never use it as HTML, code or a path without checking.
- **Channels are not protected from other plugins.** Any plugin on the same device can open a channel with your id, and then gets your devices too. Plugins in Obsidian can't be kept apart, so this stops mix-ups, not attacks.
- **`peer.id` stays the same** when a device reconnects, so you can remember it. It belongs to the device, so two vaults on one phone share it. It changes after about a year, or if the app's data is deleted.
- **`peer.name` is not unique.** The user can change it at any time, so show it, but don't rely on it.
- **Nothing is passed on.** If B and C are both connected to A, they can't reach each other. A has to forward what both need.
- **Big files slow messages down**, as everything shares one connection. Your messages wait their turn.
- **A device can be there without an answer.** Your plugin may be allowed on one side only. The other side then sees the device, but nothing arrives.
- **Single transfers are not included.** Devices connected with **Send once** or **Receive once** don't show up in `peers`.
- **Phones pause Obsidian in the background.** Expect devices to come and go often.

## Testing

- **With one device:** tap **Try demo** in LAN Link. The demo sends back everything you send, with `from.id` set to `demo`. Ignore it if your plugin remembers devices.
- **With two vaults on one computer:** open both, and use **Copy code** instead of scanning. They have the same `id`, and can't reconnect by themselves after the link drops, so connect them again. To test reconnecting, use two devices.

How it works underneath is described in the [protocol](protocol.md).
