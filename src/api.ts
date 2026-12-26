import type { TFile } from "obsidian";
import type { SendResult } from "./link";
import type LanLinkPlugin from "./main";

/** What other plugins get from `app.plugins.plugins["lan-link"].api`. */
export interface LanLinkApi {
  readonly version: 1;
  readonly connected: boolean;
  readonly peerName: string | null;
  /** True while connected to the built-in demo device, which echoes everything back. */
  readonly isDemo: boolean;
  /** Opens the LAN Link panel so the user can connect. */
  open(): void;
  /** A private lane to the same plugin on the other device. Use your plugin id. */
  channel(id: string): LanLinkChannel;
  /** Sends a vault file. Never overwrites anything on the other device. */
  sendFile(file: TFile): Promise<SendResult>;
}

export interface LanLinkChannel {
  /** Sends any JSON value up to 60 KB. Throws if not connected. */
  send(data: unknown): void;
  /** Both return a function that unsubscribes; pass it to `this.register()`. */
  onMessage(cb: (data: unknown) => void): () => void;
  /** Called straight away with the current state, then on every change. */
  onStatus(cb: (connected: boolean, peerName: string | null) => void): () => void;
}

type MessageCb = (data: unknown) => void;
type StatusCb = (connected: boolean, peerName: string | null) => void;

export class ApiHost {
  private messageCbs = new Map<string, Set<MessageCb>>();
  private statusCbs = new Set<StatusCb>();
  readonly api: LanLinkApi;

  constructor(plugin: LanLinkPlugin) {
    const host = this;
    const live = () => (plugin.link?.isOpen ? plugin.link : null);
    const need = () => {
      const link = live();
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
      open: () => void plugin.openView(),
      sendFile: async (file) => need().sendFile({ path: file.path, data: await plugin.app.vault.readBinary(file) }),
      channel(id) {
        if (!id) throw new Error("LAN Link: a channel needs an id");
        return {
          send: (data) => need().sendApp(id, data),
          onMessage(cb) {
            const set = host.messageCbs.get(id) ?? new Set<MessageCb>();
            host.messageCbs.set(id, set.add(cb));
            return () => void set.delete(cb);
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

  deliver(id: string, data: unknown): void {
    this.messageCbs.get(id)?.forEach((cb) => safely(() => cb(data)));
  }

  statusChanged(): void {
    this.statusCbs.forEach((cb) => safely(() => cb(this.api.connected, this.api.peerName)));
  }

  clear(): void {
    this.messageCbs.clear();
    this.statusCbs.clear();
  }
}

/** One plugin's broken listener must not break the link or other plugins. */
function safely(run: () => void): void {
  try {
    run();
  } catch (e) {
    console.error("LAN Link: a plugin's listener failed", e);
  }
}
