import { Modal, Notice, Platform, Plugin, Setting, TAbstractFile, TFile, TFolder, WorkspaceLeaf } from "obsidian";
import { ApiHost, LanLinkApi } from "./api";
import { DemoLink } from "./demo";
import { hasSame, saveNew } from "./files";
import { Connection, Link, LinkEvents } from "./link";
import { CodeModal, PROTOCOL, ScanModal } from "./pairing";
import { cleanName, decode, encode } from "./signal";
import { LanLinkView, VIEW_TYPE } from "./view";

interface LogEntry {
  kind: "sent" | "received" | "info";
  text: string;
}

const NAME_KEY = "lan-link-device-name";

export default class LanLinkPlugin extends Plugin {
  link: Connection | null = null;
  log: LogEntry[] = [];
  deviceName = "";
  private host = new ApiHost(this);
  /** For other plugins. See examples/lan-link-example. */
  readonly api: LanLinkApi = this.host.api;
  private modal: Modal | null = null;
  private wakeLock: { release(): Promise<void> } | null = null;

  async onload(): Promise<void> {
    // Kept out of plugin settings: those get copied between devices along with a vault.
    this.deviceName =
      (this.app.loadLocalStorage(NAME_KEY) as string | null) ??
      (Platform.isIosApp ? "iPhone" : Platform.isAndroidApp ? "Android" : "Computer");

    this.registerView(VIEW_TYPE, (leaf) => new LanLinkView(leaf, this));
    this.addRibbonIcon("radio-tower", "Open LAN Link", () => this.openView());
    this.addCommand({ id: "open", name: "Open", callback: () => this.openView() });
    this.addCommand({ id: "demo", name: "Try demo", callback: () => this.startDemo() });
    this.addCommand({
      id: "send-note",
      name: "Send current note",
      checkCallback: (checking) => {
        const ok = !!this.link?.isOpen && !!this.app.workspace.getActiveFile();
        if (ok && !checking) this.sendActive();
        return ok;
      },
    });
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!this.link?.isOpen) return;
        menu.addItem((i) =>
          i.setTitle(`Send to ${this.link?.peerName}`).setIcon("radio-tower").onClick(() => void this.sendItem(file))
        );
      })
    );
    // Lets the phone's own camera app hand a scanned code to the plugin.
    this.registerObsidianProtocolHandler(PROTOCOL, (p) => void this.handleCode(p.c ?? ""));
    // The system drops the wake lock whenever Obsidian leaves the screen.
    this.registerDomEvent(document, "visibilitychange", () => {
      if (!document.hidden && this.link?.isOpen) void this.keepAwake();
    });
    // Tells plugins that loaded earlier that the API is available.
    this.app.workspace.onLayoutReady(() => this.app.workspace.trigger("lan-link:ready"));
  }

  onunload(): void {
    this.link?.close();
    this.modal?.close();
    this.host.clear();
  }

  setDeviceName(name: string): void {
    this.deviceName = cleanName(name);
    this.app.saveLocalStorage(NAME_KEY, this.deviceName);
  }

  async startPairing(): Promise<void> {
    await this.guard(async () => {
      const link = this.newLink(Math.random().toString(36).slice(2, 8));
      const code = encode(await link.createOffer());
      this.showCode(link, {
        title: "Connect a device",
        steps: ["On the other device, open LAN Link and tap Scan code.", "It then shows a code of its own. Tap Scan reply here to read it."],
        code,
        onScan: () => this.scan(),
      });
    });
  }

  startDemo(): void {
    this.link?.close();
    const link: DemoLink = new DemoLink(this.eventsFor(() => link));
    this.link = link;
    link.start();
  }

  scan(): void {
    new ScanModal(this.app, (code) => void this.handleCode(code)).open();
  }

  async handleCode(input: string): Promise<void> {
    await this.guard(async () => {
      const signal = decode(input);
      if (signal.type === "answer") {
        if (!(this.link instanceof Link) || this.link.id !== signal.id) {
          throw new Error("That reply is for an older code. Tap Show code and start again.");
        }
        await this.link.acceptAnswer(signal);
        if (!this.link?.isOpen) new Notice("Connecting…");
        return;
      }
      const link = this.newLink(signal.id);
      const code = encode(await link.acceptOffer(signal));
      this.showCode(link, {
        title: `Reply to ${signal.name}`,
        steps: ["On the first device, tap Scan reply and scan this code.", "Keep this open until it connects."],
        code,
      });
    });
  }

  sendMessage(text: string): void {
    void this.guard(async () => {
      if (!this.link) throw new Error("Not connected");
      this.link.sendMessage(text);
      this.addLog("sent", text);
    });
  }

  sendActive(): void {
    const file = this.app.workspace.getActiveFile();
    if (file) void this.sendItem(file);
    else new Notice("Open a note first");
  }

  confirmSendVault(): void {
    const files = collect(this.app.vault.getRoot());
    const modal = new Modal(this.app);
    modal.setTitle("Send whole vault?");
    modal.contentEl.createEl("p", {
      text: `${files.length} files will go to ${this.link?.peerName}. Nothing there is overwritten: files that differ are saved as separate copies.`,
    });
    new Setting(modal.contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => modal.close()))
      .addButton((b) =>
        b.setButtonText("Send").setCta().onClick(() => {
          modal.close();
          void this.sendItem(this.app.vault.getRoot());
        })
      );
    modal.open();
  }

  async sendItem(item: TAbstractFile): Promise<void> {
    const link = this.link;
    if (!link?.isOpen) {
      new Notice("Not connected");
      return;
    }
    const files = collect(item);
    const progress = files.length > 1 ? new Notice("", 0) : null;
    let saved = 0;
    let same = 0;
    const failed: string[] = [];
    for (const [i, file] of files.entries()) {
      progress?.setMessage(`Sending ${i + 1} of ${files.length}…`);
      try {
        const r = await link.sendFile({ path: file.path, data: await this.app.vault.readBinary(file) });
        if (r.status === "same") same++;
        else saved++;
      } catch (e) {
        failed.push(`${file.path}: ${(e as Error).message}`);
        if (!link.isOpen) break;
      }
    }
    progress?.hide();
    const label = files.length === 1 ? files[0].path : `${saved} of ${files.length} files`;
    if (saved) this.addLog("sent", `Sent ${label}`);
    if (same) this.addLog("info", files.length === 1 ? `${label} is already there` : `${same} files were already there`);
    const unsent = files.length - saved - same - failed.length;
    failed.slice(0, 10).forEach((f) => this.addLog("info", `Not sent – ${f}`));
    if (failed.length > 10) this.addLog("info", `…and ${failed.length - 10} more not sent`);
    if (unsent) this.addLog("info", `Stopped with ${unsent} files left. Reconnect and send again to continue.`);
    if (failed.length) new Notice("Some files were not sent. See LAN Link for details.");
  }

  private newLink(id: string): Link {
    this.link?.close();
    const link: Link = new Link(this.eventsFor(() => link), this.deviceName, id);
    this.link = link;
    return link;
  }

  private eventsFor(get: () => Connection): LinkEvents {
    let wasOpen = false;
    return {
      onOpen: () => {
        wasOpen = true;
        this.modal?.close();
        this.addLog("info", `Connected to ${get().peerName}`);
        new Notice(`Connected to ${get().peerName}`);
        void this.keepAwake();
        void this.openView();
        this.host.statusChanged();
      },
      onClose: () => {
        if (this.link === get()) this.link = null;
        void this.wakeLock?.release().catch(() => undefined);
        this.wakeLock = null;
        if (wasOpen) {
          this.addLog("info", "Disconnected");
          new Notice("LAN Link disconnected");
          this.host.statusChanged();
        }
      },
      onMessage: (text) => {
        this.addLog("received", text);
        new Notice(`${get().peerName}: ${text}`);
      },
      onApp: (channel, data) => this.host.deliver(channel, data),
      hasFile: (path, size, h) => hasSame(this.app, path, size, h),
      saveFile: async (path, data) => {
        const at = await saveNew(this.app, path, data, get().peerName);
        this.addLog("received", at === path ? `Received ${at}` : `Received ${path}, saved as ${at}`);
        return at;
      },
    };
  }

  private showCode(link: Link, opts: { title: string; steps: string[]; code: string; onScan?: () => void }): void {
    this.modal?.close();
    const modal = new CodeModal(this.app, {
      ...opts,
      onDismiss: () => {
        if (this.modal === modal) this.modal = null;
        if (!link.isOpen) link.close(); // cancelled before connecting
      },
    });
    this.modal = modal;
    modal.open();
  }

  private addLog(kind: LogEntry["kind"], text: string): void {
    this.log.push({ kind, text });
    this.log.splice(0, Math.max(0, this.log.length - 200));
    this.refresh();
  }

  private refresh(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof LanLinkView) leaf.view.render();
    }
  }

  async openView(): Promise<void> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE)[0] ?? null;
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      await leaf?.setViewState({ type: VIEW_TYPE, active: true });
    }
    if (leaf) await workspace.revealLeaf(leaf);
  }

  /** A locked screen suspends Obsidian and drops the link, so hold it on where supported. */
  private async keepAwake(): Promise<void> {
    try {
      this.wakeLock = await (navigator as any).wakeLock.request("screen");
    } catch {
      // Unsupported here; the README tells people to keep the screen on.
    }
  }

  private async guard(run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (e) {
      console.error("LAN Link", e);
      new Notice((e as Error).message, 8000);
    }
  }
}

function collect(item: TAbstractFile): TFile[] {
  if (item instanceof TFile) return [item];
  return item instanceof TFolder ? item.children.flatMap(collect) : [];
}
