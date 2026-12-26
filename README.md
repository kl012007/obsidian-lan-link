# LAN Link for Obsidian

Connects two devices running Obsidian directly over Wi-Fi, phone to phone. No computer, account or server is involved, and no internet is needed. Send messages, notes, folders or a whole vault.

## Install (on both devices)

**With BRAT (easiest, and works on iPhone):** install the BRAT community plugin, choose **Add beta plugin**, enter `kl012007/obsidian-demo-lan-link`, then turn on **LAN Link** under Settings → Community plugins.

**By hand:** download the files from the [latest release](https://github.com/kl012007/obsidian-demo-lan-link/releases/latest). Copy `main.js`, `manifest.json` and `styles.css` into `<your vault>/.obsidian/plugins/lan-link/`, restart Obsidian, then turn on **LAN Link** under Settings → Community plugins.

- **Android:** use a file manager that can show hidden files. The vault must be in device storage, not app storage.
- **iPhone/iPad:** the Files app hides `.obsidian`, so use BRAT.

## Connect

1. Put both devices on the same Wi-Fi and open Obsidian on both.
2. Device 1: open LAN Link and tap **Show code**.
3. Device 2: tap **Scan code** and scan it. It shows a reply code.
4. Device 1: tap **Scan reply** and scan that.

If Obsidian can't use the camera, scan with the phone's own camera app and open the link, or use **Copy code** and paste it on the other device.

## Try it with one phone

Tap **Try demo** in LAN Link. It connects to a pretend device that echoes messages back. Nothing leaves your phone.

> Tested so far with two desktop Obsidian instances in mobile mode on a simulated network, not yet on physical phones.

## Good to know

- Nothing is overwritten or deleted. If a different file already has that name, the new one is saved as `Note (from Name).md`. Identical files are skipped.
- This sends files on request. It is not continuous sync.
- Pairing is needed each time you connect, because phones can't listen for connections in the background. Switching apps or locking the screen can drop the link.
- Hidden folders such as `.obsidian` are never accepted from the other device.
- Files are limited to 200 MB each.

## If it won't connect

- Turn off mobile data and VPNs on both devices.
- Guest, school and hotel Wi-Fi often blocks devices from reaching each other. Use a home network or a hotspot.
- On iPhone, check Settings → Privacy & Security → Local Network, if Obsidian is listed there.

## How it works

The devices talk over an encrypted WebRTC data channel. WebRTC normally needs a server to introduce the two sides; here the two QR codes carry that information instead. No STUN or TURN servers are configured.

## Use it from your own plugin

Copy [`examples/lan-link-example`](examples/lan-link-example), change the `id` and `name` in its manifest, and edit `main.js`. It is a small tap counter shared between two devices, in plain JavaScript with no build step. Use **Try demo** to develop it with a single device.

```js
const api = this.app.plugins.plugins["lan-link"]?.api;
const channel = api.channel(this.manifest.id);

this.register(channel.onStatus((connected, peerName) => { /* ... */ }));
this.register(channel.onMessage((data) => { /* ... */ }));
channel.send({ type: "hello" });
```

| Member | What it does |
| --- | --- |
| `api.version` | Currently `1` |
| `api.connected`, `api.peerName`, `api.isDemo` | Current state |
| `api.open()` | Opens the LAN Link panel so the user can connect |
| `api.sendFile(tfile)` | Sends a vault file |
| `api.channel(id)` | A lane to the same plugin on the other device |
| `channel.send(data)` | Sends a JSON value up to 60 KB; throws if not connected |
| `channel.onMessage(cb)`, `channel.onStatus(cb)` | Subscribe; each returns an unsubscribe function |

- Plugins load in any order. Attach in `onLayoutReady`, and again on the workspace event `lan-link:ready`, as the example does.
- Messages are dropped if the other device doesn't have your plugin running. There is no delivery receipt.
- Treat received data as untrusted: check it before using it.
- The full types are in [`src/api.ts`](src/api.ts).

## Release

Publish a GitHub release (or push a tag) named after the version in `manifest.json`, such as `0.2.0`. GitHub Actions then builds the plugin and attaches the files BRAT installs.

## Build

`npm install && npm run build`

## License

[MIT](LICENSE)
