# LAN Link for Obsidian

Connects devices running Obsidian directly over Wi-Fi, phone to phone. No computer, account or server is involved, and no internet is needed. Send messages, notes, folders, a whole vault or plugins.

## Install (on both devices)

**With BRAT (easiest, and works on iPhone):** install the BRAT community plugin, choose **Add beta plugin**, enter `kl012007/obsidian-lan-link`, then turn on **LAN Link** under Settings → Community plugins.

**By hand:** download the files from the [latest release](https://github.com/kl012007/obsidian-lan-link/releases/latest). Copy `main.js`, `manifest.json` and `styles.css` into `<your vault>/.obsidian/plugins/lan-link/`, restart Obsidian, then turn on **LAN Link** under Settings → Community plugins.

- **Android:** use a file manager that can show hidden files. The vault must be in device storage, not app storage.
- **iPhone/iPad:** the Files app hides `.obsidian`, so use BRAT.

## Connect

1. Put both devices on the same Wi-Fi and open Obsidian on both.
2. Device 1: open LAN Link and tap **Show code**.
3. Device 2: tap **Scan code** and scan it. It shows a reply code.
4. Device 1: tap **Scan reply** and scan that.

To scan with the front camera, tap **Use front camera** on the scanning screen (**Switch camera** on most computers). It is only there if the device has more than one camera, and the choice is remembered on that device. The front camera's picture is shown as in a mirror; this doesn't affect scanning.

**On Android**, Obsidian isn't allowed to use the camera directly, so tap **Take photo of code** instead. For the front camera, switch to it in the camera app that opens. You can also use **Copy code** and paste it on the other device.

Keep the screen on and Obsidian open while you're connected. A locked phone pauses Obsidian and drops the link. LAN Link keeps the screen on by itself where the device allows it.

The other device sees this one under the name in **This device's name**, which you can change in LAN Link while you aren't connected.

## Which plugins can use a device

Other plugins on your device can use LAN Link too, for example to sync. They only get to use the devices you let them:

- **Connect from a plugin**, with its own **Connect** button, and only that plugin can use the device. This goes for both sides: a code shown by Raf is for Raf on the device that scans it, too.
- **Connect in LAN Link**, and no plugin can use the device until you turn it on there.

To change it, tap **Change** under the device in LAN Link. Turn plugins on or off one by one, or turn on **Every plugin**. Each device decides for itself, so a plugin has to be on at both ends. LAN Link remembers this, also when you scan again.

What you send yourself in LAN Link, such as notes, always works. Plugins need an update to have a **Connect** button of their own like this. Until then, turn them on in LAN Link.

**Coming from a version before 1.1.0:** there, every plugin could use every device. After the update no plugin can, until you turn it on or connect from the plugin.

## Send notes, folders or the whole vault

- **The open note:** tap **Send this note** in LAN Link, or run the command **Send current note**.
- **Any file or folder:** open its menu in the file list and choose **Send to** with the name of the device.
- **Everything:** tap **Send whole vault**. It says how many files that is and asks first.

## Just one transfer (experimental)

This is off by default. To use it, turn on **Single transfers** under Settings → LAN Link **on both devices**. It hasn't been tested on many devices yet.

To send something once without staying connected:

- **On a computer**, tap **Send once** or **Receive once**. The other device taps **Scan code** and scans it, and that's all. There is no second code.
- **On a phone**, tap **Send once**. Here the reply has to be scanned too, as phones don't let Obsidian listen for the other device. For a single scan between a phone and a computer, let the computer show the code; it works in both directions.

It is encrypted like any other connection. Afterwards both devices disconnect and forget each other. The first device to scan the code gets the transfer, so don't show it to others. Both devices need LAN Link 0.9.0 or later. In 0.9.0 it was always on.

You can also right-click or long-press a file or folder and choose **Send once with a code**.

## More than two devices

One device can be connected to several others at once, for example a computer to three phones. On that device, tap **Show code** or **Scan code** again for each one. Messages and files go to the device marked **Chosen**. The others aren't connected to each other.

## Send plugins

Tap **Send plugins**, tick one or more, then tap **Send**. It works for any installed plugin, from the community list, from BRAT or copied in by hand, and the other device needs no internet.

- The other device asks about each plugin separately, one after another. Nothing is installed until someone there taps **Install**. Plugins can read and change the whole vault, so only accept ones from people you trust.
- Settings are not sent, as they can hold passwords or keys. If the other device already has the plugin, it is replaced and keeps its own settings.
- Plugins from the community list get updates as usual.
- A plugin from BRAT is also added to BRAT's list on the other device, so it gets updates there too. This needs BRAT to be turned on there, and can be switched off when installing. It follows the latest version, even if you froze it at an older one.
- BRAT doesn't record which plugin a repository has, so LAN Link reads that from the repository on GitHub, once for each one on BRAT's list. This happens when you open **Send plugins** with BRAT turned on, and is the only thing LAN Link uses the internet for. Without internet it goes by the name, or asks you.
- Both devices need LAN Link 0.6.0 or later, and 0.7.0 for adding to BRAT.

## Try it with one phone

Tap **Try demo** in LAN Link. It connects to a pretend device that echoes messages back. Nothing leaves your phone.

> Tested so far with up to three desktop Obsidian instances, some in mobile mode, on a simulated network. Not yet tested on physical phones. The sync engine that plugins use was tried between two desktop instances with real data, through lost connections, restarts and updates from older versions.

## Good to know

- No files in your vault are overwritten or deleted. If a different file already has that name, the new one is saved as `Note (from Name).md`. Identical files are skipped.
- This sends files on request, and doesn't keep your vault in sync by itself. Plugins can [sync their own data](docs/sync.md) through it: Kese, Modpack Tracker, My Places, Raf and Store Inventory do.
- If the link drops, or Obsidian is closed on one device, they reconnect by themselves as long as Obsidian stayed open on the other one. This works for up to 24 hours after the connection was made. After that, scan again. Tap **Disconnect** to stop that.
- If Obsidian was closed on both ends of a connection, you need to scan again. Phones pick a new random port each time, so there is no fixed address to go back to.
- Phones can't find each other automatically. Obsidian's mobile app gives plugins no access to mDNS or other network discovery.
- Hidden folders such as `.obsidian` are never accepted from the other device. Plugins are the one exception, and only after you agree to each one.
- Files are limited to 200 MB each.

## If it won't connect

- Turn off mobile data and VPNs on both devices.
- Guest, school and hotel Wi-Fi often blocks devices from reaching each other. Use a home network or a hotspot.
- On iPhone, check Settings → Privacy & Security → Local Network, if Obsidian is listed there.

## How it works

The devices talk over an encrypted WebRTC data channel. WebRTC normally needs a server to introduce the two sides; here the two QR codes carry that information instead. No STUN or TURN servers are configured.

While connected, each device also keeps a spare connection waiting for the other, which is what makes reconnecting possible. It only accepts the encryption identity it was paired with. This relies on a WebRTC technique that Chrome plans to restrict; if a phone refuses it, you just scan again.

Every message and packet format is described in the [protocol](docs/protocol.md).

## Use it from your own plugin

Copy [`examples/lan-link-example`](examples/lan-link-example), change the `id` and `name` in its manifest, and edit `main.js`. It is a small tap counter shared between two devices, in plain JavaScript with no build step. Use **Try demo** to develop it with a single device.

```js
const api = this.app.plugins.plugins["lan-link"]?.api;
const channel = api.channel(this.manifest.id);

this.register(channel.onPeers((peers) => { /* ... */ }));
this.register(channel.onMessage((data, from) => { /* ... */ }));
channel.send({ v: 1, type: "hello" });
```

The [plugin guide](docs/plugins.md) has the full reference, a recommended message format, and what to look out for. To keep data the same on several devices instead of sending messages, see [Syncing your plugin's data](docs/sync.md).

## Important Notice

Please keep in mind this is a personal endeavour filled with some clanker-slop however any issue reported is always welcome

## Release

Bump `version` in `manifest.json` (and add it to `versions.json`), then push to `main`. A workflow builds and publishes the release.

## Build

`npm install && npm run build`, and `npm test` for the tests.

## License

[MIT](LICENSE)
