import { cleanName, fromSdp, Signal, toSdp } from "./signal";

const CHUNK = 16 * 1024;
const HIGH_WATER = 1024 * 1024;
const MAX_FILE = 200 * 1024 * 1024;

export interface OutgoingFile {
  path: string;
  data: ArrayBuffer;
  /** A packed plugin (see plugins.ts) for the other device to ask its user about, not a vault file. */
  plugin?: boolean;
}
export type SendResult = { status: "saved"; path: string } | { status: "same" };

/** What the rest of the plugin needs from a link, real or demo. */
export interface Connection {
  readonly id: string;
  readonly peerName: string;
  readonly isOpen: boolean;
  readonly isDemo: boolean;
  sendMessage(text: string): void;
  sendApp(channel: string, data: unknown): void;
  sendFile(file: OutgoingFile): Promise<SendResult>;
  close(): void;
}

export interface Credentials {
  ufrag: string;
  pwd: string;
}

export interface LinkEvents {
  /** The other device is ready to be dialled again if this link drops. */
  onStandby(code: string, credentials: Credentials): void;
  /** The other person chose to disconnect, so don't try to reconnect. */
  onBye(): void;
  onOpen(): void;
  /** The other device said what it is called. */
  onHello(): void;
  onClose(): void;
  onMessage(text: string): void;
  /** Data from another plugin on the other device. */
  onApp(channel: string, data: unknown): void;
  /** True when we already hold an identical file at that path. Throws to refuse the file. */
  hasFile(path: string, size: number, hash: string): Promise<boolean>;
  /** The other device offers a plugin. Nobody has agreed to it yet. */
  onPlugin(data: ArrayBuffer): void;
  /** What became of a plugin sent from here. */
  onPluginResult(text: string): void;
  /** Returns the path the file was actually saved at. */
  saveFile(path: string, data: ArrayBuffer): Promise<string>;
}

type Control =
  | { t: "hello"; name: string }
  | { t: "msg"; text: string }
  | { t: "standby"; code: string; credentials: Credentials }
  | { t: "bye" }
  | { t: "app"; ch: string; data: unknown }
  | { t: "file"; id: number; path: string; size: number; hash: string; plugin?: boolean }
  | { t: "plugin-result"; text: string }
  | { t: "want"; id: number }
  | { t: "same"; id: number }
  | { t: "saved"; id: number; path: string }
  | { t: "error"; id: number; reason: string };

/** One direct connection to one other device. */
export class Link implements Connection {
  readonly isDemo = false;
  peerName = "other device";
  peerFingerprint = "";
  /** Set on links made by reconnecting; see LanLinkPlugin.opened. */
  origin: unknown = null;
  isHost = false;
  /** Resolves when this link closes. */
  readonly ended: Promise<void>;
  private markEnded!: () => void;
  private pc: RTCPeerConnection;
  private channel: RTCDataChannel | null = null;
  private opened = false;
  private closed = false;
  private incoming: { id: number; path: string; plugin: boolean; buf: Uint8Array; got: number } | null = null;
  /** Control messages are handled strictly in order, even though saving is async. */
  private inbox: Promise<void> = Promise.resolve();
  private outbox: Promise<unknown> = Promise.resolve();
  private nextId = 1;
  private pending = new Map<number, { onReply: (m: Control) => void; fail: (e: Error) => void }>();

  constructor(private events: LinkEvents, private myName: string, readonly id: string, certificate: RTCCertificate) {
    this.ended = new Promise((r) => (this.markEnded = r));
    // No ICE servers: nothing outside the local network is ever contacted.
    this.pc = new RTCPeerConnection({ iceServers: [], certificates: [certificate] });
    this.pc.addEventListener("connectionstatechange", () => {
      // Before the first open, "failed" only means the other person is still
      // scanning. The connection recovers when their first packet arrives.
      if (this.opened && ["failed", "closed"].includes(this.pc.connectionState)) this.close();
    });
    this.pc.addEventListener("datachannel", (e) => this.attach(e.channel));
  }

  get isOpen(): boolean {
    return this.opened && !this.closed;
  }

  async createOffer(): Promise<Signal> {
    this.attach(this.pc.createDataChannel("lan-link"));
    await this.pc.setLocalDescription(await this.pc.createOffer());
    return this.localSignal("offer");
  }

  async acceptOffer(offer: Signal): Promise<Signal> {
    this.peerName = offer.name;
    this.peerFingerprint = offer.fingerprint;
    await this.pc.setRemoteDescription({ type: "offer", sdp: toSdp(offer) });
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    return this.localSignal("answer");
  }

  async acceptAnswer(answer: Signal): Promise<void> {
    if (this.pc.signalingState !== "have-local-offer") return; // scanned twice
    this.peerName = answer.name;
    this.peerFingerprint = answer.fingerprint;
    await this.pc.setRemoteDescription({ type: "answer", sdp: toSdp(answer) });
  }

  /** Waits for one known device to dial in, however long that takes. */
  async standBy(peerName: string, fingerprint: string, credentials: Credentials): Promise<Signal> {
    this.isHost = true;
    const offer = await this.createOffer();
    // We don't know where it will dial from, so there are no candidates to list.
    await this.acceptAnswer({ type: "answer", id: this.id, name: peerName, fingerprint, ...credentials, candidates: [] });
    return offer;
  }

  /** Dials a device that is standing by. Throws if this browser forbids it. */
  async dial(offer: Signal, credentials: Credentials): Promise<void> {
    this.peerName = offer.name;
    this.peerFingerprint = offer.fingerprint;
    await this.pc.setRemoteDescription({ type: "offer", sdp: toSdp(offer) });
    const answer = await this.pc.createAnswer();
    // The other side can't be told what we picked, so use what was agreed earlier.
    // Chrome plans to forbid this edit, in which case pairing again is the only way.
    const sdp = (answer.sdp ?? "")
      .replace(/^a=ice-ufrag:.*$/m, `a=ice-ufrag:${credentials.ufrag}`)
      .replace(/^a=ice-pwd:.*$/m, `a=ice-pwd:${credentials.pwd}`);
    await this.pc.setLocalDescription({ type: "answer", sdp });
  }

  sendStandby(code: string, credentials: Credentials): void {
    this.send({ t: "standby", code, credentials });
  }

  /** Closes for good, telling the other device not to reconnect. */
  hangUp(): void {
    if (this.isOpen) {
      this.send({ t: "bye" });
      // Closing at once would drop the message.
      const { pc, channel } = this;
      this.finish();
      setTimeout(() => {
        channel?.close();
        pc.close();
      }, 300);
    } else this.close();
  }

  sendMessage(text: string): void {
    this.send({ t: "msg", text });
  }

  sendApp(channel: string, data: unknown): void {
    const raw = appMessage(channel, data);
    if (this.channel?.readyState !== "open") throw new Error("Not connected");
    this.channel.send(raw);
  }

  sendPluginResult(text: string): void {
    this.send({ t: "plugin-result", text });
  }

  /** Files go one at a time; calls made meanwhile wait their turn. */
  sendFile(file: OutgoingFile): Promise<SendResult> {
    const run = this.outbox.then(() => this.transfer(file));
    this.outbox = run.catch(() => undefined);
    return run;
  }

  close(): void {
    if (this.closed) return;
    this.channel?.close();
    this.pc.close();
    this.finish();
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.incoming = null;
    for (const p of this.pending.values()) p.fail(new Error("The connection was lost"));
    this.pending.clear();
    this.markEnded();
    this.events.onClose();
  }

  private async localSignal(type: Signal["type"]): Promise<Signal> {
    await new Promise<void>((resolve) => {
      if (this.pc.iceGatheringState === "complete") return resolve();
      const timer = setTimeout(resolve, 3000);
      this.pc.addEventListener("icegatheringstatechange", () => {
        if (this.pc.iceGatheringState !== "complete") return;
        clearTimeout(timer);
        resolve();
      });
    });
    return fromSdp(type, this.pc.localDescription?.sdp ?? "", this.id, this.myName);
  }

  private attach(channel: RTCDataChannel): void {
    this.channel = channel;
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = HIGH_WATER / 4;
    const open = () => {
      if (this.opened || this.closed) return;
      this.opened = true;
      this.send({ t: "hello", name: this.myName });
      this.events.onOpen();
    };
    channel.addEventListener("open", open);
    channel.addEventListener("close", () => this.close());
    channel.addEventListener("message", (e) => {
      this.inbox = this.inbox.then(() => this.receive(e.data)).catch((err) => console.error("LAN Link", err));
    });
    if (channel.readyState === "open") open();
  }

  private send(m: Control): void {
    if (this.channel?.readyState !== "open") throw new Error("Not connected");
    this.channel.send(JSON.stringify(m));
  }

  private async transfer({ path, data, plugin }: OutgoingFile): Promise<SendResult> {
    if (data.byteLength > MAX_FILE) throw new Error("File is larger than 200 MB");
    const id = this.nextId++;
    const reply = () =>
      new Promise<Control>((onReply, fail) => {
        if (!this.isOpen) return fail(new Error("The connection was lost"));
        this.pending.set(id, { onReply, fail });
      });
    try {
      let answer = reply();
      // Registered above first, so a fast reply can't be missed.
      this.send({ t: "file", id, path, size: data.byteLength, hash: hash(data), plugin });
      const first = await answer;
      if (first.t === "same") return { status: "same" };
      if (first.t === "error") throw new Error(first.reason);
      answer = reply();
      answer.catch(() => undefined); // awaited below, after the chunks
      for (let at = 0; at < data.byteLength; at += CHUNK) {
        await this.drain();
        if (this.channel?.readyState !== "open") throw new Error("The connection was lost");
        this.channel.send(data.slice(at, at + CHUNK));
      }
      const last = await answer;
      if (last.t === "saved") return { status: "saved", path: last.path };
      throw new Error(last.t === "error" ? last.reason : "Unexpected reply");
    } finally {
      this.pending.delete(id);
    }
  }

  private async drain(): Promise<void> {
    const ch = this.channel;
    if (!ch || ch.bufferedAmount < HIGH_WATER) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        ch.removeEventListener("bufferedamountlow", done);
        ch.removeEventListener("close", done);
        resolve();
      };
      ch.addEventListener("bufferedamountlow", done);
      ch.addEventListener("close", done);
    });
  }

  private async receive(raw: string | ArrayBuffer): Promise<void> {
    if (this.closed) return;
    if (typeof raw !== "string") return this.receiveChunk(new Uint8Array(raw));
    const m = JSON.parse(raw) as Control;
    switch (m.t) {
      case "hello":
        this.peerName = cleanName(String(m.name));
        this.events.onHello();
        return;
      case "msg":
        this.events.onMessage(String(m.text));
        return;
      case "standby":
        this.events.onStandby(String(m.code), m.credentials);
        return;
      case "bye":
        this.events.onBye();
        return;
      case "app":
        this.events.onApp(String(m.ch), m.data);
        return;
      case "plugin-result":
        this.events.onPluginResult(String(m.text).slice(0, 300));
        return;
      case "file":
        return this.offerReceived(m);
      default:
        this.pending.get(m.id)?.onReply(m);
    }
  }

  private async offerReceived(m: Extract<Control, { t: "file" }>): Promise<void> {
    try {
      if (!Number.isInteger(m.size) || m.size < 0 || m.size > MAX_FILE) throw new Error("File is too large");
      const plugin = m.plugin === true;
      if (!plugin && (await this.events.hasFile(m.path, m.size, m.hash))) return this.send({ t: "same", id: m.id });
      this.incoming = { id: m.id, path: m.path, plugin, buf: new Uint8Array(m.size), got: 0 };
      this.send({ t: "want", id: m.id });
      if (m.size === 0) await this.finishFile();
    } catch (e) {
      this.incoming = null;
      this.send({ t: "error", id: m.id, reason: (e as Error).message });
    }
  }

  private async receiveChunk(chunk: Uint8Array): Promise<void> {
    const f = this.incoming;
    if (!f || f.got + chunk.length > f.buf.length) return;
    f.buf.set(chunk, f.got);
    f.got += chunk.length;
    if (f.got === f.buf.length) await this.finishFile();
  }

  private async finishFile(): Promise<void> {
    const f = this.incoming;
    if (!f) return;
    this.incoming = null;
    try {
      const data = f.buf.buffer as ArrayBuffer;
      let { path } = f;
      // Not awaited: messages and files must keep flowing while the user decides.
      if (f.plugin) this.events.onPlugin(data);
      else path = await this.events.saveFile(path, data);
      this.send({ t: "saved", id: f.id, path });
    } catch (e) {
      this.send({ t: "error", id: f.id, reason: (e as Error).message });
    }
  }
}

/** Large messages are not portable between phones, so refuse them up front. */
export function appMessage(ch: string, data: unknown): string {
  if (data === undefined) throw new Error("LAN Link: nothing to send");
  const raw = JSON.stringify({ t: "app", ch, data });
  if (new TextEncoder().encode(raw).length > 60 * 1024) {
    throw new Error("LAN Link: message is over 60 KB. Split it up or send a file.");
  }
  return raw;
}

/** cyrb53: a quick 53-bit checksum, used only to skip files both sides already have. */
export function hash(data: ArrayBuffer): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (const x of new Uint8Array(data)) {
    a = Math.imul(a ^ x, 2654435761);
    b = Math.imul(b ^ x, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}
