import { expect, test } from "vitest";
import { Access, ownerOf, pairingId, pluginOf } from "../src/access";
import { decode, encode, Signal } from "../src/signal";

test("remembers what is allowed, and copes with anything that was saved", () => {
  let saved: unknown;
  const access = new Access((g) => (saved = JSON.parse(JSON.stringify(g))));
  access.set("A", "raf", true);
  access.set("A", "raf", true);
  access.set("A", "kese", true);
  access.set("B", "kese", true);
  access.set("A", "kese", false);
  access.setEvery("C", true);
  const again = new Access(() => {});
  again.load(saved);
  expect([again.plugins("A"), again.allows("A", "raf"), again.allows("A", "kese"), again.allows("B", "kese")]).toEqual([["raf"], true, false, true]);
  expect([again.allows("C", "any"), again.hasEvery("A"), again.allows("D", "raf")]).toEqual([true, false, false]);
  // What was allowed one by one is still there when "every" is turned off again.
  access.setEvery("A", true);
  access.setEvery("A", false);
  expect(access.plugins("A")).toEqual(["raf"]);
  for (const raw of [null, 5, [], { A: null, B: 3, C: { plugins: "raf", every: true } }]) {
    const a = new Access(() => {});
    a.load(raw);
    expect([a.allows("A", "raf"), a.allows("C", "raf")]).toEqual([false, false]);
  }
});

test("forgets the devices that weren't used for the longest time", () => {
  let saved = {};
  const access = new Access((g) => (saved = g as object));
  for (let i = 0; i < 150; i++) access.set(`d${i}`, "raf", true);
  expect(Object.keys(saved).length).toBe(100);
});

test("knows whose channel it is", () => {
  const all = ["raf", "raf-photos", "note"];
  expect(["raf", "raf-books", "raf books", "raf-photos-2", "rafting", "notebook", "other"].map((id) => ownerOf(id, all))).toEqual(["raf", "raf", "raf", "raf-photos", "rafting", "notebook", "other"]);
});

test("a code can say which plugin it is for", () => {
  expect(pluginOf(pairingId("note-presenter"))).toBe("note-presenter");
  expect(pluginOf(pairingId("my.plugin"))).toBe("my.plugin");
  expect(pluginOf(pairingId(null))).toBeNull();
  expect([pluginOf("abc"), pluginOf("abc."), pluginOf("abc.<b>"), pluginOf(`abc.${"x".repeat(65)}`)]).toEqual([null, null, null, null]);
  const offer: Signal = { type: "offer", id: pairingId("raf"), name: "PC", ufrag: "abcd", pwd: "x".repeat(24), fingerprint: Array(32).fill("AB").join(":"), candidates: [{ address: "192.168.1.5", port: 4 }] };
  expect(pluginOf(decode(encode(offer)).id)).toBe("raf");
});
