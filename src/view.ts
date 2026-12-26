import { ItemView, Setting, WorkspaceLeaf } from "obsidian";
import type LanLinkPlugin from "./main";

export const VIEW_TYPE = "lan-link";

export class LanLinkView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private plugin: LanLinkPlugin) {
    super(leaf);
  }
  getViewType(): string {
    return VIEW_TYPE;
  }
  getDisplayText(): string {
    return "LAN Link";
  }
  getIcon(): string {
    return "radio-tower";
  }

  async onOpen(): Promise<void> {
    this.render();
  }

  render(): void {
    const { plugin } = this;
    const draft = this.contentEl.querySelector<HTMLInputElement>(".lan-link-compose input")?.value ?? "";
    const el = this.contentEl;
    el.empty();
    el.addClass("lan-link-view");
    const connected = plugin.link?.isOpen ?? false;

    el.createDiv({
      cls: "lan-link-status" + (connected ? " is-connected" : ""),
      text: connected
        ? `Connected to ${plugin.link?.peerName}`
        : plugin.reconnectingTo
          ? `Reconnecting to ${plugin.reconnectingTo}…`
          : "Not connected",
    });

    if (!connected && plugin.reconnectingTo) {
      el.createEl("p", { text: "Keep Obsidian open on both devices." });
      new Setting(el).addButton((b) =>
        b.setButtonText("Stop").onClick(() => {
          plugin.disconnect();
          this.render();
        })
      );
    } else if (!connected) {
      if (plugin.canReconnect) {
        new Setting(el).addButton((b) => b.setButtonText("Reconnect").onClick(() => void plugin.reconnect()));
      }
      el.createEl("p", { text: "Put both devices on the same Wi-Fi and keep Obsidian open on both." });
      new Setting(el)
        .addButton((b) => b.setButtonText("Show code").setCta().onClick(() => plugin.startPairing()))
        .addButton((b) => b.setButtonText("Scan code").onClick(() => plugin.scan()))
        .addButton((b) => b.setButtonText("Try demo").onClick(() => plugin.startDemo()));
      new Setting(el).setName("This device's name").addText((t) =>
        t.setValue(plugin.deviceName).onChange((v) => plugin.setDeviceName(v))
      );
    } else {
      new Setting(el)
        .addButton((b) => b.setButtonText("Send this note").setCta().onClick(() => plugin.sendActive()))
        .addButton((b) => b.setButtonText("Send whole vault").onClick(() => plugin.confirmSendVault()))
        .addButton((b) => b.setButtonText("Disconnect").onClick(() => plugin.disconnect()));
    }

    const log = el.createDiv({ cls: "lan-link-log" });
    for (const e of plugin.log) log.createDiv({ cls: `lan-link-entry is-${e.kind}`, text: e.text });
    log.scrollTop = log.scrollHeight;

    if (connected) {
      const form = el.createEl("form", { cls: "lan-link-compose" });
      const input = form.createEl("input", { type: "text", placeholder: "Message", value: draft });
      form.createEl("button", { text: "Send", type: "submit" });
      form.addEventListener("submit", (ev) => {
        ev.preventDefault();
        const text = input.value.trim();
        if (!text) return;
        input.value = "";
        plugin.sendMessage(text);
        this.contentEl.querySelector<HTMLInputElement>(".lan-link-compose input")?.focus();
      });
    }
  }
}
