import type { TFile } from "obsidian";
import type { SendResult } from "./link";
import type LanLinkPlugin from "./main";
import { dbGet, dbPut } from "./reconnect";
import { Engine } from "./sync/engine";
import type { LanLinkSync, SyncOptions } from "./sync/types";

/** What other plugins get from `app.plugins.plugins["lan-link"].api`. */
export interface LanLinkApi {
  readonly version: 1;
  readonly connected: boolean;
  readonly peerName: string | null;
  /** True while connected to the built-in demo device, which echoes everything back. */
  readonly isDemo: boolean;
  /** Every connected device. The properties above are about the one chosen in LAN Link. Since 0.4.0. */
  readonly peers: LanLinkPeer[];
  /** Opens the LAN Link panel so the user can connect. */
  open(): void;
  /** A private lane to the same plugin on the other device. Use your plugin id. */
  channel(id: string): LanLinkChannel;
  /**
   * Keeps the data of a plugin the same on several devices. Use your plugin id, or start with it if you need more than
   * one. See docs/sync.md. Since 1.0.0.
   */
  sync<U>(id: string, options: SyncOptions<U>): LanLinkSync<U>;
  /** Sends a vault file. Never overwrites anything on the other device. */
  sendFile(file: TFile): Promise<SendResult>;
}

/** Another device. The id stays the same when it reconnects. */
export interface LanLinkPeer {
  readonly id: string;
  readonly name: string;
}

export interface LanLinkChannel {
  /**
   * Sends any JSON value up to 60 KB. Throws if not connected.
   * Goes to the device with the id `to`, or else to the one chosen in LAN Link.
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
type PeersCb = (peers: LanLinkPeer[]) => void;
type StatusCb = (connected: boolean, peerName: string | null) => void;

export class ApiHost {
  private messageCbs = new Map<string, Set<MessageCb>>();
  private statusCbs = new Set<StatusCb>();
  private peersCbs = new Set<PeersCb>();
  private engines = new Map<string, { close(): void }>();
  readonly api: LanLinkApi;

  constructor(plugin: LanLinkPlugin, private memory: { get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<unknown> } = { get: dbGet, put: dbPut }) {
    const host = this;
    const live = () => (plugin.link?.isOpen ? plugin.link : null);
    const need = (to?: string) => {
      const link = to === undefined ? live() : plugin.open.find((p) => p.id === to)?.link;
      if (!link) throw new Error("LAN Link is not connected");
      return link;
    };
    this.api = {
      version: 1,
      get connected() {
        return !!live();
      },
      get peerName() {
        return live()?.peerName ?? null;
      },
      get isDemo() {
        return live()?.isDemo ?? false;
      },
      get peers() {
        return plugin.open.map(({ id, name }) => ({ id, name }));
      },
      open: () => void plugin.openView(),
      sendFile: async (file) => need().sendFile({ path: file.path, data: await plugin.app.vault.readBinary(file) }),
      sync<U>(id: string, options: SyncOptions<U>) {
        if (!id) throw new Error("LAN Link: syncing needs an id");
        host.engines.get(id)?.close();
        const channel = host.api.channel(`sync ${id}`);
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
        return {
          send: (data, to) => need(to).sendApp(id, data),
          onMessage(cb) {
            const set = host.messageCbs.get(id) ?? new Set<MessageCb>();
            host.messageCbs.set(id, set.add(cb));
            return () => void set.delete(cb);
          },
          onPeers(cb) {
            host.peersCbs.add(cb);
            safely(() => cb(host.api.peers));
            return () => void host.peersCbs.delete(cb);
          },
          onStatus(cb) {
            host.statusCbs.add(cb);
            safely(() => cb(!!live(), live()?.peerName ?? null));
            return () => void host.statusCbs.delete(cb);
          },
        };
      },
    };
  }

  deliver(id: string, data: unknown, from: LanLinkPeer): void {
    this.messageCbs.get(id)?.forEach((cb) => safely(() => cb(data, from)));
  }

  statusChanged(): void {
    this.statusCbs.forEach((cb) => safely(() => cb(this.api.connected, this.api.peerName)));
    this.peersCbs.forEach((cb) => safely(() => cb(this.api.peers)));
  }

  clear(): void {
    [...this.engines.values()].forEach((e) => e.close());
    this.messageCbs.clear();
    this.statusCbs.clear();
    this.peersCbs.clear();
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
