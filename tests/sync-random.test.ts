import { expect, test } from "vitest";
import { calm, connect, part, Phone, rest } from "./phones";

test.concurrent.each(Array.from({ length: 24 }, (_, i) => i))("several devices through one, with changes at random and a connection that drops (%i)", async (run) => {
  let seed = 7 + run * 7919;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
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
    const what = random(10);
    if (what < 3 || !key) p.put(`k${random(12)}`, { [`p${random(3)}`]: String(random(100)) });
    else if (what < 6) {
      const line = `line${n++}`;
      written.add(line);
      p.put(key, {}, [line]);
    } else if (what < 7) for (const l of p.notes.all.get(key)!.note.lines) (written.delete(l), p.notes.all.has(key) && p.drop(key));
    else if (what < 8) {
      const to = `m${n++}`;
      p.move(key, to);
    } else if (what < 9) {
      const other = others[random(others.length)];
      if (hub.peers.has(other)) part(hub, other);
      else connect(hub, other);
    } else await rest(random(12));
  }
  for (const p of group) p.lose = () => false;
  others.forEach((p) => hub.peers.has(p) || connect(hub, p));
  await rest(20);
  await calm(...group);
  // Nothing that someone wrote is gone, unless that note was deleted by a person.
  const text = hub.look().join("\n");
  for (const line of written) expect(text, `run ${run}`).toMatch(new RegExp(`\\b${line}\\b`));
  group.forEach((p) => p.sync.close());
}, 30_000);
