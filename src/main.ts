import { Modal, Notice, Platform, Plugin, PluginManifest, Setting, TAbstractFile, TFile, TFolder, WorkspaceLeaf } from "obsidian";
import { Access, pairingId, pluginOf } from "./access";
import { ApiHost, LanLinkApi } from "./api";
import { ConnectModal } from "./connect";
import { DemoLink } from "./demo";
import { hasSame, saveNew } from "./files";
import { Connection, Link } from "./link";
import { Give, Once, OnceModal, ReceiveModal, Target } from "./once";
import { CodeModal, PROTOCOL, ScanModal } from "./pairing";
import { Peer } from "./peer";
import { acceptPlugin, BRAT, findRepo, InstallAnswer, InstallModal, labelOf, lookUpRepos, packPlugin, PickPluginsModal, unpackPlugin } from "./plugins";
import { dbGet, dbPut, loadCertificate, ResumeRecord } from "./reconnect";
import { LanLinkSettings } from "./settings";
import { cleanName, decode, encode, Signal } from "./signal";
import { LanLinkView, VIEW_TYPE } from "./view";

interface LogEntry {
  kind: "sent" | "received" | "info";
  text: string;
}

interface OutgoingPlugin {
  id: string;
  name: string;
  repo: string | null;
}

const NAME_KEY = "lan-link-device-name";
const ONCE_KEY = "lan-link-single-transfers";

export default class LanLinkPlugin extends Plugin {
  /** Every device that is connected, reconnecting, or that could reconnect. */
  peers: Peer[] = [];
  /** The one that messages and files go to. */
  private chosen: Peer | null = null;
  log: LogEntry[] = [];
  deviceName = "";
  /** Single transfers are experimental, so they are off unless turned on in the settings. */
  onceEnabled = false;
  readonly access = new Access((grants) => {
    dbPut(this.accessKey, grants).catch((e) => console.warn("LAN Link: could not save which plugins may use a device", e));
  });
  /** The devices whose list of plugins is unfolded in the panel. */
  readonly unfolded = new Set<string>();
  readonly host = new ApiHost(this);
  /** For other plugins. See examples/lan-link-example. */
  readonly api: LanLinkApi = this.host.api;
  /** How long to keep dialling before waiting for the user or the network. */
  reconnectFor = 120_000;
  unloaded = false;
  private identity: Promise<RTCCertificate> | null = null;
  private modal: Modal | null = null;
  private installs: Promise<void> = Promise.resolve();
  /** Connections for a single transfer. */
  private onces = new Set<Once>();
  private wakeLock: { release(): Promise<void> } | null = null;

  get open(): Peer[] {
    return this.peers.filter((p) => p.isOpen);
  }
  get current(): Peer | null {
    return this.chosen?.isOpen ? this.chosen : (this.open[0] ?? null);
  }
  get link(): Connection | null {
    return this.current?.link ?? null;
  }

  async onload(): Promise<void> {
    // Kept out of plugin settings: those get copied between devices along with a vault.
    this.deviceName =
      (this.app.loadLocalStorage(NAME_KEY) as string | null) ??
      (Platform.isIosApp ? "iPhone" : Platform.isAndroidApp ? "Android" : "Computer");

    this.onceEnabled = this.app.loadLocalStorage(ONCE_KEY) === true;
    this.addSettingTab(new LanLinkSettings(this.app, this));

    this.access.load(await dbGet(this.accessKey).catch(() => null));
    // Older versions saved a single device instead of a list.
    const saved = [(await dbGet(this.resumeKey).catch(() => null)) as ResumeRecord | ResumeRecord[] | null].flat();
    this.peers = saved.flatMap((r) => (r ? new Peer(this, r) : [])).filter((p) => p.record);

    this.registerView(VIEW_TYPE, (leaf) => new LanLinkView(leaf, this));
    this.addRibbonIcon("radio-tower", "Open LAN Link", () => this.openView());
    this.addCommand({ id: "open", name: "Open", callback: () => this.openView() });
    this.addCommand({ id: "demo", name: "Try demo", callback: () => this.startDemo() });
    this.addCommand({
      id: "send-note",
      name: "Send current note",
      checkCallback: (checking) => {
        const ok = !!this.current && !!this.app.workspace.getActiveFile();
        if (ok && !checking) this.sendActive();
        return ok;
      },
    });
    this.addCommand({
      id: "send-plugin",
      name: "Send plugins",
      checkCallback: (checking) => {
        if (this.current && !checking) this.pickPlugins();
        return !!this.current;
      },
    });
    const onceCommand = (id: string, name: string, run: () => void) =>
      this.addCommand({
        id,
        name,
        checkCallback: (checking) => {
          if (this.onceEnabled && !checking) run();
          return this.onceEnabled;
        },
      });
    onceCommand("send-once", "Send once", () => this.sendOnce());
    if (Platform.isDesktopApp) onceCommand("receive-once", "Receive once", () => void this.showOnce(null));
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (this.onceEnabled) menu.addItem((i) => i.setTitle("Send once with a code").setIcon("qr-code").onClick(() => void this.showOnce((to) => this.sendItem(file, to))));
        for (const peer of this.open) {
          menu.addItem((i) => i.setTitle(`Send to ${peer.name}`).setIcon("radio-tower").onClick(() => void this.sendItem(file, peer)));
        }
      })
    );
    // Lets the phone's own camera app hand a scanned code to the plugin.
    this.registerObsidianProtocolHandler(PROTOCOL, (p) => void this.handleCode(p.c ?? "", true));
    // The system drops the wake lock whenever Obsidian leaves the screen.
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.hidden) return;
      if (this.current) void this.keepAwake();
      this.reconnect();
    });
    this.registerDomEvent(window, "online", () => this.reconnect());
    // Tells plugins that loaded earlier that the API is available.
    this.app.workspace.onLayoutReady(() => {
      this.app.workspace.trigger("lan-link:ready");
      this.reconnect();
    });
  }

  onunload(): void {
    this.unloaded = true;
    this.peers.forEach((p) => p.unload());
    this.onces.forEach((o) => o.link?.close());
    this.modal?.close();
    this.host.clear();
  }

  setDeviceName(name: string): void {
    this.deviceName = cleanName(name);
    this.app.saveLocalStorage(NAME_KEY, this.deviceName);
  }

  setOnceEnabled(on: boolean): void {
    this.onceEnabled = on;
    this.app.saveLocalStorage(ONCE_KEY, on);
    this.refresh();
  }

  get pluginIds(): string[] {
    return Object.keys(this.manifests);
  }
  private get manifests(): Record<string, PluginManifest> {
    return (this.app as unknown as { plugins?: { manifests?: Record<string, PluginManifest> } }).plugins?.manifests ?? {};
  }
  pluginName(id: string): string {
    return this.manifests[id]?.name ?? id;
  }

  /** Without a plugin: whether every plugin may use it. */
  mayUse(peer: Peer, plugin: string | null): boolean {
    if (peer.link?.isDemo) return true; // nothing leaves this device
    return plugin === null ? this.access.hasEvery(peer.id) : this.access.allows(peer.id, plugin);
  }

  allow(peer: Peer, plugin: string, on: boolean): void {
    this.access.set(peer.id, plugin, on);
    this.changed();
  }
  allowEvery(peer: Peer, on: boolean): void {
    this.access.setEvery(peer.id, on);
    this.changed();
  }

  /** A plugin asks for a device. */
  connectFor(plugin: string): void {
    const peers = this.open.map((peer) => ({ peer, allowed: this.mayUse(peer, plugin) }));
    new ConnectModal(this.app, this.pluginName(plugin), peers, {
      allow: (peer) => this.allow(peer, plugin, true),
      show: () => void this.startPairing(plugin),
      scan: () => this.scan(plugin),
    }).open();
  }

  /** `plugin`: the only one that this is for. */
  async startPairing(plugin: string | null = null): Promise<void> {
    await this.guard(async () => {
      const link = await this.newLink(pairingId(plugin), plugin);
      const code = encode(await link.createOffer());
      this.showCode(link, {
        title: plugin ? `Connect a device for ${this.pluginName(plugin)}` : "Connect a device",
        steps: ["On the other device, open LAN Link and tap Scan code.", "It then shows a code of its own. Tap Scan reply here to read it."],
        code,
        onScan: () => this.scan(),
      });
    });
  }

  startDemo(): void {
    if (this.peers.some((p) => p.link?.isDemo)) return;
    const peer = this.addPeer();
    const link: DemoLink = new DemoLink(peer.events(() => link));
    peer.link = link;
    link.start();
  }

  scan(plugin: string | null = null): void {
    new ScanModal(this.app, (code) => void this.handleCode(code, false, plugin)).open();
  }

  /**
   * `fromLink`: opened from outside, so nobody has confirmed anything in here yet.
   * `plugin`: the one that the code was scanned from.
   */
  async handleCode(input: string, fromLink = false, plugin: string | null = null): Promise<void> {
    await this.guard(async () => {
      const signal = decode(input);
      if (signal.once && !this.onceEnabled) {
        throw new Error("This code is for a single transfer, which is experimental. Turn it on in Settings → LAN Link, then scan again.");
      }
      if (signal.once === "receive") return this.chooseOnce(`Send to ${signal.name}`, (give) => void this.answerOnce(signal, give));
      if (signal.once) {
        if (fromLink) new ReceiveModal(this.app, signal.name, () => void this.answerOnce(signal, null)).open();
        else await this.answerOnce(signal, null);
        return;
      }
      if (signal.type === "answer") {
        const link = [...this.peers, ...this.onces].map((p) => p.link).find((l) => l?.id === signal.id);
        if (!(link instanceof Link)) throw new Error("That reply is for an older code. Tap Show code and start again.");
        await link.acceptAnswer(signal);
        if (!link.isOpen) new Notice("Connecting…");
        return;
      }
      const wanted = pluginOf(signal.id);
      if (plugin && wanted && plugin !== wanted) {
        throw new Error(`This code is for ${this.pluginName(wanted)}. Scan it from there, or in LAN Link.`);
      }
      const user = plugin ?? wanted;
      const link = await this.newLink(signal.id, user);
      const code = encode(await link.acceptOffer(signal));
      this.showCode(link, {
        title: `Reply to ${signal.name}`,
        steps: [
          "On the first device, tap Scan reply and scan this code.",
          "Keep this open until it connects.",
          ...(user ? [`On this device, ${this.pluginName(user)} can then use the connection.`] : []),
        ],
        code,
      });
    });
  }

  sendOnce(): void {
    this.chooseOnce("Send once", (give) => void this.showOnce(give));
  }

  private chooseOnce(title: string, then: (give: Give) => void): void {
    const file = this.app.workspace.getActiveFile();
    const choices = [
      { name: "Plugins", run: () => new PickPluginsModal(this.app, "one device", (picked) => void this.preparePlugins(picked).then((q) => q.length && then((to) => this.sendPlugins(q, to)))).open() },
      { name: "Whole vault", run: () => then((to) => this.sendItem(this.app.vault.getRoot(), to)) },
    ];
    if (file) choices.unshift({ name: file.name, run: () => then((to) => this.sendItem(file, to)) });
    new OnceModal(this.app, title, choices).open();
  }

  /** Shows a code for a single transfer. */
  async showOnce(give: Give | null): Promise<void> {
    await this.guard(async () => {
      const once = this.addOnce(give);
      const offer = await once.offer(Math.random().toString(36).slice(2, 8));
      const reply = offer.once === "reply";
      this.showCode(once.link, {
        title: give ? "Send once" : "Receive once",
        steps: [
          "On the other device, open LAN Link and tap Scan code.",
          reply ? "It then shows a code of its own. Tap Scan reply here to read it." : "That's all. The first device to scan it is connected, for one transfer.",
        ],
        code: encode(offer),
        onScan: reply ? () => this.scan() : undefined,
      });
    });
  }

  private async answerOnce(offer: Signal, give: Give | null): Promise<void> {
    await this.guard(async () => {
      const once = this.addOnce(give);
      const reply = await once.answer(offer);
      if (!reply) return void new Notice(`Connecting to ${offer.name}…`);
      this.showCode(once.link, {
        title: `Reply to ${offer.name}`,
        steps: ["On the first device, tap Scan reply and scan this code.", "Keep this open until it connects."],
        code: encode(reply),
      });
    });
  }

  private addOnce(give: Give | null): Once {
    const once: Once = new Once(this, give, () => {
      this.modal?.close(); // the code has done its job
      if (!this.current) void this.keepAwake();
    });
    this.onces.add(once);
    return once;
  }

  onceClosed(once: Once): void {
    this.onces.delete(once);
    this.changed();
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

  async sendItem(item: TAbstractFile, peer: Target | null = this.current): Promise<void> {
    const link = peer?.link;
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

  pickPlugins(): void {
    const peer = this.current;
    if (!peer) return void new Notice("Not connected");
    new PickPluginsModal(this.app, peer.name, (picked) => void this.preparePlugins(picked).then((queue) => this.sendPlugins(queue, peer))).open();
  }

  /**
   * Asks any questions first, so the rest needs no attention. BRAT itself goes before
   * the others, so that they can be added to it on the other device.
   */
  private async preparePlugins(picked: PluginManifest[]): Promise<OutgoingPlugin[]> {
    const queue: OutgoingPlugin[] = [];
    await lookUpRepos(this.app);
    for (const p of [...picked].sort((a, b) => Number(b.id === BRAT) - Number(a.id === BRAT))) {
      const repo = await findRepo(this.app, p);
      if (repo === undefined) this.addLog("info", `${p.name} was not sent – cancelled`);
      else queue.push({ id: p.id, name: p.name, repo });
    }
    return queue;
  }

  private async sendPlugins(queue: OutgoingPlugin[], peer: Target): Promise<void> {
    const progress = queue.length > 1 ? new Notice("", 0) : null;
    let sent = 0;
    let failed = 0;
    for (const [i, { id, name, repo }] of queue.entries()) {
      progress?.setMessage(`Sending plugin ${i + 1} of ${queue.length}…`);
      try {
        if (!peer.link?.isOpen) throw new Error("Not connected");
        // Versions before 0.6.0 don't know about plugins, but do refuse hidden folders.
        await peer.link.sendFile({ path: `.plugin/${id}`, data: await packPlugin(this.app, id, repo), plugin: true });
        sent++;
        this.addLog("sent", `Sent the plugin ${name}`);
      } catch (e) {
        failed++;
        const { message } = e as Error;
        const tooOld = message === "Path not allowed";
        this.addLog("info", `${name} was not sent – ${tooOld ? `LAN Link on ${peer.name} is too old for this. Update it there first.` : message}`);
        if (tooOld || !peer.link?.isOpen) {
          const left = queue.length - i - 1;
          if (left) this.addLog("info", `Stopped with ${left} more not sent`);
          break;
        }
      }
    }
    progress?.hide();
    if (sent && !peer.link?.isDemo) this.addLog("info", `${sent > 1 ? "Each one" : "It"} now has to be accepted on ${peer.name}`);
    if (failed) new Notice("Not everything was sent. See LAN Link for details.", 8000);
  }

  /** Asks about plugins one at a time, in the order they came. */
  receivePlugin(data: ArrayBuffer, peer: Target): void {
    this.installs = this.installs.then(() => this.askToInstall(data, peer));
  }

  /** Another device sent a plugin. Installing one runs its code here, so that always takes a yes from the user. */
  private async askToInstall(data: ArrayBuffer, peer: Target): Promise<void> {
    const reply = (text: string) => {
      if (peer.link instanceof Link && peer.link.isOpen) peer.link.sendPluginResult(text);
    };
    let label = "the plugin";
    try {
      const offer = await unpackPlugin(this.app, data);
      label = labelOf(offer);
      if (offer.identical && offer.brat !== "can add") return reply(`${label} is already there`);
      const answer = await new Promise<InstallAnswer>((done) =>
        new InstallModal(this.app, offer, peer.name, done).open()
      );
      if (!answer.accepted) return reply(offer.identical ? `${label} is already there` : `${label} was declined`);
      const result = await acceptPlugin(this.app, offer, answer, this.manifest.id);
      this.addLog("info", result);
      new Notice(result, 8000);
      reply(result);
    } catch (e) {
      console.error("LAN Link", e);
      const text = `Couldn't install ${label}: ${(e as Error).message}`;
      this.addLog("info", text);
      new Notice(text, 8000);
      reply(text);
    }
  }

  /** Dials every known device that isn't connected. */
  reconnect(): void {
    this.peers.forEach((p) => void p.reconnect());
  }

  choose(peer: Peer): void {
    this.chosen = peer;
    this.refresh();
    this.host.statusChanged();
  }

  /** Per vault, as all vaults on a device share one database. */
  get vaultId(): string {
    return (this.app as unknown as { appId?: string }).appId ?? this.app.vault.getName();
  }
  private get resumeKey(): string {
    return `resume:${this.vaultId}`;
  }

  private get accessKey(): string {
    return `access:${this.vaultId}`;
  }

  savePeers(): void {
    const records = this.peers.flatMap((p) => p.record ?? []);
    dbPut(this.resumeKey, records).catch((e) => console.warn("LAN Link: could not save reconnect details", e));
  }

  private addPeer(): Peer {
    const peer = new Peer(this);
    this.peers.push(peer);
    return peer;
  }

  /** Drops devices that are gone for good. */
  settle(): void {
    this.peers = this.peers.filter((p) => p.link || p.reconnecting || p.record);
    this.refresh();
  }

  /** A device has just connected, or is back. */
  connected(peer: Peer, again: boolean): void {
    // Paired again by hand: the older entry for the same device has no use any more.
    for (const old of this.peers.filter((p) => p !== peer && p.id === peer.id)) old.disconnect();
    this.peers = this.peers.filter((p) => p === peer || p.id !== peer.id);
    if (!again) this.modal?.close(); // it may be showing a code for yet another device
    const text = `${again ? "Reconnected" : "Connected"} to ${peer.name}`;
    this.addLog("info", text);
    new Notice(text);
    void this.keepAwake();
    const demo = !!peer.link?.isDemo;
    if (!again && !demo && peer.forPlugin) this.access.set(peer.id, peer.forPlugin, true);
    else if (!again && !demo && this.host.users.size && !this.access.hasEvery(peer.id) && !this.access.plugins(peer.id).length) {
      this.unfolded.add(peer.id); // so that the user sees that there is something to choose
    }
    if (!again && !peer.forPlugin) void this.openView();
    this.refresh();
    this.host.statusChanged();
  }

  /** Something about who is connected changed. */
  changed(): void {
    if (!this.current) {
      void this.wakeLock?.release().catch(() => undefined);
      this.wakeLock = null;
    }
    this.refresh();
    this.host.statusChanged();
  }

  hasFile(path: string, size: number, hash: string): Promise<boolean> {
    return hasSame(this.app, path, size, hash);
  }

  async saveFile(path: string, data: ArrayBuffer, from: string): Promise<string> {
    const at = await saveNew(this.app, path, data, from);
    this.addLog("received", at === path ? `Received ${at}` : `Received ${path}, saved as ${at}`);
    return at;
  }

  private certificate(): Promise<RTCCertificate> {
    return (this.identity ??= loadCertificate());
  }

  async fingerprint(): Promise<string> {
    return (await this.certificate()).getFingerprints()[0]?.value?.toUpperCase() ?? "";
  }

  async makeLink(peer: Peer, id: string, origin: unknown): Promise<Link> {
    const link: Link = new Link(peer.events(() => link), this.deviceName, id, await this.certificate());
    link.origin = origin;
    return link;
  }

  /** Starts connecting to another device, next to the ones that are connected already. */
  private async newLink(id: string, plugin: string | null): Promise<Link> {
    const peer = this.addPeer();
    peer.forPlugin = plugin;
    const link = await this.makeLink(peer, id, null);
    peer.link = link;
    return link;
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

  addLog(kind: LogEntry["kind"], text: string): void {
    this.log.push({ kind, text });
    this.log.splice(0, Math.max(0, this.log.length - 200));
    this.refresh();
  }

  refresh(): void {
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
