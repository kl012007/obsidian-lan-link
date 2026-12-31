import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { ApiHost, LanLinkChannel } from "../src/api";
import { hash } from "../src/link";
import type LanLinkPlugin from "../src/main";
import { decode, encode, toSdp } from "../src/signal";
import { Engine } from "../src/sync/engine";
import type { SyncStore } from "../src/sync/types";

const read = (name: string) => readFileSync(new URL(`../docs/${name}`, import.meta.url), "utf8");
/** The examples in a document that are marked as checked, without the fences around them. */
const checked = (name: string) =>
  [...read(name).matchAll(/<!-- checked by tests\/docs\.test\.ts -->\n(?:```\w+\n([^]*?)```|((?:\|.*\n)+))/g)].map((m) => (m[1] ?? m[2]).trim());

test("the pairing code and session description in protocol.md are real", () => {
  const [json, code, sdp] = checked("protocol.md");
  expect(JSON.parse(atob(code.replace(/-/g, "+").replace(/_/g, "/")))).toEqual(JSON.parse(json));
  const signal = decode(`obsidian://lan-link?c=${code}`);
  expect(encode(signal)).toBe(code);
  expect(toSdp(signal).trim().split("\r\n")).toEqual(sdp.split("\n"));
});

test("the hashes in protocol.md are right", () => {
  const inputs = ["", "hello", "A".repeat(40_000)];
  const hashes = inputs.map((s) => hash(new TextEncoder().encode(s).buffer as ArrayBuffer));
  expect([...checked("protocol.md")[3].matchAll(/`(\w+)` \|$/gm)].map((m) => m[1])).toEqual(hashes);
});

type Reliable = { send(data: unknown, to?: string, tries?: number, wait?: number): Promise<boolean>; stop(): void };
type ReliableClass = new (channel: LanLinkChannel, onData: (data: unknown, from: { id: string }) => void) => Reliable;

/** Two devices with the real plugin API, and a connection that loses what `lose` says. */
function pair(lose: (data: any) => boolean = () => false) {
  const hosts: ApiHost[] = [];
  const make = (me: number) => {
    const sendApp = (ch: string, data: unknown) => void (lose(data) || setTimeout(() => hosts[1 - me].deliver(ch, data, { id: `device${me}`, name: "" })));
    const link = { isOpen: true, sendApp };
    return new ApiHost({ link, open: [{ id: `device${1 - me}`, name: "", link }], pluginIds: ["test"], mayUse: () => true, refresh() {} } as unknown as LanLinkPlugin);
  };
  hosts.push(make(0), make(1));
  return hosts.map((h) => h.api.channel("test"));
}

test("the code for confirmations in plugins.md works", async () => {
  const Reliable = new Function(`${checked("plugins.md")[0]}; return Reliable;`)() as ReliableClass;
  const got = vi.fn();
  const lost: string[] = [];
  // The first message and the first confirmation get lost.
  const [a, b] = pair((m) => !lost.includes(m.type) && !!lost.push(m.type));
  const [from] = [new Reliable(a, vi.fn()), new Reliable(b, got)];
  expect(await from.send({ total: 5 }, "device1", 3, 30)).toBe(true);
  expect(lost).toEqual(["data", "ack"]);
  expect(got.mock.calls).toEqual([[{ total: 5 }, { id: "device0", name: "" }]]); // once, although it was sent twice
  expect(await from.send("x", "nobody", 2, 10)).toBe(false);
});

test("the store in sync.md works", async () => {
  type Item = { text: string; at: number };
  const Items = new Function(`${checked("sync.md")[0]}; return Items;`)() as new () => SyncStore<Item> & { all: Map<string, Item> };
  const stores = [new Items(), new Items()];
  const engines: Engine<Item>[] = stores.map((store, i) => new Engine<Item>({ store, partners: "all" }, { send: (m, _to) => void setTimeout(() => engines[1 - i].receive(JSON.parse(JSON.stringify(m)), { id: `device${i}`, name: "" })), load: async () => null, save: () => {} }));
  const both = (check: () => void) => vi.waitFor(() => (check(), expect(engines.map((e) => e.devices[0]?.state)).toEqual(["synced", "synced"])));
  stores[0].all.set("a", { text: "one", at: 1 });
  stores[1].all.set("b", { text: "two words", at: 1 });
  engines.forEach((e, i) => e.setPeers([{ id: `device${1 - i}`, name: "" }]));
  await both(() => stores.forEach((s) => expect([...s.all.keys()].sort()).toEqual(["a", "b"])));
  stores[1].all.set("a", { text: "newer", at: 2 });
  stores[1].all.delete("b");
  engines[1].deleted("b");
  engines[1].touch();
  await both(() => stores.forEach((s) => expect([...s.all]).toEqual([["a", { text: "newer", at: 2 }]])));
  engines.forEach((e) => e.close());
});

test("links between the documents lead somewhere", () => {
  const slug = (s: string) => s.trim().toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s/g, "-");
  const anchors = (text: string) => [...text.matchAll(/^#+ (.+)$/gm)].map((m) => slug(m[1]));
  for (const name of ["protocol.md", "plugins.md", "sync.md"]) {
    for (const [, file, anchor] of read(name).matchAll(/\]\((?!http)([^)#]*)(?:#([^)]*))?\)/g)) {
      if (file.startsWith("../")) expect(() => readFileSync(new URL(`../docs/${file}${/\.\w+$/.test(file) ? "" : "/main.js"}`, import.meta.url))).not.toThrow();
      else if (anchor) expect(anchors(read(file || name)), `${name} → ${file}#${anchor}`).toContain(anchor);
      else read(file);
    }
  }
});
