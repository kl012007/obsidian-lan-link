import { gunzipSync, gzipSync, strFromU8, strToU8 } from "fflate";

export type Send = (message: unknown, to: string) => void;
/** A channel takes up to 60 KB at once. The text is base64, so each character is one byte. */
const PART = 45_000;
const MOST_PARTS = 4000;
const LARGEST = 150_000_000;
/** This many parts are on their way at a time, so that a long transfer doesn't fill up the connection. */
const WINDOW = 6;
/** Shorter ones are sent as they are. Packing them takes time and saves nothing. */
const SHORT = 500;
/** Unfinished transfers from one device. */
const MOST_OPEN = 20;

interface Outgoing {
  to: string;
  kind: string;
  parts: string[];
  next: number;
  got: Set<number>;
  done: (ok: boolean) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}
interface Incoming {
  parts: string[];
  have: number;
  count: number;
  kind: string;
}

function toBase64(data: Uint8Array): string {
  let out = "";
  for (let i = 0; i < data.length; i += 0x8000) out += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return btoa(out);
}

function unpack(data: string): string {
  if (!data.startsWith("H")) return data;
  const packed = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  // The last four bytes say how large it will be.
  if (packed.length < 18 || new DataView(packed.buffer).getUint32(packed.length - 4, true) > LARGEST) throw new Error("Too large");
  return strFromU8(gunzipSync(packed));
}

/** Sends JSON of any size, in parts. Everything that isn't finished when the connection drops is forgotten. */
export class Wire {
  private out = new Map<string, Outgoing>();
  private incoming = new Map<string, Incoming>();
  /** Finished a moment ago, so that a part that arrives twice doesn't start it again. */
  private finished = new Set<string>();

  constructor(
    private send: Send,
    private receive: (kind: string, data: unknown, from: string) => void,
    private accepts: (kind: string, from: string) => boolean,
    /** Something is still moving, in either direction. */
    private moving: (kind: string, peer: string) => void = () => {},
    private patience = 20_000
  ) {}

  /** Resolves to whether all of it arrived. */
  transfer(to: string, kind: string, data: unknown): Promise<boolean> {
    const text = JSON.stringify(data ?? null);
    // JSON never starts like a packed text, with H.
    const packed = text.length < SHORT ? text : toBase64(gzipSync(strToU8(text)));
    const parts: string[] = [];
    for (let i = 0; i < packed.length; i += PART) parts.push(packed.slice(i, i + PART));
    if (parts.length > MOST_PARTS) return Promise.reject(new Error("This is too large to send."));
    const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
    return new Promise((done) => {
      const o: Outgoing = { to, kind, parts, next: 0, got: new Set(), done, timer: undefined };
      this.out.set(id, o);
      this.wait(id, o);
      for (let i = 0; i < WINDOW; i++) this.sendNext(id, o);
    });
  }

  private wait(id: string, o: Outgoing): void {
    clearTimeout(o.timer);
    o.timer = setTimeout(() => this.end(id, false), this.patience);
  }
  private end(id: string, ok: boolean): void {
    const o = this.out.get(id);
    if (!o) return;
    clearTimeout(o.timer);
    this.out.delete(id);
    o.done(ok);
  }
  private sendNext(id: string, o: Outgoing): void {
    if (o.next >= o.parts.length || !this.out.has(id)) return;
    const part = o.next++;
    try {
      this.send({ v: 1, type: "part", id, kind: o.kind, part: part + 1, parts: o.parts.length, data: o.parts[part] }, o.to);
    } catch {
      this.end(id, false);
    }
  }

  /** Gives back whether the message was for the transfers. */
  message(m: Record<string, unknown>, from: string): boolean {
    if (m.type === "got") {
      const id = String(m.id);
      const o = this.out.get(id);
      if (!o || o.to !== from) return true;
      if (m.refused === true) this.end(id, false);
      else if (Number.isInteger(m.part) && !o.got.has(m.part as number)) {
        o.got.add(m.part as number);
        this.moving(o.kind, from);
        if (o.got.size >= o.parts.length) this.end(id, true);
        else (this.wait(id, o), this.sendNext(id, o));
      }
      return true;
    }
    if (m.type !== "part") return false;
    const { id, kind, part, parts, data } = m as { id: unknown; kind: unknown; part: unknown; parts: unknown; data: unknown };
    if (typeof id !== "string" || typeof kind !== "string" || typeof data !== "string" || !Number.isInteger(part) || !Number.isInteger(parts)) return true;
    const key = `${from} ${id}`;
    const answer = (extra: object) => {
      try {
        this.send({ v: 1, type: "got", id, part, ...extra }, from);
      } catch {
        // The connection is gone, and the sender knows.
      }
    };
    if (this.finished.has(key)) return (answer({}), true);
    let entry = this.incoming.get(key);
    if (!entry) {
      const open = [...this.incoming.keys()].filter((k) => k.startsWith(`${from} `)).length;
      if ((parts as number) < 1 || (parts as number) > MOST_PARTS || open >= MOST_OPEN || !this.accepts(kind, from)) return (answer({ refused: true }), true);
      this.incoming.set(key, (entry = { parts: [], have: 0, count: parts as number, kind }));
    }
    const at = (part as number) - 1;
    if (at < 0 || at >= entry.count || parts !== entry.count || data.length > PART) return (this.incoming.delete(key), answer({ refused: true }), true);
    if (entry.parts[at] === undefined) (entry.parts[at] = data), entry.have++;
    this.moving(entry.kind, from);
    if (entry.have < entry.count) return (answer({}), true);
    this.incoming.delete(key);
    let content: unknown;
    try {
      content = JSON.parse(unpack(entry.parts.join("")));
    } catch {
      return (answer({ refused: true }), true);
    }
    this.finished.add(key);
    if (this.finished.size > 200) this.finished.delete(this.finished.values().next().value as string);
    answer({});
    this.receive(entry.kind, content, from);
    return true;
  }

  /** The device is gone. */
  drop(peer: string): void {
    for (const [id, o] of [...this.out]) if (o.to === peer) this.end(id, false);
    for (const key of [...this.incoming.keys()]) if (key.startsWith(`${peer} `)) this.incoming.delete(key);
  }
}
