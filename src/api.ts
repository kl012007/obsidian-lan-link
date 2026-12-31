import type { TFile } from "obsidian";
import { ownerOf } from "./access";
import type { SendResult } from "./link";
import type LanLinkPlugin from "./main";
import type { Peer } from "./peer";
import { dbGet, dbPut } from "./reconnect";
import { Engine } from "./sync/engine";
import type { LanLinkSync, SyncOptions } from "./sync/types";

/** What other plugins get from `app.plugins.plugins["lan-link"].api`. */
export interface LanLinkApi {
  readonly version: 1;
  /**
   * These four are only about devices that every plugin may use, as they don't know who asks. The channel has the same
   * for the devices that your plugin may use.
   */
  readonly connected: boolean;
  readonly peerName: string | null;
  /** True while connected to the built-in demo device, which echoes everything back. */
  readonly isDemo: boolean;
  /** The properties above are about the one chosen in LAN Link. Since 0.4.0. */
  readonly peers: LanLinkPeer[];
  /** Opens the LAN Link panel so the user can connect. */
  open(): void;
  /** Lets the user connect a device for your plugin, or allow it one that is connected. Use your plugin id. Since 1.1.0. */
  connect(id: string): void;
  /** A private lane to the same plugin on the other device. Use your plugin id. */
  channel(id: string): LanLinkChannel;
  /**
   * Keeps the data of a plugin the same on several devices. Use your plugin id, or start with it if you need more than
   * one. See docs/sync.md. Since 1.0.0.
   */
  sync<U>(id: string, options: SyncOptions<U>): LanLinkSync<U>;
  /** Sends a vault file, to a device that every plugin may use. Better use the one of the channel. */
  sendFile(file: TFile): Promise<SendResult>;
}

/** Another device. The id stays the same when it reconnects. */
export interface LanLinkPeer {
  readonly id: string;
  readonly name: string;
}

export interface LanLinkChannel {
  /** The connected devices that your plugin may use. Since 1.1.0. */
  readonly peers: LanLinkPeer[];
  /** Sends a vault file. Never overwrites anything on the other device. Since 1.1.0. */
  sendFile(file: TFile, to?: string): Promise<SendResult>;
  /**
   * Sends any JSON value up to 60 KB. Throws if not connected.
   * Goes to the device with the id `to`, or else to the one chosen in LAN Link, if your plugin may use it.
   */
  send(data: unknown, to?: string): void;
  /** All three return a function that unsubscribes; pass it to `this.register()`. */
  onMessage(cb: (data: unknown, from: LanLinkPeer) => void): () => void;
  /** Called straight away with the connected devices, then whenever one comes or goes. Since 0.4.0. */
  onPeers(cb: (peers: LanLinkPeer[]) => void): () => void;
  /** Called straight away with the current state, then on every change. */
  onStatus(cb: (connected: boolean, peerName: string | null) => void): () => void;
}

type MessageCb = (data: unknown, from: LanLinkPeer) => void;

export class ApiHost {
  private messageCbs = new Map<string, Set<MessageCb>>();
  /** Each tells one listener how things are for its plugin. */
  private tellCbs = new Set<() => void>();
  /** The plugins that use LAN Link. */
  readonly users = new Set<string>();
  private engines = new Map<string, { close(): void }>();
  readonly api: LanLinkApi;
  /** The channel `id` for the plugin that `by` belongs to. */
  private channel: (id: string, by: string) => LanLinkChannel;

  constructor(private plugin: LanLinkPlugin, private memory: { get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<unknown> } = { get: dbGet, put: dbPut }) {
    const host = this;
    const open = (user: string | null) => plugin.open.filter((p) => plugin.mayUse(p, user));
    /** The chosen device, or another one if the plugin may not use that. */
    const live = (user: string | null): Peer | undefined => {
      const all = open(user);
      return all.find((p) => p === plugin.current) ?? all[0];
    };
    const need = (user: string | null, to?: string) => {
      const link = (to === undefined ? live(user) : open(user).find((p) => p.id === to))?.link;
      if (!link) throw new Error("LAN Link is not connected");
      return link;
    };
    const peers = (user: string | null) => open(user).map(({ id, name }) => ({ id, name }));
    const send = async (user: string | null, file: TFile, to?: string) => {
      need(user, to); // before reading, which can take a while
      const data = await plugin.app.vault.readBinary(file);
      return need(user, to).sendFile({ path: file.path, data });
    };
    /** Calls back now and whenever something changes. */
    const tell = (run: () => void) => {
      host.tellCbs.add(run);
      safely(run);
      return () => void host.tellCbs.delete(run);
    };
    this.api = {
      version: 1,
      get connected() {
        return !!live(null);
      },
      get peerName() {
        return live(null)?.name ?? null;
      },
      get isDemo() {
        return live(null)?.link?.isDemo ?? false;
      },
      get peers() {
        return peers(null);
      },
      open: () => void plugin.openView(),
      connect: (id) => plugin.connectFor(host.owner(id)),
      sendFile: (file) => send(null, file),
      sync<U>(id: string, options: SyncOptions<U>) {
        if (!id) throw new Error("LAN Link: syncing needs an id");
        host.engines.get(id)?.close();
        const channel = host.channel(`sync ${id}`, id);
        // Kept by LAN Link, as it can be more than a plugin may store on a phone. All vaults on a device share one database.
        const key = () => `sync:${plugin.vaultId}:${id}`;
        const engine = new Engine<U>(options, { send: (m, to) => channel.send(m, to), load: () => host.memory.get(key()), save: (m) => void host.memory.put(key(), plain(m)).catch((e) => console.error("LAN Link: couldn't save what was synced", e)) });
        const stops = [
          channel.onMessage((data, from) => engine.receive(data, from)),
          // From before the plugin used this.
          host.api.channel(id).onMessage((_, from) => engine.isOld(from.id)),
          channel.onPeers((peers) => engine.setPeers(peers.filter((p) => p.id !== "demo"))),
        ];
        const close = engine.close.bind(engine);
        engine.close = () => {
          stops.forEach((stop) => stop());
          if (host.engines.get(id) === engine) host.engines.delete(id);
          close();
        };
        host.engines.set(id, engine);
        return engine;
      },
      channel(id) {
        if (!id) throw new Error("LAN Link: a channel needs an id");
        return host.channel(id, id);
      },
    };
    this.channel = (id, by) => {
      const user = host.owner(by);
      if (!host.users.has(user)) {
        host.users.add(user);
        plugin.refresh();
      }
      return {
        get peers() {
          return peers(user);
        },
        send: (data, to) => need(user, to).sendApp(id, data),
        sendFile: (file, to) => send(user, file, to),
        onMessage(cb) {
          const set = host.messageCbs.get(id) ?? new Set<MessageCb>();
          host.messageCbs.set(id, set.add(cb));
          return () => void set.delete(cb);
        },
        onPeers: (cb) => tell(() => cb(peers(user))),
        onStatus: (cb) => tell(() => cb(!!live(user), live(user)?.name ?? null)),
      };
    };
  }

  owner(id: string): string {
    return ownerOf(id, this.plugin.pluginIds);
  }

  deliver(id: string, data: unknown, { id: from, name }: LanLinkPeer): void {
    const peer = this.plugin.open.find((p) => p.id === from);
    if (!peer || !this.plugin.mayUse(peer, this.owner(id.replace(/^sync /, "")))) return;
    this.messageCbs.get(id)?.forEach((cb) => safely(() => cb(data, { id: from, name })));
  }

  statusChanged(): void {
    this.tellCbs.forEach(safely);
  }

  clear(): void {
    [...this.engines.values()].forEach((e) => e.close());
    this.messageCbs.clear();
    this.tellCbs.clear();
  }
}

/** Without anything that a database can't store. */
const plain = (x: unknown): unknown => JSON.parse(JSON.stringify(x));

/** One plugin's broken listener must not break the link or other plugins. */
function safely(run: () => void): void {
  try {
    run();
  } catch (e) {
    console.error("LAN Link: a plugin's listener failed", e);
  }
}
