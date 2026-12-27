import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SyncOptions } from "../src/sync/types";
import { calm, connect, copy, lead, type Note, Notes, pace, part, Phone, rest, sumOf, until } from "./phones";

const all: Phone[] = [];
const phones = (n: number, options: Partial<SyncOptions<Note>> = {}) => {
  const made = Array.from({ length: n }, (_, i) => new Phone("ABCD"[i], options));
  all.push(...made);
  return made;
};
afterEach(() => {
  lead.last = false;
  [pace.retry, pace.patience] = [30, 300];
  for (const p of all.splice(0)) p.sync.close();
  vi.restoreAllMocks();
});

describe.each(["the first", "the second"])("two devices, of which %s leads", (who) => {
  beforeEach(() => void (lead.last = who === "the second"));
  test("get the same, and then each other's changes", async () => {
    const [a, b] = phones(2);
    a.put("dune", { status: "read" }, ["Good"]);
    b.put("emma", {}, ["Also good"]);
    connect(a, b);
    await calm(a, b);
    expect(a.look()).toHaveLength(2);
    a.put("dune", { rating: "5" });
    b.put("dune", { status: "again" });
    await rest();
    await calm(a, b);
    expect(a.look()[0]).toBe('dune [["rating","5"],["status","again"]] Good');
  });
  test("merge what both changed while they were apart", async () => {
    const [a, b] = phones(2);
    a.put("x", { p: "1", q: "1" }, ["one"]);
    connect(a, b);
    await calm(a, b);
    part(a, b);
    a.put("x", { p: "2" }, ["from a"]);
    b.put("x", { q: "2" }, ["from b"]);
    connect(a, b);
    await calm(a, b);
    expect(a.look()).toEqual(['x [["p","2"],["q","2"]] from a,from b,one']);
  });
  test("follow a deletion, but not of something that was changed since", async () => {
    const [a, b] = phones(2);
    for (const k of ["x", "y", "z"]) a.put(k);
    connect(a, b);
    await calm(a, b);
    part(a, b);
    a.drop("x");
    b.drop("y");
    b.drop("z");
    a.put("z", {}, ["new"]);
    connect(a, b);
    await calm(a, b);
    expect(a.look()).toEqual(["z [] new"]);
    // Put back, it counts as new.
    b.put("x", {}, ["back"]);
    await rest();
    await calm(a, b);
    expect(a.look()).toHaveLength(2);
  });
  test("take a missing item for missing, unless someone deleted it", async () => {
    const [a, b] = phones(2);
    a.put("x");
    connect(a, b);
    await calm(a, b);
    b.notes.all.delete("x");
    b.sync.touch();
    await until(() => b.look().length === 1);
  });
  test("can keep what the other one deleted", async () => {
    for (const other of [0, 1]) {
      const pair = phones(2);
      const [keeper, deleter] = [pair[other], pair[1 - other]];
      keeper.sync.configure({ deletions: false });
      keeper.put("x");
      connect(keeper, deleter);
      await calm(keeper, deleter);
      deleter.drop("x");
      await rest();
      expect([keeper.look().length, deleter.look().length, keeper.of(deleter).state, keeper.of(deleter).left]).toEqual([1, 0, "synced", 0]);
      // Not only right after it.
      keeper.put("y");
      await until(() => deleter.look().length === 1);
      await rest();
      expect([keeper.look().length, deleter.look().length]).toEqual([2, 1]);
      deleter.drop("y");
      await rest();
      expect([keeper.look().length, deleter.look().length]).toEqual([2, 0]);
    }
  });
  test("know an item again when its key changes", async () => {
    const [a, b] = phones(2);
    a.put("draft", { title: "Dune" }, ["one"]);
    a.put("other", { title: "Emma" });
    connect(a, b);
    await calm(a, b);
    part(a, b);
    a.move("draft", "978");
    b.put("draft", { rating: "5" });
    b.move("other", "979");
    connect(a, b);
    await calm(a, b);
    expect(a.look()).toEqual(['978 [["rating","5"],["title","Dune"]] one', '979 [["title","Emma"]] ']);
    part(a, b);
    a.move("978", "a1");
    a.move("a1", "a2");
    b.move("978", "b1");
    a.move("979", "same");
    b.move("979", "same");
    b.put("same", { rating: "3" });
    connect(a, b);
    await calm(a, b);
    expect(a.look()).toEqual(['b1 [["rating","5"],["title","Dune"]] one', 'same [["rating","3"],["title","Emma"]] ']);
  });
  test("leave alone what can't be read, and what was taken out", async () => {
    const [a, b] = phones(2);
    a.put("x");
    a.put("y");
    connect(a, b);
    await calm(a, b);
    a.notes.locked.add("x");
    b.put("x", { p: "1" });
    a.notes.all.delete("y");
    a.sync.left("y");
    b.put("y", { p: "1" });
    await rest();
    expect(a.look()).toEqual(["x [] "]);
    expect(b.look()).toHaveLength(2);
    a.notes.locked.clear();
    a.sync.touch();
    await until(() => a.look()[0].includes("p"));
    expect(a.look()).toHaveLength(1);
    a.put("y", { p: "2" });
    await rest();
    await calm(a, b);
  });
  test("treat a pack and its parts as one when it is deleted", async () => {
    const [a, b] = phones(2);
    for (const k of ["p", "p/1", "p/2", "q", "q/1"]) a.put(k);
    connect(a, b);
    await calm(a, b);
    part(a, b);
    a.drop("p");
    a.drop("q");
    b.put("q/1", {}, ["changed"]);
    b.drop("p/2");
    connect(a, b);
    await calm(a, b);
    // Two of the parts were deleted there too, so nobody changed the rest.
    expect(a.look().map((x) => x.split(" ")[0])).toEqual(["q", "q/1"]);
  });
  test("keep a part that was changed, although it was deleted on the other one", async () => {
    const [a, b] = phones(2);
    for (const k of ["p", "p/1", "p/2"]) a.put(k);
    connect(a, b);
    await calm(a, b);
    part(a, b);
    a.drop("p/1");
    a.drop("p/2");
    b.put("p/1", {}, ["changed"]);
    connect(a, b);
    await calm(a, b);
    expect(a.look()).toEqual(["p [] ", "p/1 [] changed"]);
    part(a, b);
    b.drop("p/1");
    a.put("p/1", {}, ["again"]);
    connect(a, b);
    await calm(a, b);
    expect(b.look()).toEqual(["p [] ", "p/1 [] changed,again"]);
  });
  test("leave alone what is changed at the moment that something for it arrives", async () => {
    const [a, b] = phones(2);
    for (const k of ["x", "y"]) a.put(k);
    connect(a, b);
    await calm(a, b);
    for (const p of [a, b]) {
      const { read } = p.notes;
      let n = 0;
      // Someone types between two looks at the notes.
      p.notes.read = async () => {
        if (n++ < 6) p.notes.all.get("x")!.note.lines.push(`${p.name}${n}`);
        return read();
      };
    }
    a.put("x", { p: "1" });
    b.drop("y");
    await until(() => a.look().length === 1 && a.look()[0] === b.look()[0]);
    for (const n of [1, 2, 3, 4, 5, 6]) expect(a.look()[0]).toMatch(new RegExp(`A${n}\\b.*B${n}\\b`));
    expect([a.notes.overwrites, b.notes.overwrites]).toEqual([0, 0]);
  });
  test("don't try forever if something can't be written", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const bad of [0, 1]) {
      const pair = phones(2);
      pair[bad].notes.refuse = (k) => k === "a?";
      pair[1 - bad].put("a?");
      pair[1 - bad].put("fine");
      connect(pair[0], pair[1]);
      await until(() => pair.every((p) => p.sync.devices[0]?.state === "synced"));
      expect(pair[bad].look()).toEqual(["fine [] "]);
      expect(pair[0].sync.devices[0].left + pair[1].sync.devices[0].left).toBe(2);
    }
  });
  test("keep a copy of what was replaced if nothing can merge it", async () => {
    const [a, b] = phones(2);
    a.notes.merge = b.notes.merge = () => null;
    a.put("x", {}, ["older"]);
    b.put("x", {}, ["newer"]);
    connect(a, b);
    await calm(a, b);
    expect(a.look()).toEqual(["x [] newer"]);
    expect([...a.notes.trash, ...b.notes.trash].map((n) => n.lines)).toEqual([["older"]]);
  });
  test("remember everything after a restart, and go on where they were", async () => {
    const [a, b] = phones(2);
    a.put("x");
    a.put("y");
    connect(a, b);
    await calm(a, b);
    part(a, b);
    for (const p of [a, b]) {
      await rest(400);
      p.sync.close();
      p.open();
    }
    // Deleted before it knows what it remembers.
    a.drop("x");
    connect(a, b);
    await calm(a, b);
    expect(b.look()).toEqual(["y [] "]);
    expect(a.of(b).last).toBeGreaterThan(0);
  });
  test("sync much more than fits in one message", async () => {
    pace.patience = 5000; // so much takes a while on a busy computer
    const [a, b] = phones(2);
    const big = Array.from({ length: 3000 }, (_, i) => Math.sin(i).toString(36)).join("");
    for (let i = 0; i < 150; i++) (i % 2 ? a : b).notes.all.set(`n${i}`, { note: { key: `n${i}`, props: {}, lines: [big, String(i)] }, at: 1 });
    connect(a, b);
    await calm(a, b);
    expect(a.look()).toHaveLength(150);
  }, 20_000);
});

describe("who syncs", () => {
  test("nothing goes anywhere until both turned it on", async () => {
    const [a, b] = phones(2, { partners: "ask" });
    a.put("secret");
    connect(a, b);
    await rest();
    expect([a.of(b).state, b.of(a).state]).toEqual(["off", "off"]);
    expect(a.of(b).code).toMatch(/^\d{4}$/);
    expect(a.of(b).code).toBe(b.of(a).code);
    b.sync.setSync("A", true);
    await rest();
    expect([a.of(b).state, b.of(a).state, a.log, b.look()]).toEqual(["asked", "waiting", ["asked B"], []]);
    a.sync.decline("B");
    await rest();
    expect([b.of(a).state, b.look()]).toEqual(["declined", []]);
    b.sync.setSync("A", true);
    await rest();
    a.sync.setSync("B", true);
    await calm(a, b);
    a.sync.setSync("B", false);
    a.put("later");
    await rest();
    expect([b.of(a).state, b.look().length]).toEqual(["waiting", 1]);
    b.sync.setSync("A", false);
    part(a, b);
    connect(a, b);
    await rest();
    expect([a.of(b).state, b.of(a).state, b.sync.away]).toEqual(["off", "off", []]);
  });
  test("a device that only says it is a partner isn't one", async () => {
    const [a, b, c] = phones(3, { partners: "ask" });
    a.put("secret");
    connect(a, b);
    await rest();
    a.sync.setSync("B", true);
    b.sync.setSync("A", true);
    await calm(a, b);
    // The same plugin id, but on a device with another identity.
    c.saved = { ...copy(b.saved!), partners: { [`A/${a.sync.device}`]: { name: "A", last: 0, base: {} } } };
    c.sync.close();
    c.open();
    connect(a, c);
    await rest();
    expect([a.of(c).state, c.look()]).toEqual(["asked", []]);
  });
  test("a device that is the same vault, such as the demo, is ignored", async () => {
    const [a] = phones(1);
    a.put("x");
    a.sync.setPeers([{ id: "demo", name: "Demo" }]);
    a.send = (m) => void setTimeout(() => a.sync.receive(copy(m), { id: "demo", name: "Demo" }));
    a.sync.configure({ deletions: false });
    await rest();
    expect(a.sync.devices[0].state).toBe("absent");
  });
  test("only syncs when asked to, if both want that", async () => {
    const [a, b] = phones(2, { settings: { auto: false } });
    a.put("x");
    connect(a, b);
    await rest();
    expect(b.look()).toEqual([]);
    expect(b.sync.syncNow()).toBe(true);
    await calm(a, b);
    a.put("y");
    await rest();
    expect(b.look()).toHaveLength(1);
    a.sync.syncNow();
    await until(() => b.look().length === 2);
    a.sync.configure({ on: false });
    await rest();
    expect([a.sync.syncNow(), b.sync.syncNow(), b.of(a).state]).toEqual([false, false, "off"]);
  });
  test("other formats and older plugins are told apart", async () => {
    const [a] = phones(1);
    const b = new Phone("B", { format: 2 });
    all.push(b);
    a.put("x");
    connect(a, b);
    await rest();
    expect([a.of(b).state, b.of(a).state, b.look()]).toEqual(["newer", "old", []]);
    const c = new Phone("C");
    a.sync.setPeers([{ id: "C", name: "C" }]);
    await rest();
    a.sync.isOld("C");
    expect(a.of(c).state).toBe("old");
    c.sync.close();
  });
  test("what was agreed before this engine still counts", async () => {
    const base = (n: Note) => ({ x: { sum: sumOf(n), data: new Notes().base("x", n) } });
    const old: Note = { key: "x", props: { p: "1", q: "1" }, lines: [] };
    const make = (name: string, other: string) => new Phone(name, { partners: "ask", before: () => ({ device: `${name}${name}${name}`.toLowerCase(), partners: { [`${other}/${`${other}${other}${other}`.toLowerCase()}`]: { name: other, last: 5, base: base(old) } }, gone: name === "B" ? { y: { at: Date.now() } } : {} }) });
    const [a, b] = [make("A", "B"), make("B", "A")];
    all.push(a, b);
    a.put("x", { p: "2", q: "1" });
    b.put("x", { p: "1", q: "2" });
    connect(a, b);
    await calm(a, b);
    expect([a.look(), a.log.filter((l) => l.startsWith("asked"))]).toEqual([['x [["p","2"],["q","2"]] '], []]);
  });
});

describe("something that gets another key while a round is on its way", () => {
  test.each([0, 1].flatMap((who) => [0, 1, 2, 3, 4, 5, 6, 7].map((after) => [who, after])))("isn't there twice (device %i, after %i messages)", async (who, after) => {
    const pair = phones(2);
    const [me, other] = [pair[who], pair[1 - who]];
    me.put("old", { p: "0" }, ["start"]);
    connect(me, other);
    await calm(me, other);
    other.put("old", {}, ["theirs"]);
    const from = me.sent + other.sent;
    await until(() => me.sent + other.sent >= from + after);
    if (me.notes.all.has("old")) {
      me.put("old", {}, ["mine"]);
      me.move("old", "new");
    }
    await calm(me, other);
    expect(me.look()).toHaveLength(1);
    for (const line of ["start", "theirs", "mine"]) expect(me.look()[0]).toContain(line);
    expect(me.look()[0]).toMatch(/^new /);
  });
});

describe("a message that doesn't arrive", () => {
  test.each([0, 1].flatMap((who) => [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) => [true, false].map((more) => [who, n, more] as const))))("only takes longer (device %i, message %i, more changes: %s)", async (who, n, more) => {
    const pair = phones(2);
    const [me, other] = [pair[who], pair[1 - who]];
    me.put("x", { p: "0" }, ["start"]);
    connect(me, other);
    await calm(me, other);
    let count = 0;
    pair[0].lose = pair[1].lose = () => count++ === n;
    me.put("x", {}, ["mine"]);
    // Something else changes while they wait for an answer that never comes.
    await rest(150);
    if (more) other.put("y");
    await until(() => me.look().join() === other.look().join() && me.look().length === (more ? 2 : 1), () => `${me.look()} ${other.look()}`);
    expect(me.look()[0]).toContain("start,mine");
    await calm(me, other);
    expect([me.of(other).left, other.of(me).left]).toEqual([0, 0]);
  });

  test("is still an answer when it comes too late, but not to what changed since", async () => {
    pace.retry = 200;
    const pair = phones(2);
    const [leader, other] = lead.last ? [pair[1], pair[0]] : pair;
    connect(leader, other);
    await calm(leader, other);
    await rest();
    // The other one gives up waiting for this after 300.
    leader.delay = (m) => (m.kind === "same" ? 400 : 0);
    other.sync.syncNow();
    await rest(100);
    other.put("x");
    await rest(400);
    leader.delay = () => 0;
    await until(() => leader.look().length === 1);
    await calm(leader, other);
  });
});

describe("changes that have to be accepted", () => {
  test.each([0, 1])("wait, can be made or skipped, and aren't asked about again (%i)", async (who) => {
    const pair = phones(2);
    const [me, other] = [pair[who], pair[1 - who]];
    for (const k of ["x", "y", "z"]) other.put(k);
    connect(me, other);
    await calm(me, other);
    me.sync.setManual(other.name, true);
    other.put("x", { p: "1" });
    other.put("y", { p: "1" });
    other.drop("z");
    await until(() => me.of(other).waiting.length === 3);
    await rest();
    expect(me.look()).toEqual(["x [] ", "y [] ", "z [] "]);
    expect([me.of(other).state, other.of(me).state]).toEqual(["review", "synced"]);
    expect(me.sync.held(other.name).get("z")).toBeNull();
    // Its own changes still go out.
    me.put("mine");
    await until(() => other.look().length === 3);
    await me.sync.accept(other.name, ["x", "z"]);
    me.sync.skip(other.name, ["y"]);
    await rest();
    expect(me.look()).toEqual(["mine [] ", 'x [["p","1"]] ', "y [] "]);
    expect([me.of(other).state, me.of(other).skipped]).toEqual(["synced", ["y"]]);
    other.sync.syncNow();
    await rest();
    expect([me.of(other).waiting, other.look().find((l) => l.startsWith("y"))]).toEqual([[], 'y [["p","1"]] ']);
    // Changed again, so it is worth asking again.
    other.put("y", { p: "2" });
    await until(() => me.of(other).waiting.length === 1);
    me.sync.setManual(other.name, false);
    await calm(me, other);
  });

  test.each([0, 1])("can still be deletions after they met again (%i)", async (who) => {
    const pair = phones(2);
    const [me, other] = [pair[who], pair[1 - who]];
    for (const k of ["k1", "k1/a", "k1/b", "k2", "k2/a", "m1"]) other.put(k);
    connect(me, other);
    await calm(me, other);
    me.sync.setManual(other.name, true);
    other.drop("k1");
    other.drop("k2/a");
    other.drop("m1");
    const all = () => me.of(other)?.waiting.length === 3;
    for (let i = 0; i < 3; i++) {
      await until(all);
      await rest();
      part(me, other);
      connect(me, other);
    }
    await until(all);
    expect([me.look().length, other.look().length]).toEqual([6, 1]);
    await me.sync.accept(other.name, ["k1"]);
    await rest();
    expect([me.look().length, other.look().length]).toEqual([3, 1]);
    me.sync.setManual(other.name, false);
    await calm(me, other);
    expect(me.look()).toEqual(["k2 [] "]);
  });
});

describe("messages of the plugin itself", () => {
  test("arrive whole, whatever their size, and only if the plugin takes them", async () => {
    const [a] = phones(1, { partners: "ask" });
    const b = new Phone("B", { partners: "ask", takes: (kind) => kind !== "no" });
    all.push(b);
    connect(a, b);
    await rest();
    const big = Array.from({ length: 40_000 }, (_, i) => Math.sin(i));
    expect(await Promise.all([a.sync.tell("B", "small", { x: 1 }), a.sync.tell("B", "big", big), a.sync.tell("B", "no", 1), a.sync.tell("C", "x", 1)])).toEqual([true, true, false, false]);
    expect(b.heard).toEqual([["small", { x: 1 }], ["big", big]]);
  });
});
