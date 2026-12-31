# Syncing your plugin's data

Since 1.0.0, LAN Link can keep the data of your plugin the same on several devices. You say what there is and how to write it. LAN Link finds out what differs, sends only that, merges, follows deletions, and carries on after a lost connection.

If you only want to send messages, use a [channel](plugins.md) instead.

**Contents:** [Quick start](#quick-start) · [Your data](#your-data) · [Deleting and renaming](#deleting-and-renaming) · [Who syncs](#who-syncs) · [Options](#options) · [Moving an older sync over](#moving-an-older-sync-over) · [How it works](#how-it-works) · [Good to know](#good-to-know)

## Quick start

Your data is a set of items. Each has a **key** that is the same on every device, and a **checksum** that changes with its content. This keeps a list of short texts in step:

<!-- checked by tests/docs.test.ts -->
```js
class Items {
  all = new Map(); // key → { text, at }

  sum = (key, item) => `${item.text.length}-${encodeURIComponent(item.text)}`; // better a real hash
  read = async () => new Map([...this.all].map(([key, item]) => [key, { sum: this.sum(key, item), at: item.at }]));
  get = (key) => this.all.get(key);
  // Everything from the other device comes through here first.
  check = (key, x) => (typeof x?.text === "string" && typeof x.at === "number" ? { text: x.text, at: x.at } : null);

  async write(changes) {
    for (const { key, was, unit } of changes) {
      const now = this.all.get(key);
      if ((now ? this.sum(key, now) : "") !== was) continue; // changed in the meantime, so leave it for the next round
      if (unit) this.all.set(key, unit);
      else this.all.delete(key);
    }
  }
}
```

Hand it to the client, which looks for LAN Link and copes with it being turned on, off or updated at any time:

```ts
import { LanLinkClient } from "obsidian-lan-link/src/client";

const client = new LanLinkClient(this, this.manifest.id, { store: new Items(), partners: "all" });
this.app.workspace.onLayoutReady(() => client.start());

client.touch();        // something changed
client.deleted("key"); // someone deleted this
client.open();         // for your Connect button: connects a device for your plugin
```

The client is TypeScript source that gets bundled with your plugin. Install it with `npm install -D github:kl012007/obsidian-lan-link#1.1.0`. Without a build step, use `api.sync(id, options)` directly, after checking that it is there: before 1.0.0 it isn't.

## Your data

All types are in [`src/sync/types.ts`](../src/sync/types.ts). `store` needs:

| | |
| --- | --- |
| `read()` | Every item as `key → { sum, at }`. `at` is when it was last changed, in milliseconds. Use `null` for an item that is here but can't be read right now, and nobody touches it |
| `get(key)` | The item itself |
| `check(key, value)` | Turns what the other device sent into an item, or `null` if anything is wrong with it |
| `sum(key, item)` | The checksum, without spaces. The same content has to give the same one on every device |
| `write(changes, from)` | Makes the changes |

In `write`, each change has:

- `key` and `unit`: the item, or `null` to delete it.
- `was`: the checksum of what LAN Link believes is there, or empty if nothing is. **Compare it before you write**, or you overwrite what someone typed a moment ago.
- `from`: the key it has here until now, if that is a different one.
- `replaced`: both devices changed it and it couldn't be merged. What is here gets lost, so keep a copy.

Whatever you don't write, or can't, is tried again in the next round.

### Merging

Without anything else, the newer item wins if both devices changed the same one. To keep both changes, add:

| | |
| --- | --- |
| `base(key, item)` | What you need to know later about how the item was, for example a checksum of each field |
| `merge(key, base, mine, theirs, theirsNewer)` | Puts both together. `base` is `undefined` if it isn't known. Return `null` if it can't be done |

Only one of the two devices merges, and the other takes the result, so it doesn't matter which side `mine` is.

### Items that belong together

- `parent(key)`: the item that this one is a part of. It is deleted together with it.
- `keyOf(item)`: only needed if the key comes from the content and so can change, for example a path.

## Deleting and renaming

An item that is missing without a word is taken for lost, and comes back from the other device. So report what someone does:

| | |
| --- | --- |
| `deleted(keys)` | It was deleted, and should be everywhere |
| `moved(from, to)` | The same item has a new key. Changes to the old one still find it |
| `left(key)` | It isn't needed here any more, but stays on the other devices |

The client remembers these if LAN Link isn't there at the time. If someone deletes an item while another device changes it, the change wins.

## Who syncs

- `partners: "all"`: with every connected device that has your plugin and that it [may use](plugins.md#which-devices-you-get).
- `partners: "ask"`: only after `setSync(peer, true)` on both devices. `asked` tells you that the other one did.

`sync.devices` has everything a screen needs: the name, the `state`, when both were last the same, and a four-digit `code` that is the same on both devices. `changed` is called when any of it changes. `sync.away` lists partners that aren't connected.

With `setManual(peer, true)`, changes from that device wait. Look at them with `held(peer)`, then `accept` or `skip` them.

## Options

| | |
| --- | --- |
| `settings` | `on`, `auto` (or only after `syncNow()`) and `deletions` (whether to follow them). All are `true` at first. Change them later with `configure()` |
| `format` | Raise it when older versions of your plugin would lose something from the new data. Devices with different ones don't sync |
| `additive` | For data that is only ever added to and always merges the same way. Nothing is remembered then |
| `asked`, `synced`, `waiting`, `met` | Called when something happens with a device |
| `heard`, `takes` | For your own messages. `tell(peer, kind, data)` sends JSON of nearly any size and resolves to whether it arrived. `takes` can refuse a message before it is sent |

Use `quietly(run)` for work during which nothing may be written, such as moving many files.

## Moving an older sync over

If your plugin already synced in its own way, `before()` can return what it remembers: its device id, its partners, and the checksums from when both last had the same. Nobody has to approve a device again, and deletions from before the update are still followed. It is only asked the first time.

As long as you use the same id for your old channel and for `sync`, a device with the old version shows up as `old`, and nothing is synced with it.

## How it works

Two devices compare in rounds. The one whose device id sorts first leads: it decides, and is the only one that remembers what both last had.

```text
follower → digest    checksums over 256 groups of items
leader   → same      nothing differs, done
         → list      which groups do
follower → index     key, checksum and time of each item in them
leader   → want      what it needs to see
follower → give      those items
leader   merges and writes, then
         → apply     what the follower has to change
follower writes, then → digest again, to check
```

If anything gets lost, the round fails, and is tried again after 10 seconds, then less often. A round that stops halfway does no harm, as the next one starts from what is really there. After several rounds without progress, the rest is counted as `left`.

All of this goes through the channel `sync <id>`, as messages in the [recommended format](plugins.md#message-format): `hello`, `welcome`, `no` and `ask` are small, and everything else travels in `part`s that are confirmed with `got`. Anything longer than 500 characters is compressed.

LAN Link keeps what it remembers in its own database, separately for each vault, and not in the vault.

## Good to know

- **Check everything in `check`.** It comes from another device. Never use a key as a path without looking at it.
- **Checksums decide everything.** If two devices give a different one for the same content, for example because of line endings, they never agree. Such items end up in `left`.
- **Two devices at a time.** Nothing is passed on directly, but a device in the middle has what both others need, so a change still gets everywhere.
- **Clocks matter only for ties.** `at` decides who wins when both changed the same thing, so a wrong clock can favour one device, and nothing worse.
