import { expect, test } from "vitest";
import { calm, connect, lead, part, Phone, rest } from "./phones";

test.concurrent.each(Array.from({ length: 24 }, (_, i) => i))("several devices through one, with changes at random and a connection that drops (%i)", async (run) => {
  let seed = 7 + run * 7919;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  lead.last = run % 2 === 1;
  const group = Array.from({ length: 2 + (run % 3) }, (_, i) => new Phone("ABCD"[i]));
  const [hub, ...others] = group;
  const written = new Set<string>();
  let n = 0;
  for (const p of group) p.lose = () => run % 4 === 3 && random(12) === 0;
  others.forEach((p) => connect(hub, p));
  for (let step = 0; step < 60; step++) {
    const p = group[random(group.length)];
    const keys = [...p.notes.all.keys()];
    const key = keys.length ? keys[random(keys.length)] : "";
    const what = random(11);
    if (what < 3 || !key) p.put(`${random(2) ? "k" : "m"}${random(8)}`, { [`p${random(3)}`]: String(random(100)) });
    else if (what < 6) {
      const line = `line${n++}`;
      written.add(line);
      p.put(key, {}, [line]);
    } else if (what < 7) {
      for (const [k, { note }] of p.notes.all) if (k === key || k.startsWith(`${key}/`)) note.lines.forEach((l) => written.delete(l));
      p.drop(key);
    } else if (what < 8 && key.startsWith("m")) {
      const to = `m${100 + n++}`;
      p.move(key, to);
    } else if (what < 9) {
      const other = others[random(others.length)];
      if (hub.peers.has(other)) part(hub, other);
      else connect(hub, other);
    } else if (what < 10) await rest(random(12));
    else if (/^k\d+$/.test(key)) p.put(`${key}/${random(3)}`, { p: String(random(100)) });
  }
  for (const p of group) p.lose = () => false;
  others.forEach((p) => hub.peers.has(p) || connect(hub, p));
  await rest(20);
  await calm(...group);
  // Nothing that someone wrote is gone, unless that note was deleted by a person.
  expect(group.map((p) => p.notes.overwrites)).toEqual(group.map(() => 0));
  const text = hub.look().join("\n");
  for (const line of written) expect(text, `run ${run}`).toMatch(new RegExp(`\\b${line}\\b`));
  group.forEach((p) => p.sync.close());
}, 30_000);

test.concurrent.each(Array.from({ length: 16 }, (_, i) => i))("two devices where changes have to be accepted, at random (%i)", async (run) => {
  let seed = 11 + run * 104_729;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  lead.last = run % 2 === 1;
  const pair = [new Phone("A"), new Phone("B")];
  const [a, b] = pair;
  connect(a, b);
  await calm(a, b);
  a.sync.setManual("B", run % 4 < 2);
  b.sync.setManual("A", run % 4 > 0);
  for (let step = 0; step < 60; step++) {
    const [p, other] = random(2) ? [a, b] : [b, a];
    const keys = [...p.notes.all.keys()];
    const key = keys.length ? keys[random(keys.length)] : "";
    const what = random(12);
    if (what < 3 || !key) p.put(`k${random(4)}`, { [`p${random(3)}`]: String(random(100)) });
    else if (what < 5 && /^k\d+$/.test(key)) p.put(`${key}/${random(3)}`, { p: String(random(100)) });
    else if (what < 6) p.drop(key);
    else if (what < 8) await p.sync.accept(other.name, p.of(other)?.waiting.filter(() => random(2)) ?? []);
    else if (what < 9) p.sync.skip(other.name, p.of(other)?.waiting.filter(() => random(2)) ?? []);
    else if (what < 10) (part(a, b), connect(a, b));
    else await rest(random(12));
  }
  // It comes to rest, also if this computer is busy.
  let before = -1;
  for (let i = 0; i < 40 && a.sent + b.sent !== before; i++) {
    before = a.sent + b.sent;
    await rest(200);
  }
  expect(a.sent + b.sent).toBe(before);
  a.sync.setManual("B", true);
  b.sync.setManual("A", true);
  a.sync.unskip("B");
  b.sync.unskip("A");
  await rest();
  // A deletion stays one, however often they met in the meantime.
  if (a.notes.all.size) {
    const key = [...a.notes.all.keys()][0];
    const root = key.split("/")[0];
    await a.sync.accept("B", a.of(b).waiting);
    await b.sync.accept("A", b.of(a).waiting);
    a.sync.setManual("B", false);
    b.sync.setManual("A", false);
    await calm(a, b);
    if (a.notes.all.has(root)) {
      b.sync.setManual("A", true);
      await rest();
      a.drop(root);
      for (let i = 0; i < 2; i++) {
        await rest();
        (part(a, b), connect(a, b));
      }
      await rest();
      expect(b.notes.all.has(root)).toBe(true);
      expect(a.notes.all.has(root)).toBe(false);
      b.sync.setManual("A", false);
      await calm(a, b);
      expect([a.notes.all.has(root), b.notes.all.has(root)]).toEqual([false, false]);
    }
  } else {
    a.sync.setManual("B", false);
    b.sync.setManual("A", false);
    await calm(a, b);
  }
  pair.forEach((p) => p.sync.close());
}, 30_000);
