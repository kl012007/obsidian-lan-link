import { App, Modal, Setting } from "obsidian";
import type { Peer } from "./peer";

/** Connects a device for one plugin. One that is connected already only has to be allowed. */
export class ConnectModal extends Modal {
  constructor(
    app: App,
    private name: string,
    private peers: { peer: Peer; allowed: boolean }[],
    private on: { allow(peer: Peer): void; show(): void; scan(): void }
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, name, on } = this;
    const then = (run: () => void) => () => {
      this.close();
      run();
    };
    this.setTitle(`Connect a device for ${name}`);
    contentEl.createEl("p", { text: `Of the plugins on this device, only ${name} gets to use a device that you connect here. You can change that in LAN Link.` });
    for (const { peer, allowed } of this.peers) {
      const row = new Setting(contentEl).setName(peer.name).setDesc(allowed ? `Connected, and ${name} can use it` : `Connected, but ${name} can't use it yet`);
      if (!allowed) row.addButton((b) => b.setButtonText("Allow").setCta().onClick(then(() => on.allow(peer))));
    }
    new Setting(contentEl)
      .setName(this.peers.length ? "Another device" : "")
      .addButton((b) => b.setButtonText("Show code").onClick(then(on.show)))
      .addButton((b) => b.setButtonText("Scan code").onClick(then(on.scan)));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
