import { App, Modal, Notice, Platform, Setting } from "obsidian";
import { Connection, Link, LinkEvents } from "./link";
import type LanLinkPlugin from "./main";
import { fromBase64, isLanAddress, Signal, toBase64 } from "./signal";

/**
 * A connection for a single transfer. Nothing about it is kept: both devices use a certificate made
 * for it, there is no reconnecting, and plugins don't get to see it.
 *
 * If a computer shows the code, one scan is enough. WebRTC has to know the fingerprint of the other
 * device's certificate in advance, and has no way to tell us who is calling. But a computer can also
 * open a socket of its own. Its address is in the code too, so the other device's first packets go
 * there as well. They contain the ICE user name, which that device sets to its fingerprint, and are
 * signed with the password from the code. Phones can't open sockets, so for them a reply is needed.
 */

/** Where files and plugins can be sent to. */
export interface Target {
  readonly link: Connection | null;
  readonly name: string;
}
export type Give = (to: Target) => Promise<void>;

const TIMEOUT = 20_000;

export function temporaryCertificate(): Promise<RTCCertificate> {
  return RTCPeerConnection.generateCertificate({ name: "ECDSA", namedCurve: "P-256" } as EcKeyGenParams);
}

export class Once implements Target {
  link!: Link;
  private started = false;
  private finished = false;
  private received = 0;
  private listener: Listener | null = null;

  /** `give` sends something. Without it, this device receives. */
  constructor(private plugin: LanLinkPlugin, private give: Give | null, private onOpen: () => void) {}

  get name(): string {
    return this.link.peerName;
  }

  /** Makes the code to show. */
  async offer(id: string): Promise<Signal> {
    this.link = new Link(this.events(), this.plugin.deviceName, id, await temporaryCertificate());
    const offer = await this.link.createOffer();
    this.listener = await listen(offer.ufrag, offer.pwd, (caller) => {
      void this.link.acceptAnswer({ ...caller, type: "answer", id, name: "other device", pwd: offer.pwd });
    });
    if (!this.listener) {
      if (!this.give) {
        this.link.close();
        throw new Error("This device can't receive with a single scan. Send from here by scanning, or use Show code.");
      }
      return { ...offer, once: "reply" };
    }
    return { ...offer, once: this.give ? "send" : "receive", candidates: [...this.listener.addresses, ...offer.candidates] };
  }

  /** Connects to the device that shows the code. Returns a reply to show, if one is needed. */
  async answer(offer: Signal): Promise<Signal | null> {
    const certificate = await temporaryCertificate();
    this.link = new Link(this.events(), this.plugin.deviceName, offer.id, certificate);
    if (offer.once === "reply") return this.link.acceptOffer(offer);
    try {
      await this.link.dial(offer, { ufrag: toBase64(certificate.getFingerprints()[0].value ?? ""), pwd: offer.pwd });
    } catch (e) {
      console.error("LAN Link", e);
      this.link.close();
      throw new Error("This device can't connect with a single scan. Use Show code instead.");
    }
    window.setTimeout(() => {
      if (this.started || this.finished) return;
      this.link.close();
      new Notice(`Couldn't reach ${offer.name}. Both devices need to be on the same Wi-Fi, and a code works only once.`, 8000);
    }, TIMEOUT);
    return null;
  }

  private events(): LinkEvents {
    const { plugin } = this;
    const refuse = () => {
      if (this.give) throw new Error("Nothing was asked for");
    };
    return {
      onOpen: () => this.onOpen(),
      onHello: () => {
        if (this.started) return;
        this.started = true;
        plugin.addLog("info", `Connected to ${this.name} for one transfer`);
        if (this.give) void this.give(this).finally(() => this.link.hangUp());
      },
      onBye: () => {
        this.finished = true;
        this.link.close();
      },
      onClose: () => {
        this.listener?.close();
        plugin.onceClosed(this);
        if (!this.started || this.give) return;
        const text = this.finished ? `Received everything from ${this.name}` : `Lost ${this.name} before everything arrived`;
        if (!this.finished || this.received) {
          plugin.addLog("info", text);
          new Notice(text);
        }
      },
      hasFile: async (path, size, hash) => {
        refuse();
        const same = await plugin.hasFile(path, size, hash);
        if (same) this.received++;
        return same;
      },
      saveFile: async (path, data) => {
        refuse();
        const at = await plugin.saveFile(path, data, this.name);
        this.received++;
        return at;
      },
      onPlugin: (data) => {
        if (!this.give) plugin.receivePlugin(data, { link: this.link, name: this.name });
      },
      onStandby: () => {},
      onMessage: () => {},
      onApp: () => {},
      onPluginResult: () => {},
    };
  }
}

type Caller = Pick<Signal, "ufrag" | "fingerprint" | "candidates">;
interface Listener {
  addresses: Signal["candidates"];
  close(): void;
}

/** Waits on a socket for the first device that knows the password. Null where that isn't possible. */
async function listen(ufrag: string, pwd: string, onCaller: (c: Caller) => void): Promise<Listener | null> {
  const load = (window as unknown as { require?: (name: string) => any }).require;
  if (!Platform.isDesktopApp || !load) return null;
  try {
    const interfaces = Object.values(load("os").networkInterfaces()).flat() as { address: string; family: string | number; internal: boolean }[];
    // Virtual machines and the like add networks of their own, which rarely look like a home network.
    const rank = (a: string) => ["192.168.", "10.", "172."].findIndex((start) => a.startsWith(start)) & 3;
    const addresses = interfaces
      .filter((i) => !i.internal && [4, "IPv4"].includes(i.family) && isLanAddress(i.address))
      .map((i) => i.address)
      .sort((a, b) => rank(a) - rank(b));
    if (!addresses.length) return null;
    const socket = load("dgram").createSocket("udp4");
    let open = true;
    const close = () => {
      if (open) socket.close();
      open = false;
    };
    socket.on("message", async (packet: Uint8Array, from: { address: string; port: number }) => {
      const caller = await readCaller(packet, ufrag, pwd);
      if (!caller || !open) return;
      close(); // only the first one
      onCaller({ ...caller, candidates: [{ address: from.address, port: from.port }] });
    });
    const port = await new Promise<number>((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, () => resolve(socket.address().port));
    });
    socket.on("error", close);
    // Leaves room for WebRTC's own address, without making the code hard to scan.
    return { addresses: addresses.slice(0, 3).map((address) => ({ address, port })), close };
  } catch (e) {
    console.warn("LAN Link: can't listen for a single scan", e);
    return null;
  }
}

const BINDING_REQUEST = 0x0001;
const COOKIE = 0x2112a442;
const USERNAME = 0x0006;
const MESSAGE_INTEGRITY = 0x0008;

/** Reads who sent a STUN request, if it is signed with our password. See RFC 8489. */
export async function readCaller(packet: Uint8Array, ufrag: string, pwd: string): Promise<Omit<Caller, "candidates"> | null> {
  const bytes = Uint8Array.from(packet); // a copy, as the length gets changed below
  const view = new DataView(bytes.buffer);
  if (bytes.length < 20 || view.getUint16(0) !== BINDING_REQUEST || view.getUint32(4) !== COOKIE) return null;
  let name = "";
  for (let at = 20; at + 4 <= bytes.length; ) {
    const type = view.getUint16(at);
    const length = view.getUint16(at + 2);
    const value = bytes.subarray(at + 4, at + 4 + length);
    if (value.length < length) return null;
    if (type === USERNAME) name = new TextDecoder().decode(value);
    if (type === MESSAGE_INTEGRITY) {
      // Signed as if the message ended here.
      view.setUint16(2, at + 24 - 20);
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pwd), { name: "HMAC", hash: "SHA-1" }, false, ["verify"]);
      if (!(await crypto.subtle.verify("HMAC", key, value, bytes.subarray(0, at)))) return null;
      const [ours, theirs] = name.split(":");
      if (ours !== ufrag || !/^[\w+/]{43}$/.test(theirs ?? "")) return null;
      return { ufrag: theirs, fingerprint: fromBase64(theirs) };
    }
    at += 4 + length + ((4 - (length % 4)) % 4);
  }
  return null;
}

/** Asks what to send in a single transfer. */
export class OnceModal extends Modal {
  constructor(app: App, private title: string, private choices: { name: string; run: () => void }[]) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(this.title);
    const list = this.contentEl.createDiv({ cls: "lan-link-list" });
    for (const { name, run } of this.choices) {
      list.createEl("button", { text: name }).addEventListener("click", () => {
        this.close();
        run();
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** A code can also come from a link on a web page, so ask before connecting. */
export class ReceiveModal extends Modal {
  constructor(app: App, private from: string, private onYes: () => void) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(`Receive from ${this.from}?`);
    this.contentEl.createEl("p", { text: "This connects to the device that shows the code, for one transfer. Nothing in your vault is overwritten." });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) =>
        b.setButtonText("Receive").setCta().onClick(() => {
          this.close();
          this.onYes();
        })
      );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
