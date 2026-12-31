// A tap counter shared between two devices, and a template for your own plugin.
// Plain JavaScript, no build step: copy this folder, change the id, and edit.
const { Modal, Notice, Plugin, Setting } = require("obsidian");

module.exports = class LanLinkExample extends Plugin {
  mine = 0;
  theirs = 0;
  peerName = null;
  channel = null;
  modal = null;
  cleanup = [];

  onload() {
    this.addCommand({ id: "open", name: "Open tap counter", callback: () => this.openCounter() });

    // Plugins load in any order, so look for LAN Link once everything is ready,
    // and again whenever it is switched on later.
    this.app.workspace.onLayoutReady(() => this.attach());
    this.registerEvent(this.app.workspace.on("lan-link:ready", () => this.attach()));
  }

  onunload() {
    this.detach();
    this.modal?.close();
  }

  attach() {
    this.detach();
    const api = this.app.plugins.plugins["lan-link"]?.api;
    if (!api || api.version !== 1) return;

    // 1. Open a channel. Only this same plugin on the other device receives it.
    this.channel = api.channel(this.manifest.id);

    this.cleanup = [
      // 2. Know when the other device comes and goes.
      this.channel.onStatus((connected, peerName) => {
        this.peerName = connected ? peerName : null;
        this.modal?.draw();
      }),
      // 3. Receive. This comes from another device, so check it before using it.
      this.channel.onMessage((data) => {
        if (data?.v !== 1 || data.type !== "tap") return;
        this.theirs++;
        this.modal?.draw();
      }),
    ];
  }

  detach() {
    this.cleanup.forEach((stop) => stop());
    this.cleanup = [];
    this.channel = null;
    this.peerName = null;
  }

  tap() {
    try {
      // 4. Send any JSON value, up to 60 KB. For the format, see docs/plugins.md.
      this.channel.send({ v: 1, type: "tap" });
      this.mine++;
      this.modal?.draw();
    } catch (e) {
      new Notice(e.message);
    }
  }

  openCounter() {
    if (!this.channel) {
      new Notice("Install and enable LAN Link first");
      return;
    }
    this.modal = new CounterModal(this.app, this);
    this.modal.open();
  }
};

class CounterModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
  }

  onOpen() {
    this.setTitle("Tap counter");
    this.draw();
  }

  onClose() {
    this.contentEl.empty();
    this.plugin.modal = null;
  }

  draw() {
    const { mine, theirs, peerName } = this.plugin;
    this.contentEl.empty();
    this.contentEl.createEl("p", { text: peerName ? `Connected to ${peerName}` : "Not connected" });
    this.contentEl.createEl("p", { text: `You: ${mine}, them: ${theirs}` });
    if (!peerName) {
      // 5. Connect a device for this plugin only. LAN Link has this since 1.1.0.
      const { api } = this.app.plugins.plugins["lan-link"] ?? {};
      const connect = () => (api?.connect ? api.connect(this.plugin.manifest.id) : api?.open());
      new Setting(this.contentEl).addButton((b) => b.setButtonText("Connect").setCta().onClick(connect));
    } else {
      new Setting(this.contentEl).addButton((b) => b.setButtonText("Tap").setCta().onClick(() => this.plugin.tap()));
    }
  }
}
