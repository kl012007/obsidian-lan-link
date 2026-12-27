import { checksum, Engine } from "../src/sync/engine";
import type { Memory } from "../src/sync/memory";
import type { Key, SyncChange, SyncDevice, SyncEntry, SyncOptions, SyncStore } from "../src/sync/types";

export type Note = { key: string; props: Record<string, string>; lines: string[] };
export const sumOf = (n: Note) => checksum(JSON.stringify([n.key, Object.entries(n.props).sort(), n.lines]));
export const copy = <T,>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
export let clock = 1000;

/** Notes that know their own key, as in Raf and My Places. Parts have keys like "pack/config". */
export class Notes implements SyncStore<Note> {
  all = new Map<Key, { note: Note; at: number }>();
  locked = new Set<Key>();
  trash: Note[] = [];
  /** How often it was asked to write over something that changed in the meantime. It has to be never. */
  overwrites = 0;
  refuse = (_: Key) => false;
  onWrite = () => {};
  read = async () => new Map<Key, SyncEntry | null>([...this.all].map(([k, { note, at }]) => [k, this.locked.has(k) ? null : { sum: sumOf(note), at }]));
  get = (k: Key) => copy(this.all.get(k)?.note);
  check = (k: Key, x: unknown) => ((x as Note)?.key === k && Array.isArray((x as Note).lines) ? (x as Note) : null);
  sum = (_: Key, n: Note) => sumOf(n);
  keyOf = (n: Note) => n.key;
  parent = (k: Key) => (k.includes("/") ? k.split("/")[0] : undefined);
  base = (_: Key, n: Note) => ({ key: n.key, props: Object.fromEntries(Object.entries(n.props).map(([k, v]) => [k, checksum(v)])), lines: checksum(n.lines.join("\n")) });
  merge = (_: Key, base: ReturnType<Notes["base"]> | undefined, m: Note, t: Note, newer: boolean): Note | null => {
    const props: Note["props"] = {};
    for (const k of new Set([...Object.keys(m.props), ...Object.keys(t.props)])) {
      const [a, b] = [m.props[k], t.props[k]];
      const [x, y] = [a === undefined ? undefined : checksum(a), b === undefined ? undefined : checksum(b)];
      const v = x === y ? a : base && x === base.props[k] ? b : base && y === base.props[k] ? a : (newer ? (b ?? a) : (a ?? b));
      if (v !== undefined) props[k] = v;
    }
    const [x, y] = [checksum(m.lines.join("\n")), checksum(t.lines.join("\n"))];
    const lines = x === y || y === base?.lines ? m.lines : x === base?.lines ? t.lines : [...new Set([...m.lines, ...t.lines])].sort();
    return { key: m.key === base?.key ? t.key : t.key === base?.key ? m.key : newer ? t.key : m.key, props, lines };
  };
  async write(changes: SyncChange<Note>[]) {
    let failed = false;
    for (const { key, from, was, unit, replaced } of changes) {
      const old = this.all.get(from ?? key);
      if ((old ? sumOf(old.note) : "") !== was) {
        this.overwrites++;
        continue;
      }
      if (this.refuse(key)) {
        failed = true;
        continue;
      }
      if (old && (replaced || !unit)) this.trash.push(old.note);
      if (from) this.all.delete(from);
      if (unit) this.all.set(key, { note: copy(unit), at: ++clock });
      else for (const k of [...this.all.keys()]) if (k === key || this.parent(k) === key) this.all.delete(k);
    }
    this.onWrite();
    if (failed) throw new Error("Not allowed here");
  }
}

/** The device with the smaller id leads. */
export const lead = { last: false };

export const pace = { retry: 30, patience: 300 };

export class Phone {
  notes = new Notes();
  sync!: Engine<Note>;
  saved: Memory | null = null;
  peers = new Set<Phone>();
  log: string[] = [];
  heard: unknown[] = [];
  sent = 0;
  lose = () => false;
  /** How long a message is on its way. */
  delay = (_: { kind?: string }) => 0;
  constructor(readonly name: string, private options: Partial<SyncOptions<Note>> = {}) {
    if (!options.before) this.saved = { device: `${lead.last ? "zyxw"["ABCD".indexOf(name)] : name.toLowerCase()}000`, partners: {}, gone: {}, out: {} };
    this.open();
  }
  /** The plugin starts, also again after it was closed. */
  open() {
    this.sync = new Engine<Note>(
      {
        store: this.notes,
        partners: "all",
        asked: (d) => this.log.push(`asked ${d.name}`),
        synced: (d, r) => r.received + r.removed + r.left && this.log.push(`${d.name} +${r.received} -${r.removed} ?${r.left}`),
        waiting: (d) => this.log.push(`waiting ${d.waiting.length}`),
        heard: (kind, data) => this.heard.push([kind, data]),
        ...this.options,
      },
      { send: (m, to) => this.send(m, to), load: async () => copy(this.saved), save: (m) => void (this.saved = copy(m)), patience: pace.patience, retry: pace.retry }
    );
    this.notes.onWrite = () => this.sync.touch();
  }
  send(m: unknown, to: string) {
    const other = [...this.peers].find((p) => p.name === to);
    if (!other) throw new Error("Not connected");
    const text = JSON.stringify(m);
    if (text.length > 60_000) throw new Error("Too long");
    const { sync } = other;
    this.sent++;
    if (!this.lose()) setTimeout(() => this.peers.has(other) && sync.receive(JSON.parse(text), { id: this.name, name: this.name }), this.delay(m as { kind?: string }));
  }
  tell() {
    this.sync.setPeers([...this.peers].map(({ name }) => ({ id: name, name })));
  }
  put(key: Key, props: Note["props"] = {}, lines: string[] = []) {
    const old = this.notes.all.get(key)?.note;
    this.notes.all.set(key, { note: { key, props: { ...old?.props, ...props }, lines: [...(old?.lines ?? []), ...lines] }, at: ++clock });
    this.sync.touch();
  }
  drop(key: Key) {
    const keys = [...this.notes.all.keys()].filter((k) => k === key || this.notes.parent(k) === key);
    keys.forEach((k) => this.notes.all.delete(k));
    this.sync.deleted(keys);
    this.sync.touch();
  }
  move(from: Key, to: Key) {
    const { note } = this.notes.all.get(from)!;
    this.notes.all.delete(from);
    this.notes.all.set(to, { note: { ...note, key: to }, at: ++clock });
    this.sync.moved(from, to);
    this.sync.touch();
  }
  look() {
    return [...this.notes.all.values()].map(({ note }) => `${note.key} ${JSON.stringify(Object.entries(note.props).sort())} ${note.lines.join(",")}`).sort();
  }
  of = (other: Phone): SyncDevice => this.sync.devices.find((d) => d.id === other.name)!;
}
export const connect = (a: Phone, b: Phone) => (a.peers.add(b), b.peers.add(a), a.tell(), b.tell());
export const part = (a: Phone, b: Phone) => (a.peers.delete(b), b.peers.delete(a), a.tell(), b.tell());
export const until = async (ok: () => boolean, what = () => "") => {
  for (const end = Date.now() + 15_000; !ok(); await new Promise((r) => setTimeout(r, 2))) if (Date.now() > end) throw new Error(`Took too long ${what()}`);
};
export const calm = (...all: Phone[]) =>
  until(
    () => all.every((p) => p.sync.devices.every((d) => d.state === "synced")) && new Set(all.map((p) => p.look().join("\n"))).size === 1,
    () => all.map((p) => `\n${p.name} ${JSON.stringify(p.sync.devices)}\n${p.look().join("\n")}`).join("")
  );
export const rest = (ms = 60) => new Promise((r) => setTimeout(r, ms));
