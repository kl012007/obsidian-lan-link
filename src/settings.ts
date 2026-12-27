import { App, PluginSettingTab, Setting } from "obsidian";
import type LanLinkPlugin from "./main";

export class LanLinkSettings extends PluginSettingTab {
  constructor(app: App, private plugin: LanLinkPlugin) {
    super(app, plugin);
  }

  display(): void {
    this.containerEl.empty();
    new Setting(this.containerEl)
      .setName("Single transfers (experimental)")
      .setDesc(
        "Adds Send once, and Receive once on computers: a connection for one transfer, with a single scan if a computer shows the code. " +
          "Turn it on on both devices. This setting is only for this device."
      )
      .addToggle((t) => t.setValue(this.plugin.onceEnabled).onChange((on) => this.plugin.setOnceEnabled(on)));
  }
}
