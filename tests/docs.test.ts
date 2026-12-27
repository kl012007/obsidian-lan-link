import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { ApiHost, LanLinkChannel } from "../src/api";
import { hash } from "../src/link";
import type LanLinkPlugin from "../src/main";
import { decode, encode, toSdp } from "../src/signal";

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
    return new ApiHost({ link, open: [{ id: `device${1 - me}`, name: "", link }] } as unknown as LanLinkPlugin);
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

test("links between the documents lead somewhere", () => {
  const slug = (s: string) => s.trim().toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s/g, "-");
  const anchors = (text: string) => [...text.matchAll(/^#+ (.+)$/gm)].map((m) => slug(m[1]));
  for (const name of ["protocol.md", "plugins.md"]) {
    for (const [, file, anchor] of read(name).matchAll(/\]\((?!http)([^)#]*)(?:#([^)]*))?\)/g)) {
      if (file.startsWith("../")) expect(() => readFileSync(new URL(`../docs/${file}${/\.\w+$/.test(file) ? "" : "/main.js"}`, import.meta.url))).not.toThrow();
      else if (anchor) expect(anchors(read(file || name)), `${name} → ${file}#${anchor}`).toContain(anchor);
      else read(file);
    }
  }
});
