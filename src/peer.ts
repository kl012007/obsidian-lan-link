import { Notice } from "obsidian";
import { Connection, Link, LinkEvents } from "./link";
import type LanLinkPlugin from "./main";
import { newCredentials, parseRecord, ResumeRecord, validCredentials } from "./reconnect";
import { encode } from "./signal";

const DIAL_TIMEOUT = 8000;
const sleep = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

/** One other device: the link to it, and what it takes to get that link back. */
export class Peer {
  link: Connection | null = null;
  reconnecting = false;
  /** Identifies the device, also after reconnecting. Empty until it has connected. */
  id = "";
  name = "other device";
  /** The plugin it was connected from, if it was one. */
  forPlugin: string | null = null;
  private standby: Link | null = null;
  private resume: ResumeRecord | null = null;
  /** The link that the resume record came from, if it was this session. */
  private resumeOrigin: unknown = "restart";
  private dialRun = 0;

  constructor(private plugin: LanLinkPlugin, saved?: ResumeRecord) {
    const offer = parseRecord(saved)?.offer;
    if (!saved || !offer) return;
    this.resume = saved;
    this.id = offer.fingerprint;
    this.name = saved.name;
  }

  get isOpen(): boolean {
    return !!this.link?.isOpen;
  }
  get record(): ResumeRecord | null {
    return parseRecord(this.resume) ? this.resume : null;
  }

  /** Ends the connection on purpose: neither device will try to reconnect. */
  disconnect(): void {
    this.forget();
    if (this.link instanceof Link) this.link.hangUp();
    else this.link?.close();
    this.plugin.settle();
  }

  /** Closes everything, but stays able to reconnect after a restart. */
  unload(): void {
    this.dialRun++;
    this.standby?.close();
    this.link?.close();
  }

  private forget(): void {
    this.dialRun++;
    this.reconnecting = false;
    this.resume = null;
    this.standby?.close();
    this.standby = null;
    this.plugin.savePeers();
  }

  /** Dials the device until it answers or time runs out. */
  async reconnect(): Promise<void> {
    const saved = parseRecord(this.resume);
    if (!saved || this.plugin.unloaded || this.link || this.reconnecting) return;
    const { offer, record } = saved;
    const run = ++this.dialRun;
    const origin = this.resumeOrigin;
    const active = () => run === this.dialRun && !this.link;
    this.reconnecting = true;
    this.plugin.refresh();
    const deadline = Date.now() + this.plugin.reconnectFor;
    try {
      // When both apps are still open, let one side go first.
      if (origin !== "restart" && (await this.plugin.fingerprint()) > offer.fingerprint) await sleep(2500);
      while (active() && Date.now() < deadline) {
        const link = await this.plugin.makeLink(this, offer.id, origin);
        await link.dial(offer, record.credentials);
        await Promise.race([sleep(DIAL_TIMEOUT), link.ended]);
        if (this.link !== link) link.close();
      }
      if (active()) this.plugin.addLog("info", `Couldn't reach ${record.name}. If Obsidian was closed on both devices, connect with a code again.`);
    } catch (e) {
      console.error("LAN Link", e);
      if (run === this.dialRun) {
        this.forget();
        this.plugin.addLog("info", `This device can't reconnect to ${record.name} by itself. Connect with a code again.`);
      }
    } finally {
      if (run === this.dialRun) {
        this.reconnecting = false;
        this.plugin.settle();
      }
    }
  }

  /** Makes this device reachable again should `link` drop. */
  private async prepareStandby(link: Link): Promise<void> {
    const old = this.standby;
    // It may be part way through answering; opened() sorts out any overlap.
    if (old && old !== link) window.setTimeout(() => this.link !== old && old.close(), DIAL_TIMEOUT);
    this.standby = null;
    try {
      const standby = await this.plugin.makeLink(this, newCredentials().ufrag, link);
      const credentials = newCredentials();
      const offer = await standby.standBy(link.peerName, link.peerFingerprint, credentials);
      if (this.link !== link || !link.isOpen) return standby.close();
      this.standby = standby;
      link.sendStandby(encode(offer), credentials);
    } catch (e) {
      console.warn("LAN Link: reconnecting won't be available", e);
    }
  }

  /** Decides whether a link that just opened becomes the current one. */
  private async opened(link: Link): Promise<boolean> {
    const current = this.link;
    if (current && current !== link && current.isOpen) {
      if (!(current instanceof Link)) return false;
      if (link.origin !== current) {
        // Both devices dialled at once. Both keep the link hosted by the lower
        // fingerprint, so they agree without having to ask each other.
        const mine = await this.plugin.fingerprint();
        const hostedByLower = link.isHost === mine < link.peerFingerprint;
        if (link.origin !== current.origin || !hostedByLower) return false;
      }
      // Otherwise the other app restarted before we noticed the old link had died.
    }
    if (!link.isOpen) return false;
    this.link = link;
    if (current && current !== link) current.close();
    return true;
  }

  events(get: () => Connection): LinkEvents {
    const { plugin } = this;
    let wasOpen = false;
    return {
      onOpen: async () => {
        const link = get();
        if (link instanceof Link) {
          if (!(await this.opened(link))) return link.close();
          void this.prepareStandby(link);
        }
        wasOpen = true;
        const again = link instanceof Link && link.origin !== null;
        this.id = link instanceof Link ? link.peerFingerprint : link.id;
        this.name = link.peerName;
        this.reconnecting = false;
        plugin.connected(this, again);
      },
      onHello: () => {
        if (this.link !== get() || this.name === get().peerName) return;
        this.name = get().peerName;
        plugin.changed();
      },
      onStandby: (code, credentials) => {
        const link = get();
        if (this.link !== link || !(link instanceof Link) || !validCredentials(credentials)) return;
        const record: ResumeRecord = { name: link.peerName, code, credentials, savedAt: Date.now() };
        if (parseRecord(record)?.offer.fingerprint !== link.peerFingerprint) return;
        this.resumeOrigin = link;
        this.resume = record;
        plugin.savePeers();
      },
      onBye: () => {
        if (this.link !== get()) return;
        this.forget();
        get().close();
      },
      onClose: () => {
        if (this.link !== get()) return; // a spare or replaced link
        this.link = null;
        if (wasOpen) {
          const retry = !plugin.unloaded && !!this.record;
          plugin.addLog("info", retry ? `Lost the connection to ${this.name}` : `Disconnected from ${this.name}`);
          new Notice(retry ? `LAN Link lost ${this.name}. Reconnecting…` : `LAN Link disconnected from ${this.name}`);
          if (retry) void this.reconnect();
        }
        plugin.settle();
        plugin.changed();
      },
      onMessage: (text) => {
        plugin.addLog("received", plugin.open.length > 1 ? `${this.name}: ${text}` : text);
        new Notice(`${this.name}: ${text}`);
      },
      onApp: (channel, data) => plugin.host.deliver(channel, data, { id: this.id, name: this.name }),
      onPlugin: (data) => plugin.receivePlugin(data, this),
      onPluginResult: (text) => {
        plugin.addLog("info", `${this.name}: ${text}`);
        new Notice(`${this.name}: ${text}`);
      },
      hasFile: (path, size, h) => plugin.hasFile(path, size, h),
      saveFile: (path, data) => plugin.saveFile(path, data, this.name),
    };
  }
}
