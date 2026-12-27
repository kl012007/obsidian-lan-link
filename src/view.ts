import { ItemView, Platform, Setting, WorkspaceLeaf } from "obsidian";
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
    const { peers, current } = plugin;
    const connected = !!current;

    if (!peers.length) el.createDiv({ cls: "lan-link-status", text: "Not connected" });
    for (const p of peers) {
      const state = p.isOpen ? `Connected to ${p.name}` : p.reconnecting ? `Reconnecting to ${p.name}…` : p.link ? null : `${p.name} is away`;
      if (!state) continue; // still showing its code
      const row = new Setting(el).setName(state).setClass("lan-link-status");
      row.settingEl.toggleClass("is-connected", p.isOpen);
      if (p.isOpen && plugin.open.length > 1) {
        row.addButton((b) => {
          b.setButtonText(p === current ? "Chosen" : "Choose").setTooltip("Messages and files go to the chosen device").onClick(() => plugin.choose(p));
          if (p === current) b.setCta();
        });
      }
      if (!p.isOpen && !p.reconnecting) row.addButton((b) => b.setButtonText("Reconnect").onClick(() => void p.reconnect()));
      row.addButton((b) => b.setButtonText(p.isOpen ? "Disconnect" : p.reconnecting ? "Stop" : "Forget").onClick(() => p.disconnect()));
    }

    if (connected) {
      new Setting(el)
        .addButton((b) => b.setButtonText("Send this note").setCta().onClick(() => plugin.sendActive()))
        .addButton((b) => b.setButtonText("Send whole vault").onClick(() => plugin.confirmSendVault()))
        .addButton((b) => b.setButtonText("Send plugins").onClick(() => plugin.pickPlugins()));
      new Setting(el)
        .setName("Connect another device")
        .addButton((b) => b.setButtonText("Show code").onClick(() => plugin.startPairing()))
        .addButton((b) => b.setButtonText("Scan code").onClick(() => plugin.scan()));
    } else {
      el.createEl("p", { text: "Put your devices on the same Wi-Fi and keep Obsidian open on all of them." });
      new Setting(el)
        .addButton((b) => b.setButtonText("Show code").setCta().onClick(() => plugin.startPairing()))
        .addButton((b) => b.setButtonText("Scan code").onClick(() => plugin.scan()))
        .addButton((b) => b.setButtonText("Try demo").onClick(() => plugin.startDemo()));
      new Setting(el).setName("This device's name").addText((t) =>
        t.setValue(plugin.deviceName).onChange((v) => plugin.setDeviceName(v))
      );
    }

    if (plugin.onceEnabled) {
      const once = new Setting(el).setName("Just one transfer").addButton((b) => b.setButtonText("Send once").onClick(() => plugin.sendOnce()));
      if (Platform.isDesktopApp) once.addButton((b) => b.setButtonText("Receive once").onClick(() => void plugin.showOnce(null)));
    }

    const log = el.createDiv({ cls: "lan-link-log" });
    for (const e of plugin.log) log.createDiv({ cls: `lan-link-entry is-${e.kind}`, text: e.text });
    log.scrollTop = log.scrollHeight;

    if (connected) {
      const form = el.createEl("form", { cls: "lan-link-compose" });
      const input = form.createEl("input", { type: "text", placeholder: plugin.open.length > 1 ? `Message to ${current.name}` : "Message", value: draft });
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
