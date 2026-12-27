import { type Base, isDevice, type Memory, newDevice, type Partner, readMemory, table } from "./memory";
import type { Key, LanLinkSync, SyncChange, SyncDevice, SyncEntry, SyncOptions, SyncPeer, SyncSettings, SyncState } from "./types";
import { type Send, Wire } from "./wire";

/** Goes up when the messages between two engines change. */
const PROTOCOL = 1;
const BUCKETS = 256;
const PATIENCE = 60_000;
const RETRY = 10_000;
const LONGEST_RETRY = 300_000;
/** So much is sent at a time, in letters. What was already there stays there if the connection drops. */
const BATCH = 3_000_000;
const MOST_ROUNDS = 6;

type All = ReadonlyMap<Key, SyncEntry | null>;
type Held<U> = SyncChange<U> & {
  /** What it was and what the other side has, to notice when either changes. */
  pair: string;
  /** What a deletion takes with it. */
  all: Record<Key, string>;
};

/** Something that is different. `here` and `there` are its keys, which differ if it was moved on one side. */
interface Item {
  here?: Key;
  there?: Key;
  base?: Base;
  /** The key that it had when both were the same. */
  from?: Key;
}
interface Plan {
  theirs: Map<Key, [sum: string, at: number]>;
  take: Item[];
  over: Item[];
  removeHere: Key[];
  removeThere: Key[];
}

interface Session<U> {
  id: string;
  name: string;
  /** The plugin over there, once it said hello. */
  device: string;
  fits: "yes" | "old" | "newer";
  wants: boolean;
  auto: boolean;
  deletions: boolean;
  declined: boolean;
  /** Whether we last said that we want to sync. */
  told: boolean;
  running: boolean;
  /** What to do after this round: look whether something changed, or start another one in any case. */
  again: "" | "look" | "start";
  failed: number;
  agreed: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  retry: ReturnType<typeof setTimeout> | undefined;
  /** Checksums of everything here, when a round last looked. */
  seen: string;
  /** Differences that were there before in this sync. If one comes back, trying again doesn't help. */
  tried: Set<string>;
  fewest: number;
  rounds: number;
  received: Set<Key>;
  removed: Set<Key>;
  left: number;
  buckets: Set<number>;
  plan: Plan | null;
  holds: Map<Key, Held<U>>;
  shown: string;
}

const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const list = (x: unknown): unknown[] => (Array.isArray(x) ? (x as unknown[]) : []);
const lists = (x: unknown): unknown[][] => list(x).filter((i): i is unknown[] => Array.isArray(i) && typeof i[0] === "string");

/** cyrb53: short and fast. Only used to notice differences, not for security. */
export function checksum(text: string): string {
  let [a, b] = [0xdeadbeef, 0x41c6ce57];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

/**
 * Keeps the data of a plugin the same on two devices, and through one that is connected to several, on all of them.
 *
 * The one with the smaller device id leads: it compares, merges and says what to change, and the other one follows. So
 * the two never decide about the same thing at once. It remembers how everything was when both last had the same, which
 * tells who changed something. Rounds go on until nothing is different:
 *
 * follower → `digest` → leader → `same`, or `list` → follower → `index` → leader → `want` → follower → `give` → leader
 * → `apply` → follower → `digest` …
 *
 * Nothing is only on its way: whatever gets lost is still different in the next round. And nothing is written over
 * something that isn't what the decision was made for.
 */
export class Engine<U = unknown> implements LanLinkSync<U> {
  readonly ready: Promise<void>;
  private memory: Memory | null = null;
  private sessions = new Map<string, Session<U>>();
  private work: Promise<unknown> = Promise.resolve();
  private wire: Wire;
  private settings: SyncSettings;
  private early: (() => void)[] = [];
  private closed = false;
  private saving: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private options: SyncOptions<U>,
    private host: {
      send: Send;
      load(): Promise<unknown>;
      save(memory: Memory): void | Promise<void>;
      patience?: number;
      retry?: number;
    }
  ) {
    this.settings = { on: true, auto: true, deletions: true, ...options.settings };
    this.wire = new Wire(
      host.send,
      (kind, data, from) => this.data(kind, data, from),
      (kind, from) => this.accepts(kind, from),
      (kind, peer) => {
        const s = this.sessions.get(peer);
        if (s?.running && !kind.startsWith(":")) this.alive(s);
      },
      // Whoever sent something that got lost notices first.
      host.patience ? (host.patience * 2) / 3 : 20_000
    );
    this.ready = host.load().catch((e) => void console.error("LAN Link: couldn't read what was synced before", e)).then((saved) => {
      if (this.closed) return;
      this.memory = readMemory(saved, options.before);
      this.save(true);
      this.early.splice(0).forEach((run) => run());
      this.changed();
    });
  }

  /** Now, or once it knows what it remembers. */
  private then(run: () => void): void {
    if (this.closed) return;
    if (this.memory) run();
    else this.early.push(run);
  }
  private save(now = false): void {
    if (!this.memory || (this.saving && !now)) return;
    clearTimeout(this.saving);
    const write = () => {
      this.saving = undefined;
      void Promise.resolve(this.host.save(this.memory!)).catch((e) => console.error("LAN Link: couldn't save what was synced", e));
    };
    if (now) write();
    else this.saving = setTimeout(write, 300);
  }
  private hook(run: () => void): void {
    try {
      run();
    } catch (e) {
      console.error("LAN Link: a plugin failed while syncing", e);
    }
  }
  private changed(): void {
    this.hook(() => this.options.changed?.());
  }

  // Devices

  get device(): string {
    return this.memory?.device ?? "";
  }
  get devices(): SyncDevice[] {
    return [...this.sessions.values()].map((s) => this.look(s));
  }
  get away(): { key: string; name: string; last: number }[] {
    const here = new Set([...this.sessions.values()].filter((s) => s.device).map((s) => this.key(s)));
    return Object.entries(this.memory?.partners ?? {}).filter(([k]) => !here.has(k)).map(([key, p]) => ({ key, name: p.name, last: p.last }));
  }
  private look(s: Session<U>): SyncDevice {
    const p = this.partner(s);
    const code = s.device ? String(parseInt(checksum([this.device, s.device].sort().join()), 36) % 10_000).padStart(4, "0") : "";
    return { id: s.id, name: s.name, device: s.device, state: this.stateOf(s), last: p?.last ?? 0, manual: !!p?.manual, waiting: [...s.holds.keys()], skipped: Object.keys(p?.skipped ?? {}), left: s.left, code };
  }
  private stateOf(s: Session<U>): SyncState {
    if (s.fits !== "yes") return s.fits;
    if (!s.device) return "absent";
    if (this.options.partners === "ask") {
      if (!this.partner(s)) return s.wants ? "asked" : "off";
      if (!s.wants) return s.declined ? "declined" : "waiting";
    } else if (!this.syncs(s)) return "off";
    if (s.failed) return "failed";
    if (s.running) return "syncing";
    if (s.holds.size) return "review";
    return s.agreed ? "synced" : this.settings.auto || s.auto ? "syncing" : "off";
  }
  /** LAN Link's id proves which device it is, and the other one tells vaults on it apart. */
  private key(s: Session<U>): string {
    return `${s.id}/${s.device}`;
  }
  private partner(s: Session<U>): Partner | undefined {
    return s.device ? this.memory?.partners[this.key(s)] : undefined;
  }

  setPeers(peers: readonly SyncPeer[]): void {
    this.then(() => {
      for (const [id, s] of this.sessions) {
        if (peers.some((p) => p.id === id)) continue;
        this.end(s);
        clearTimeout(s.retry);
        this.sessions.delete(id);
        this.wire.drop(id);
      }
      for (const p of peers) {
        const known = this.sessions.get(p.id);
        if (known) known.name = p.name;
        else this.add(p);
      }
      this.changed();
    });
  }
  private add({ id, name }: SyncPeer): Session<U> {
    const s: Session<U> = {
      id, name, device: "", fits: "yes", wants: false, auto: false, deletions: true, declined: false, told: false, running: false, again: "", failed: 0, agreed: false, timer: undefined, retry: undefined,
      seen: "", tried: new Set(), fewest: Infinity, rounds: 0, received: new Set(), removed: new Set(), left: 0, buckets: new Set(), plan: null, holds: new Map(), shown: "",
    };
    this.sessions.set(id, s);
    this.hello(s, "hello");
    return s;
  }
  /** A message arrived that only a version of the plugin sends that doesn't have this engine yet. */
  isOld(peer: string): void {
    const s = this.sessions.get(peer);
    if (!s || s.device || s.fits === "old") return;
    s.fits = "old";
    this.changed();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const s of this.sessions.values()) (this.end(s), clearTimeout(s.retry), this.wire.drop(s.id));
    this.sessions.clear();
    if (this.saving) this.save(true);
  }

  private say(to: string, message: Record<string, unknown>): boolean {
    try {
      this.host.send({ v: PROTOCOL, ...message }, to);
      return true;
    } catch {
      return false;
    }
  }
  private hello(s: Session<U>, type: "hello" | "welcome"): void {
    s.told = this.settings.on && (this.options.partners === "all" || !!this.partner(s));
    this.say(s.id, { type, device: this.device, format: this.options.format ?? 1, sync: s.told, declined: s.declined, auto: this.settings.auto, deletions: this.settings.deletions });
  }

  configure(settings: Partial<SyncSettings>): void {
    this.then(() => {
      const before = JSON.stringify(this.settings);
      Object.assign(this.settings, settings);
      if (JSON.stringify(this.settings) === before) return;
      for (const s of this.sessions.values()) {
        if (!this.settings.on) this.end(s);
        this.hello(s, "hello");
        if (this.settings.auto) this.start(s);
      }
      this.changed();
    });
  }
  setSync(peer: string, on: boolean): void {
    this.then(() => {
      const s = this.sessions.get(peer);
      if (!s?.device || s.fits !== "yes" || this.options.partners === "all") return;
      if (on) this.memory!.partners[this.key(s)] ??= { name: s.name, last: 0, base: table() };
      else delete this.memory!.partners[this.key(s)];
      s.declined = false;
      this.end(s);
      this.save(true);
      this.hello(s, "hello");
      if (on) this.start(s);
      this.changed();
    });
  }
  decline(peer: string): void {
    this.then(() => {
      const s = this.sessions.get(peer);
      if (!s?.device) return;
      delete this.memory!.partners[this.key(s)];
      this.end(s);
      this.save(true);
      this.say(peer, { type: "no" });
      s.wants = false;
      this.changed();
    });
  }
  forget(key: string): void {
    this.then(() => {
      delete this.memory!.partners[key];
      this.save(true);
      this.changed();
    });
  }

  receive(data: unknown, from?: SyncPeer): void {
    if (!isObject(data) || typeof data.type !== "string" || !from) return;
    this.then(() => this.message(data, from));
  }
  private message(data: Record<string, unknown>, from: SyncPeer): void {
    const s = this.sessions.get(from.id) ?? this.add(from);
    if (data.type === "ask") return this.start(s);
    if (data.type === "no") {
      if (!this.partner(s)) return;
      [s.wants, s.declined] = [false, true];
      this.end(s);
      return this.changed();
    }
    if (data.type !== "hello" && data.type !== "welcome") return void this.wire.message(data, s.id);
    // LAN Link's demo sends everything back, so this would be us.
    if (!isDevice(data.device) || data.device === this.device) return;
    const [theirs, mine] = [Number(data.format) || 1, this.options.format ?? 1];
    s.fits = data.v !== PROTOCOL ? (Number(data.v) > PROTOCOL ? "newer" : "old") : theirs === mine ? "yes" : theirs < mine ? "old" : "newer";
    const met = s.device !== data.device || data.type === "hello";
    if (s.device !== data.device) this.end(s);
    s.device = data.device;
    if (s.fits !== "yes") {
      if (data.type === "hello") this.hello(s, "welcome");
      return this.changed();
    }
    const asks = data.sync === true && !s.wants;
    s.wants = data.sync === true;
    if (s.wants) s.declined = false;
    else this.end(s);
    s.auto = data.auto !== false;
    s.deletions = data.deletions !== false;
    const partner = this.partner(s) ?? (this.options.partners === "all" ? this.adopt(s) : undefined);
    if (partner) partner.name = s.name;
    // Only now we know which vault this is, and so whether we sync with it. That can differ from what we said first.
    if (data.type === "hello") this.hello(s, "welcome");
    else if (s.told !== (this.settings.on && (this.options.partners === "all" || !!partner))) this.hello(s, "hello");
    if (met) this.hook(() => this.options.met?.(this.look(s)));
    if (asks && !partner) this.hook(() => this.options.asked?.(this.look(s)));
    if (this.settings.auto || s.auto) this.start(s);
    this.changed();
  }
  /** With "all", every device is a partner. One from before this engine is only known by its own id. */
  private adopt(s: Session<U>): Partner {
    const { partners } = this.memory!;
    const old = `?/${s.device}`;
    const partner = partners[old] ?? { name: s.name, last: 0, base: table<Base>() };
    delete partners[old];
    partners[this.key(s)] = partner;
    this.save();
    return partner;
  }

  // What the plugin says

  touch(): void {
    this.then(() => {
      if (this.settings.auto) for (const s of this.sessions.values()) this.check(s);
    });
  }
  /** Starts a round if anything is different from when the last one looked. */
  private check(s: Session<U>): void {
    if (!this.syncs(s)) return;
    if (s.running) s.again ||= "look";
    else this.enqueue(s, async () => void (digestOf(await this.read(), this.root).join() !== s.seen && this.start(s)));
  }
  deleted(keys: Key | Key[]): void {
    this.then(() => {
      for (const k of [keys].flat()) if (!this.memory!.gone[k]?.to) this.memory!.gone[k] = { at: Date.now() };
      this.save();
    });
  }
  moved(from: Key, to: Key): void {
    if (from === to) return;
    this.then(() => (this.move(from, to), this.save()));
  }
  private move(from: Key, to: Key): void {
    const { gone, out } = this.memory!;
    for (const g of Object.values(gone)) if (g.to === from) g.to = to;
    gone[from] = { at: Date.now(), to };
    delete gone[to];
    delete out[to];
  }
  left(key: Key): void {
    this.then(() => {
      this.memory!.out[key] = true;
      delete this.memory!.gone[key];
      this.save();
    });
  }

  syncNow(peer?: string): boolean {
    let any = false;
    for (const s of this.sessions.values()) {
      if ((peer && s.id !== peer) || !this.syncs(s)) continue;
      any = true;
      s.failed = 0;
      this.start(s);
    }
    return any;
  }

  async tell(peer: string, kind: string, data: unknown): Promise<boolean> {
    if (!this.sessions.get(peer)?.device) return false;
    return this.wire.transfer(peer, `:${kind}`, data);
  }
  quietly<T>(run: () => Promise<T>): Promise<T> {
    const done = this.work.then(run);
    this.work = done.catch(() => undefined);
    return done;
  }

  // Changes that wait

  setManual(peer: string, on: boolean): void {
    const s = this.sessions.get(peer);
    const partner = s && this.partner(s);
    if (!s || !partner) return;
    partner.manual = on;
    if (!on) (s.holds.clear(), (partner.skipped = table()));
    this.save(true);
    this.start(s);
    this.changed();
  }
  held(peer: string): Map<Key, U | null> {
    return new Map([...(this.sessions.get(peer)?.holds ?? [])].map(([k, h]) => [k, h.unit]));
  }
  async accept(peer: string, keys: Key[]): Promise<void> {
    const s = this.sessions.get(peer);
    if (!s) return;
    const wanted = new Set(keys);
    await this.quietly(async () => {
      const chosen = [...s.holds].filter(([k]) => wanted.has(k));
      for (const [k] of chosen) s.holds.delete(k);
      // What was changed here since then is looked at again in the next round.
      await this.write(s, chosen.map(([, h]) => h));
    });
    this.start(s);
    this.changed();
  }
  skip(peer: string, keys: Key[]): void {
    const s = this.sessions.get(peer);
    const partner = s && this.partner(s);
    if (!s || !partner) return;
    partner.skipped ??= table();
    for (const k of keys) {
      const h = s.holds.get(k);
      if (h) (partner.skipped[k] = h.pair), s.holds.delete(k);
    }
    this.save(true);
    this.changed();
  }
  unskip(peer: string): void {
    const s = this.sessions.get(peer);
    const partner = s && this.partner(s);
    if (!s || !partner) return;
    partner.skipped = table();
    this.save(true);
    this.start(s);
  }
  private unhold(s: Session<U>, k: Key): void {
    s.holds.delete(k);
    const skipped = this.partner(s)?.skipped;
    if (skipped) delete skipped[k];
  }

  // Rounds

  private leads(s: Session<U>): boolean {
    return this.device < s.device;
  }
  private syncs(s: Session<U>): boolean {
    return !this.closed && this.settings.on && this.sessions.get(s.id) === s && s.fits === "yes" && s.wants && !!this.partner(s);
  }

  private start(s: Session<U>): void {
    if (!this.syncs(s)) return;
    if (s.running) return void (s.again = "start");
    clearTimeout(s.retry);
    Object.assign(s, { running: true, again: "", tried: new Set(), fewest: Infinity, rounds: 0, received: new Set(), removed: new Set() });
    this.alive(s);
    this.changed();
    if (this.leads(s)) this.say(s.id, { type: "ask" }) || this.fail(s);
    else this.enqueue(s, () => this.sendDigest(s));
  }
  /** A round that hears nothing for a while has failed. */
  private alive(s: Session<U>): void {
    clearTimeout(s.timer);
    s.timer = setTimeout(() => this.fail(s), this.host.patience ?? PATIENCE);
  }
  private fail(s: Session<U>): void {
    if (!s.running) return;
    clearTimeout(s.timer);
    // Still to be done, also if a late answer to this round makes it look finished.
    [s.running, s.again, s.plan] = [false, "start", null];
    s.failed++;
    const wait = Math.min((this.host.retry ?? RETRY) * 2 ** (s.failed - 1), LONGEST_RETRY);
    clearTimeout(s.retry);
    s.retry = setTimeout(() => this.start(s), wait);
    this.changed();
  }
  private end(s: Session<U>): void {
    clearTimeout(s.timer);
    clearTimeout(s.retry);
    s.holds.clear();
    Object.assign(s, { running: false, again: "", failed: 0, agreed: false, seen: "", left: 0, plan: null, shown: "" });
  }
  /** One thing after another, so that two devices can't change the same things at once. */
  private enqueue(s: Session<U>, run: () => Promise<void>): void {
    void this.quietly(async () => {
      if (!this.syncs(s)) return;
      try {
        await run();
      } catch (e) {
        console.error("LAN Link: syncing failed", e);
        this.fail(s);
      }
    });
  }
  private pass(s: Session<U>, kind: string, data: unknown): void {
    // Not waited for: the answer can be here before the last confirmation.
    void this.wire.transfer(s.id, kind, data).then((ok) => ok || this.fail(s), (e) => (console.error("LAN Link", e), this.fail(s)));
  }

  private accepts(kind: string, from: string): boolean {
    const s = this.sessions.get(from);
    if (!s?.device || this.closed) return false;
    if (kind.startsWith(":")) return s.fits === "yes" && (this.options.takes?.(kind.slice(1), this.look(s)) ?? true);
    return this.syncs(s) && (this.leads(s) ? ["digest", "index", "give"] : ["list", "want", "apply", "same"]).includes(kind);
  }
  private data(kind: string, data: unknown, from: string): void {
    const s = this.sessions.get(from);
    if (!s) return;
    if (kind.startsWith(":")) return this.hook(() => this.options.heard?.(kind.slice(1), data, this.look(s)));
    if (!isObject(data)) return;
    if (!s.running) Object.assign(s, { running: true, tried: new Set(), fewest: Infinity, rounds: 0, received: new Set(), removed: new Set() });
    this.alive(s);
    if (kind === "digest") this.enqueue(s, () => this.compareDigest(s, data));
    if (kind === "list") this.enqueue(s, () => this.sendIndex(s, data));
    if (kind === "index") this.enqueue(s, () => this.compare(s, data));
    if (kind === "want") this.enqueue(s, () => this.give(s, data));
    if (kind === "give") this.enqueue(s, () => this.merge(s, data));
    if (kind === "apply") this.enqueue(s, () => this.apply(s, data));
    if (kind === "same") {
      this.enqueue(s, async () => {
        const held = new Set(list(data.held));
        for (const k of [...s.holds.keys(), ...Object.keys(this.partner(s)?.skipped ?? {})]) if (!held.has(k)) this.unhold(s, k);
        this.agree(s, Number(data.left) || 0);
      });
    }
  }

  /** Everything here. What was taken out is there, but can't be touched. */
  private async read(): Promise<Map<Key, SyncEntry | null>> {
    const all = new Map(await this.options.store.read());
    const { gone, out } = this.memory!;
    // What came back isn't gone.
    for (const k of Object.keys(gone)) if (all.has(k)) delete gone[k];
    for (const k of Object.keys(out)) {
      if (all.has(k)) delete out[k];
      else all.set(k, null);
    }
    return all;
  }
  private root = (k: Key): Key => this.options.store.parent?.(k) ?? k;
  /** The item itself, and everything that is a part of it. */
  private within(all: All, k: Key): [Key, string][] {
    return [...all].filter(([x]) => x === k || this.root(x) === k).map(([x, e]) => [x, e?.sum ?? "?"]);
  }

  /** Follower. `after` it did what the leader said. */
  private async sendDigest(s: Session<U>, after = false): Promise<void> {
    const digest = digestOf(await this.read(), this.root);
    s.seen = digest.join();
    this.pass(s, "digest", { digest, after });
  }

  /** Leader: which parts are different. */
  private async compareDigest(s: Session<U>, d: Record<string, unknown>): Promise<void> {
    // If the last try got lost on the way, it says nothing about whether this can be synced.
    if (d.after !== true) Object.assign(s, { tried: new Set(), fewest: Infinity, rounds: 0 });
    const all = await this.read();
    const mine = digestOf(all, this.root);
    s.seen = mine.join();
    const theirs = list(d.digest);
    s.buckets = new Set(mine.flatMap((sum, i) => (sum === theirs[i] ? [] : [i])));
    for (const [k, e] of all) if (e && !s.buckets.has(bucketOf(this.root(k)))) await this.learn(s, k, e.sum);
    if (s.buckets.size) return this.pass(s, "list", { buckets: [...s.buckets] });
    this.forgetMissing(s, all, new Set());
    for (const k of [...s.holds.keys(), ...Object.keys(this.partner(s)!.skipped ?? {})]) this.unhold(s, k);
    this.pass(s, "same", { left: 0, held: [] });
    this.agree(s, 0);
  }

  /** Follower: everything it has in these parts. */
  private async sendIndex(s: Session<U>, d: Record<string, unknown>): Promise<void> {
    const buckets = new Set(list(d.buckets));
    const all = await this.read();
    const has = (k: Key) => buckets.has(bucketOf(this.root(k)));
    const partner = this.partner(s)!;
    const held: Record<Key, string> = {};
    if (partner.manual) {
      for (const [k, pair] of [...Object.entries(partner.skipped ?? {}), ...[...s.holds].map(([k, h]): [Key, string] => [k, h.pair])]) {
        const [was, offered] = pair.split(" ");
        if (was === (all.get(k)?.sum ?? "")) held[k] = offered;
        else this.unhold(s, k);
      }
    }
    this.pass(s, "index", {
      index: [...all].filter(([k]) => has(k)).map(([k, e]) => (e ? [k, e.sum, e.at] : [k])),
      gone: Object.entries(this.memory!.gone).filter(([k, g]) => has(k) || (g.to && has(g.to))).map(([k, g]) => (g.to ? [k, g.to] : [k])),
      held: Object.entries(held),
    });
  }

  /** What is the same now is what the next change is compared with. */
  private async learn(s: Session<U>, k: Key, sum: string): Promise<void> {
    const partner = this.partner(s);
    if (this.options.additive || !partner || partner.base[k]?.sum === sum) return;
    const { store } = this.options;
    if (!store.base) return void (partner.base[k] = { sum });
    const unit = await store.get(k);
    // It can have changed since it was read.
    if (unit !== undefined && store.sum(k, unit) === sum) partner.base[k] = { sum, data: store.base(k, unit) };
  }
  private forgetMissing(s: Session<U>, all: All, keep: Set<Key>): void {
    const { base } = this.partner(s)!;
    for (const k of Object.keys(base)) if (!all.has(k) && !keep.has(k)) delete base[k];
  }

  /** Leader: what is different, and what is needed from the other one to decide. */
  private async compare(s: Session<U>, d: Record<string, unknown>): Promise<void> {
    const all = await this.read();
    const partner = this.partner(s)!;
    const { base } = partner;
    const { gone } = this.memory!;
    const has = (k: Key) => s.buckets.has(bucketOf(this.root(k)));
    const mine = new Map([...all].filter(([k]) => has(k)));
    const theirs: Plan["theirs"] = new Map();
    /** Can't be touched, on either side. */
    const closed = new Set([...mine].filter(([, e]) => !e).map(([k]) => k));
    for (const [k, sum, at] of lists(d.index)) {
      if (typeof sum === "string" && sum) theirs.set(k as Key, [sum, Number(at) || 0]);
      else closed.add(k as Key);
    }
    const goneThere = new Map(lists(d.gone).map(([k, to]) => [k as Key, typeof to === "string" ? to : undefined]));
    // It got another key after the checksums were compared, so what is known about that one is out of date.
    const missed = [...goneThere].filter(([from]) => mine.has(from) || gone[from]?.to).map(([, to]) => to);
    for (const from of theirs.keys()) missed.push(gone[from]?.to);
    const more = missed.filter((to): to is Key => to !== undefined && !has(to));
    if (more.length && !this.options.additive) {
      for (const to of more) s.buckets.add(bucketOf(this.root(to)));
      return this.pass(s, "list", { buckets: [...s.buckets] });
    }
    const plan: Plan = { theirs, take: [], over: [], removeHere: [], removeThere: [] };
    const sumHere = (k?: Key) => (k === undefined ? undefined : mine.get(k)?.sum);
    const sumThere = (k?: Key) => (k === undefined ? undefined : theirs.get(k)?.[0]);
    const done = new Set<Key>(closed);
    /** Different, but meant to be. */
    const keep = new Set<Key>();
    const decide = (item: Item) => {
      const [m, t, b] = [sumHere(item.here), sumThere(item.there), item.base?.sum];
      if (t === undefined || (t === b && m !== undefined)) plan.over.push(item);
      else plan.take.push(item);
    };

    // The same item can have another key on one side, or on both.
    if (!this.options.additive) {
      const pair = (from: Key, here: Key, there: Key) => {
        if (!base[from] || here === there || done.has(here) || done.has(there)) return;
        if (!mine.has(here) || theirs.has(here) || !theirs.has(there) || mine.has(there)) return;
        done.add(here).add(there);
        decide({ here, there, base: base[from], from });
      };
      for (const [from, to] of goneThere) if (to) pair(from, gone[from]?.to ?? from, to);
      for (const [from, { to }] of Object.entries(gone)) if (to) pair(from, to, goneThere.get(from) ?? from);
      // Both gave it the same new key.
      for (const [from, to] of goneThere) if (to && base[from] && !base[to] && gone[from]?.to === to) base[to] = base[from];
    }

    const groups = new Map<Key, Key[]>();
    for (const k of new Set([...mine.keys(), ...theirs.keys()])) {
      if (done.has(k)) continue;
      const root = this.root(k);
      const group = groups.get(root);
      if (group) group.push(k);
      else groups.set(root, [k]);
    }
    for (const [root, keys] of groups) {
      if (closed.has(root)) continue;
      const [here, there] = [mine.has(root), theirs.has(root)];
      // Parts without a whole have nowhere to go.
      if (!here && !there) continue;
      if (here !== there) {
        // All of it is only on one side. It goes away if it was deleted on the other, and nobody touched it since.
        const untouched = keys.every((k) => base[k] !== undefined && (here ? sumHere(k) : sumThere(k)) === base[k].sum);
        const deleted = here ? goneThere.has(root) : gone[root] !== undefined;
        if (!deleted || !untouched) for (const k of keys) decide(here ? { here: k } : { there: k });
        else if (here ? this.settings.deletions : s.deletions) (here ? plan.removeHere : plan.removeThere).push(root);
        else for (const k of keys) keep.add(k);
        continue;
      }
      for (const k of keys) {
        const [m, t, b] = [sumHere(k), sumThere(k), base[k]?.sum];
        if (m === t) {
          await this.learn(s, k, m!);
          continue;
        }
        if (m === undefined || t === undefined) {
          const deleted = t === undefined ? goneThere.has(k) : gone[k] !== undefined;
          if (!deleted || (m ?? t) !== b) decide(t === undefined ? { here: k } : { there: k });
          else if (t === undefined ? this.settings.deletions : s.deletions) (t === undefined ? plan.removeHere : plan.removeThere).push(k);
          else keep.add(k);
        } else decide({ here: k, there: k, base: base[k] });
      }
    }

    // Changes that already wait on either side, or that were skipped there, aren't looked at again.
    const pairOf = ({ here, there }: Item) => `${sumHere(here) ?? ""} ${sumThere(there) ?? ""}`;
    const keyOf = ({ here, there }: Item) => (here ?? there)!;
    const quiet = new Set<Key>();
    /** Whoever accepts it later still has to know how it was. */
    const waits = ({ here, there, from }: Item) => {
      for (const k of [here, there, from]) if (k !== undefined) keep.add(k);
      for (const k of theirs.keys()) if (this.root(k) === there) keep.add(k);
    };
    const isQuiet = (item: Item) => {
      const k = keyOf(item);
      if (!partner.manual || (s.holds.get(k)?.pair !== pairOf(item) && partner.skipped?.[k] !== pairOf(item))) return false;
      waits(item);
      return !!quiet.add(k);
    };
    const heldThere = new Map(lists(d.held).map(([k, sum]) => [k as Key, sum]));
    const recognized: Key[] = [];
    const isHeldThere = (item: Item, offered: string | undefined) => {
      const k = (item.there ?? item.here)!;
      if (!heldThere.has(k) || heldThere.get(k) !== (offered ?? "")) return false;
      waits(item);
      return recognized.push(k) > 0;
    };
    plan.take = plan.take.filter((i) => !isQuiet(i) && !isHeldThere(i, sumHere(i.here)));
    plan.over = plan.over.filter((i) => !isHeldThere(i, sumHere(i.here)));
    plan.removeHere = plan.removeHere.filter((k) => !isQuiet({ here: k }));
    plan.removeThere = plan.removeThere.filter((k) => !isHeldThere({ there: k }, ""));
    for (const k of [...s.holds.keys(), ...Object.keys(partner.skipped ?? {})]) if (!quiet.has(k)) this.unhold(s, k);

    const different = [...plan.take, ...plan.over].map((i) => `${i.here ?? ""} ${i.there ?? ""} ${pairOf(i)}`);
    different.push(...plan.removeHere.map((k) => `-${k}`), ...plan.removeThere.map((k) => `+${k}`));
    const state = different.sort().join("\n");
    if (different.length < s.fewest) [s.fewest, s.rounds] = [different.length, 0];
    if (!state || s.tried.has(state) || ++s.rounds > MOST_ROUNDS) {
      if (!state) this.forgetMissing(s, all, new Set([...keep, ...closed]));
      this.pass(s, "same", { left: different.length, held: recognized });
      return this.agree(s, different.length);
    }
    s.tried.add(state);
    const first = (a: Item, b: Item) => Number(this.root(keyOf(a)) !== keyOf(a)) - Number(this.root(keyOf(b)) !== keyOf(b));
    plan.take.sort(first);
    plan.over.sort(first);
    s.plan = plan;
    if (plan.take.length) this.pass(s, "want", { keys: plan.take.map((i) => i.there) });
    else await this.merge(s, {});
  }

  /** Units until there are enough for one message. The others are still different in the next round. */
  private async *some<T>(items: Iterable<T>, keyOf: (x: T) => Key): AsyncGenerator<[T, U]> {
    let size = 0;
    for (const x of items) {
      const unit = await this.options.store.get(keyOf(x));
      if (unit === undefined) continue;
      size += JSON.stringify(unit).length;
      yield [x, unit];
      if (size > BATCH) return;
    }
  }

  /** Follower: what the leader asked for. */
  private async give(s: Session<U>, d: Record<string, unknown>): Promise<void> {
    const all = await this.read();
    const units: [Key, U][] = [];
    for await (const pair of this.some(list(d.keys).filter((k): k is Key => typeof k === "string" && !!all.get(k)), (k) => k)) units.push(pair);
    this.pass(s, "give", { units });
  }

  /** Leader: changes what is here, then says what the other one has to change. */
  private async merge(s: Session<U>, d: Record<string, unknown>): Promise<void> {
    const { plan } = s;
    if (!plan) return;
    s.plan = null;
    const { store } = this.options;
    const { base, manual } = this.partner(s)!;
    const all = await this.read();
    const wanted = new Map(plan.take.map((i) => [i.there!, i]));
    const changes: Held<U>[] = [];
    /** What the other one may have to change, by the key that it has there. */
    const over: { key: Key; there?: Key; replaced: boolean }[] = [];
    for (const [k, value] of lists(d.units)) {
      const item = wanted.get(k as Key);
      const [sum, at] = plan.theirs.get(k as Key) ?? [];
      const theirs = item ? store.check(k as Key, value) : null;
      // Changed over there in the meantime, so the next round has it.
      if (!item || theirs === null || store.sum(k as Key, theirs) !== sum) continue;
      const key = item.here ?? item.there!;
      const now = all.get(key);
      // Deleted or moved here in the meantime. The next round finds out which.
      if (now === null || (!now && item.here !== undefined)) continue;
      const before = item.base ?? base[key];
      let result: U = theirs;
      let [lostHere, lostThere] = [false, false];
      if (now && now.sum !== before?.sum) {
        const unit = await store.get(key);
        if (unit === undefined) continue;
        const newer = at! > now.at || (at === now.at && sum > now.sum);
        const merged = store.merge?.(key, before?.data, unit, theirs, newer) ?? null;
        result = merged ?? (newer ? (theirs as U) : unit);
        [lostHere, lostThere] = [!merged && newer, !merged && !newer];
      }
      const to = store.keyOf?.(result) ?? (item.here && item.there !== item.here ? item.there! : key);
      // Its new key belongs to something else here.
      if (to !== key && all.has(to)) continue;
      const after = store.sum(to, result);
      if (after !== now?.sum || to !== key) {
        changes.push({ key: to, ...(now && to !== key ? { from: key } : {}), was: now?.sum ?? "", unit: result, replaced: lostHere, pair: `${now?.sum ?? ""} ${sum}`, all: {} });
        if (manual) continue;
      }
      if (after !== sum || to !== item.there) over.push({ key: to, there: item.there, replaced: lostThere });
    }
    for (const k of plan.removeHere) {
      const parts = this.within(all, k);
      // It could have been changed since it was compared.
      if (parts.every(([x, sum]) => sum === base[x]?.sum)) changes.push({ key: k, was: all.get(k)?.sum ?? "", unit: null, replaced: false, pair: `${all.get(k)?.sum ?? ""} `, all: Object.fromEntries(parts) });
    }
    await this.make(s, changes);

    const after = await this.read();
    for (const { here, there } of plan.over) over.push({ key: here!, there, replaced: false });
    const set: [Key, Key | null, string, U, boolean][] = [];
    for await (const [{ key, there, replaced }, unit] of this.some(over.filter((o) => after.get(o.key)), (o) => o.key)) {
      const was = there === undefined ? "" : plan.theirs.get(there)![0];
      if (key !== there || store.sum(key, unit) !== was) set.push([key, there !== undefined && there !== key ? there : null, was, unit, replaced]);
    }
    const remove = plan.removeThere.map((k) => [k, Object.fromEntries([...plan.theirs].filter(([x]) => x === k || this.root(x) === k).map(([x, [sum]]) => [x, sum]))]);
    this.pass(s, "apply", { set, remove });
  }

  /** Follower: does what the leader says, but leaves alone what was changed in the meantime. */
  private async apply(s: Session<U>, d: Record<string, unknown>): Promise<void> {
    const { store } = this.options;
    const all = await this.read();
    const changes: Held<U>[] = [];
    for (const [k, from, was, value, replaced] of lists(d.set)) {
      const key = k as Key;
      const unit = store.check(key, value);
      if (unit === null || typeof was !== "string" || (store.keyOf && store.keyOf(unit) !== key)) continue;
      changes.push({ key, ...(typeof from === "string" ? { from } : {}), was, unit, replaced: replaced === true, pair: `${was} ${store.sum(key, unit)}`, all: {} });
    }
    for (const [k, sums] of lists(d.remove)) {
      if (!isObject(sums) || !this.settings.deletions) continue;
      const parts = this.within(all, k as Key);
      if (parts.length && parts.every(([x, sum]) => sums[x] === sum)) changes.push({ key: k as Key, was: all.get(k as Key)?.sum ?? "", unit: null, replaced: false, pair: `${all.get(k as Key)?.sum ?? ""} `, all: Object.fromEntries(parts) });
    }
    await this.make(s, changes);
    await this.sendDigest(s, true);
  }

  /** Makes changes, or lets them wait until someone accepts them. */
  private async make(s: Session<U>, changes: Held<U>[]): Promise<void> {
    const partner = this.partner(s)!;
    if (!partner.manual) return this.write(s, changes);
    for (const c of changes) {
      const k = c.from ?? c.key;
      if (partner.skipped?.[k] !== c.pair) s.holds.set(k, c);
    }
  }
  private async write(s: Session<U>, changes: Held<U>[]): Promise<void> {
    const all = await this.read();
    const { gone } = this.memory!;
    const written = new Set(changes.filter((c) => c.unit !== null).map((c) => c.key));
    const now = changes.filter((c) => {
      const old = c.from ?? c.key;
      if (all.get(old) === null || (c.from !== undefined && all.has(c.key))) return false;
      if ((all.get(old)?.sum ?? "") !== c.was) return false;
      // What it is a part of was deleted in the meantime.
      const root = this.root(c.key);
      if (c.unit !== null && root !== c.key && !all.has(root) && !written.has(root)) return false;
      return c.unit !== null || this.within(all, c.key).every(([k, sum]) => c.all[k] === sum);
    });
    if (!now.length) return;
    // Noted as deleted here too, so that it also goes away on a third device.
    for (const c of now) {
      if (c.unit === null) for (const k of Object.keys(c.all)) gone[k] = { at: Date.now() };
      else if (c.from !== undefined) this.move(c.from, c.key);
    }
    this.save();
    try {
      await this.options.store.write(now.map(({ key, from, was, unit, replaced }) => ({ key, ...(from !== undefined ? { from } : {}), was, unit, replaced })), { id: s.id, name: s.name });
    } catch (e) {
      // Whatever wasn't written is still different in the next round.
      console.error("LAN Link: couldn't write everything that was synced", e);
    }
    const after = await this.read();
    for (const c of now) {
      if (c.unit === null) Object.keys(c.all).forEach((k) => after.has(k) || s.removed.add(k));
      else if (after.get(c.key)?.sum === this.options.store.sum(c.key, c.unit)) s.received.add(c.key);
    }
  }

  private agree(s: Session<U>, left: number): void {
    const partner = this.partner(s);
    if (partner) (partner.last = Date.now()), (partner.name = s.name);
    clearTimeout(s.timer);
    clearTimeout(s.retry);
    const result = { received: s.received.size, removed: s.removed.size, left };
    const again = s.again;
    Object.assign(s, { running: false, again: "", failed: 0, agreed: true, left });
    this.save();
    this.changed();
    this.hook(() => this.options.synced?.(this.look(s), result));
    const shown = [...s.holds].map(([k, h]) => `${k} ${h.pair}`).sort().join("\n");
    if (shown && shown !== s.shown) this.hook(() => this.options.waiting?.(this.look(s)));
    s.shown = shown;
    // Something may have changed during this round, and what came from here is news for the others.
    if (again === "start") this.start(s);
    else if (again) this.check(s);
    if (result.received || result.removed) for (const other of this.sessions.values()) if (other !== s && (this.settings.auto || other.auto)) this.check(other);
  }
}

export const bucketOf = (key: Key): number => parseInt(checksum(key).slice(-6), 36) % BUCKETS;
/** One checksum for each part of the items. Two devices with the same list have the same data. */
export function digestOf(all: All, root: (k: Key) => Key): string[] {
  const parts: string[][] = Array.from({ length: BUCKETS }, () => []);
  for (const [k, e] of all) if (e) parts[bucketOf(root(k))].push(`${k} ${e.sum}`);
  return parts.map((lines) => (lines.length ? checksum(lines.sort().join("\n")) : ""));
}

export { newDevice };
