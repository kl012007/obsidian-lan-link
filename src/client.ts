import type { App, Plugin } from "obsidian";
import type { Key, LanLinkSync, SyncOptions } from "./sync/types";

export type * from "./sync/types";

/** The part of LAN Link that this needs. */
interface Api {
  version: number;
  open(): void;
  /** Since 1.1.0. */
  connect?(id: string): void;
  sync?<U>(id: string, options: SyncOptions<U>): LanLinkSync<U>;
}
interface Plugins {
  plugins: Record<string, { api?: Api } | undefined>;
  manifests: Record<string, unknown>;
}

const LINK = "lan-link";

/**
 * For plugins that sync with LAN Link. This is bundled with the plugin: it finds LAN Link, also if that is turned on,
 * off or updated later, and remembers what was deleted here while it isn't there.
 */
export class LanLinkClient<U = unknown> {
  /** Null while LAN Link isn't there. */
  sync: LanLinkSync<U> | null = null;
  private api: Api | null = null;
  private stopped = true;
  private registered = false;
  private timer: number | undefined;

  constructor(private plugin: Plugin, private id: string, private options: SyncOptions<U>) {}

  /** Call it once the data can be read, and again after `stop`. */
  start(): this {
    this.stopped = false;
    this.attach();
    if (this.registered) return this;
    this.registered = true;
    const { app } = this.plugin;
    this.plugin.registerEvent(app.workspace.on("lan-link:ready" as "quit", () => this.attach()));
    // LAN Link can be turned off or updated at any time, and says nothing then.
    this.plugin.registerInterval(window.setInterval(() => !this.stopped && this.find() !== this.api && this.attach(), 2000));
    this.plugin.register(() => this.stop());
    return this;
  }
  /** Nothing is synced until `start`, for example while files are moved. What is reported in the meantime isn't lost. */
  stop(): void {
    this.stopped = true;
    window.clearTimeout(this.timer);
    this.sync?.close();
    this.sync = this.api = null;
  }

  /** LAN Link says nothing when it is turned off, and what it gets after that is lost. */
  private get live(): LanLinkSync<U> | null {
    return this.sync && this.find() === this.api ? this.sync : null;
  }
  private get plugins(): Plugins {
    return (this.plugin.app as App & { plugins: Plugins }).plugins;
  }
  private find(): Api | null {
    return this.plugins.plugins[LINK]?.api ?? null;
  }
  private attach(): void {
    if (this.stopped) return;
    const api = this.find();
    if (api === this.api && (this.sync || !api)) return;
    this.sync?.close();
    this.sync = null;
    this.api = api;
    if (api?.version === 1 && api.sync) {
      const sync = (this.sync = api.sync(this.id, this.options));
      const late = this.late;
      for (const [what, ...keys] of late) {
        if (what === "deleted") sync.deleted(keys);
        else if (what === "moved") sync.moved(keys[0], keys[1]);
        else sync.left(keys[0]);
      }
      if (late.length) void sync.ready.then(() => this.sync === sync && this.plugin.app.saveLocalStorage(this.lateKey, null));
    }
    this.options.changed?.();
  }

  /**
   * Whether LAN Link can be used, also before `start`. missing: it isn't installed. off: it is, but isn't turned on.
   * old: it has to be updated to 1.0.0 or newer.
   */
  get state(): "missing" | "off" | "old" | "ready" {
    const api = this.find();
    if (api) return api.version === 1 && api.sync ? "ready" : "old";
    return this.plugins.manifests?.[LINK] ? "off" : "missing";
  }
  /** Lets the user connect a device for this plugin. Before LAN Link 1.1.0, every plugin can use what is connected. */
  open(): void {
    const api = this.find();
    if (api?.connect) api.connect(this.plugin.manifest.id);
    else api?.open();
  }

  /** Something changed here. Waits until nothing did for a moment. */
  touch(wait = 1200): void {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.sync?.touch(), wait);
  }
  deleted(keys: Key | Key[]): void {
    if (this.live) this.live.deleted(keys);
    else this.remember(["deleted", ...[keys].flat()]);
    this.touch();
  }
  moved(from: Key, to: Key): void {
    if (this.live) this.live.moved(from, to);
    else this.remember(["moved", from, to]);
    this.touch();
  }
  left(key: Key): void {
    if (this.live) this.live.left(key);
    else this.remember(["left", key]);
    this.touch();
  }

  // What happened while LAN Link wasn't there

  private get lateKey(): string {
    return `${this.id}-lan-link`;
  }
  private get late(): [string, ...Key[]][] {
    const saved = this.plugin.app.loadLocalStorage(this.lateKey) as unknown;
    return Array.isArray(saved) ? (saved as [string, ...Key[]][]) : [];
  }
  private remember(what: [string, ...Key[]]): void {
    this.plugin.app.saveLocalStorage(this.lateKey, [...this.late, what].slice(-2000));
  }
}
