import type { Plugin } from "obsidian";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Access } from "../src/access";
import { ApiHost } from "../src/api";
import { LanLinkClient } from "../src/client";
import type LanLinkPlugin from "../src/main";
import { type Note, Notes } from "./phones";

/** A vault with LAN Link in it, and what a plugin sees of Obsidian. */
class Vault {
  stored = new Map<string, unknown>();
  local = new Map<string, unknown>();
  host: ApiHost | null = null;
  other: Vault | null = null;
  plugins: { plugins: Record<string, unknown>; manifests: Record<string, unknown> } = { plugins: {}, manifests: {} };
  notes = new Notes();
  changes = 0;
  tell = () => {};
  plugin: Plugin;
  constructor(readonly name: string) {
    this.plugin = {
      app: { plugins: this.plugins, workspace: { on: (_: string, run: () => void) => (this.tell = run) }, loadLocalStorage: (k: string) => this.local.get(k) ?? null, saveLocalStorage: (k: string, v: unknown) => void (v === null ? this.local.delete(k) : this.local.set(k, v)) },
      manifest: { id: "test" }, registerEvent() {}, registerInterval() {}, register: (run: () => void) => (this.unload = run),
    } as unknown as Plugin;
  }
  unload = () => {};
  access = new Access(() => {});
  installed = ["test"];
  asked: string[] = [];
  turnOn(version = "1.0.0") {
    const vault = this;
    const sendApp = (ch: string, data: unknown) => {
      if (JSON.stringify(data).length > 60_000) throw new Error("Too long");
      const m = JSON.parse(JSON.stringify(data)) as unknown;
      setTimeout(() => this.other?.host?.deliver(ch, m, { id: this.name, name: this.name }));
    };
    const link = { isOpen: true, sendApp };
    const open = () => (this.other?.host ? [{ id: this.other.name, name: this.other.name, link }] : []);
    this.host = new ApiHost(
      {
        vaultId: "v", get open() { return open(); }, get current() { return open()[0]; }, get pluginIds() { return vault.installed; }, refresh() {},
        mayUse: (p: { id: string }, user: string | null) => (user === null ? this.access.hasEvery(p.id) : this.access.allows(p.id, user)),
        connectFor: (id: string) => this.asked.push(id), app: { vault: { readBinary: async () => new ArrayBuffer(1) } },
      } as unknown as LanLinkPlugin, { get: async (k) => vault.stored.get(k), put: async (k, v) => vault.stored.set(k, v) });
    this.plugins.manifests["lan-link"] = {};
    this.plugins.plugins["lan-link"] = { api: version === "1.0.0" ? this.host.api : { ...this.host.api, sync: undefined, version: 1 } };
    this.tell();
    this.host.statusChanged();
    this.other?.host?.statusChanged();
  }
  allow(plugin: string, on = true) {
    this.access.set(this.other!.name, plugin, on);
    this.host?.statusChanged();
  }
  turnOff() {
    this.host?.clear();
    this.host = null;
    delete this.plugins.plugins["lan-link"];
    this.other?.host?.statusChanged();
    // Obsidian tells nobody.
  }
  client() {
    return new LanLinkClient<Note>(this.plugin, "test", { store: this.notes, partners: "all", changed: () => this.changes++ }).start();
  }
  put(key: string) {
    this.notes.all.set(key, { note: { key, props: {}, lines: [] }, at: 1 });
  }
}
beforeEach(() => void vi.stubGlobal("window", globalThis));
afterEach(() => vi.unstubAllGlobals());
const keys = (v: Vault) => [...v.notes.all.keys()].sort().join();

test("a plugin syncs through LAN Link, whenever that is turned on", async () => {
  const [a, b] = [new Vault("A"), new Vault("B")];
  [a.other, b.other] = [b, a];
  a.allow("test");
  b.allow("test");
  a.put("x");
  a.put("y");
  const [ca, cb] = [a.client(), b.client()];
  expect(ca.state).toBe("missing");
  a.turnOn("0.9.1");
  expect(ca.state).toBe("old");
  a.turnOff();
  expect(ca.state).toBe("off");
  a.turnOn();
  b.turnOn();
  expect([ca.state, cb.state]).toEqual(["ready", "ready"]);
  await vi.waitFor(() => expect(keys(b)).toBe("x,y"));
  await vi.waitFor(() => expect([...a.stored.keys()]).toEqual(["sync:v:test"]));

  // Deleted while LAN Link isn't there. That still counts when it is back.
  await new Promise((r) => setTimeout(r, 400));
  b.turnOff();
  b.notes.all.delete("x");
  cb.deleted("x");
  expect(b.local.size).toBe(1);
  b.turnOn();
  await vi.waitFor(() => expect(keys(a)).toBe("y"));
  await vi.waitFor(() => expect(b.local.size).toBe(0));
  expect(a.changes).toBeGreaterThan(0);

  // The plugin is turned off: nothing more goes out.
  b.unload();
  a.put("z");
  ca.touch(0);
  await new Promise((r) => setTimeout(r, 50));
  expect([keys(b), cb.sync]).toEqual(["y", null]);
  a.unload();
});

test("an older version of the plugin on the other device is noticed", async () => {
  const [a, b] = [new Vault("A"), new Vault("B")];
  [a.other, b.other] = [b, a];
  a.allow("test");
  b.allow("test");
  const client = a.client();
  a.turnOn();
  b.turnOn();
  await client.sync!.ready;
  b.host!.api.channel("test").send({ v: 1, type: "hello" }, "A");
  await vi.waitFor(() => expect(client.sync!.devices[0].state).toBe("old"));
});

test("the demo device isn't synced with", async () => {
  const a = new Vault("A");
  a.other = { name: "demo", host: { deliver() {}, statusChanged() {} } } as unknown as Vault;
  a.access.setEvery("demo", true);
  const client = a.client();
  a.turnOn();
  await client.sync!.ready;
  expect([a.host!.api.peers.length, client.sync!.devices]).toEqual([1, []]);
});

test("a plugin only gets to use the devices that it is allowed", async () => {
  const [a, b] = [new Vault("A"), new Vault("B")];
  [a.other, b.other] = [b, a];
  a.installed = b.installed = ["raf", "raf-photos", "kese"];
  a.turnOn();
  b.turnOn();
  const [raf, kese, theirs] = [a.host!.api.channel("raf"), a.host!.api.channel("kese"), b.host!.api.channel("raf")];
  const got: unknown[] = [];
  const states: string[] = [];
  raf.onMessage((m) => got.push(m));
  raf.onPeers((p) => states.push(`raf ${p.length}`));
  kese.onPeers((p) => states.push(`kese ${p.length}`));
  kese.onStatus((on, name) => states.push(`kese ${on} ${name}`));
  b.access.setEvery("A", true);

  // Nobody may, so nothing goes out, comes in, or can be seen.
  expect(() => raf.send(1)).toThrow("not connected");
  expect(() => raf.send(1, "B")).toThrow("not connected");
  await expect(raf.sendFile({ path: "x" } as never)).rejects.toThrow("not connected");
  theirs.send("too early");
  await new Promise((r) => setTimeout(r, 10));
  expect([got, raf.peers, a.host!.api.peers, a.host!.api.connected, a.host!.api.peerName]).toEqual([[], [], [], false, null]);

  states.length = 0;
  a.allow("raf");
  expect(states).toEqual(["raf 1", "kese 0", "kese false null"]);
  raf.send(1);
  theirs.send("now");
  await vi.waitFor(() => expect(got).toEqual(["now"]));
  expect(raf.peers).toEqual([{ id: "B", name: "B" }]);
  expect(() => kese.send(1)).toThrow("not connected");
  // Doesn't say which plugin asks, so it isn't told about it.
  expect(a.host!.api.peers).toEqual([]);

  // Ids that start with the plugin's belong to it, unless there is a plugin with that id.
  a.host!.api.channel("raf-books").send(1);
  expect(() => a.host!.api.channel("raf-photos").send(1)).toThrow("not connected");
  expect(() => a.host!.api.channel("rafting").send(1)).toThrow("not connected");

  a.allow("raf", false);
  expect(() => raf.send(1)).toThrow("not connected");
  a.access.setEvery("B", true);
  kese.send(1);
  expect(a.host!.api.peers.length).toBe(1);

  a.host!.api.connect("raf-books");
  expect(a.asked).toEqual(["raf"]);
});

test("syncing stops when a device is taken away from the plugin", async () => {
  const [a, b] = [new Vault("A"), new Vault("B")];
  [a.other, b.other] = [b, a];
  a.allow("test");
  a.put("x");
  const [ca] = [a.client(), b.client()];
  a.turnOn();
  b.turnOn();
  await new Promise((r) => setTimeout(r, 100));
  expect(keys(b)).toBe(""); // B doesn't allow it yet
  b.allow("test");
  await vi.waitFor(() => expect(keys(b)).toBe("x"), 15_000);
  await new Promise((r) => setTimeout(r, 400));
  b.allow("test", false);
  a.put("y");
  ca.touch(0);
  await new Promise((r) => setTimeout(r, 200));
  expect(keys(b)).toBe("x");
  a.unload();
  b.unload();
}, 20_000);

test("the client asks for a device, or opens an older LAN Link", () => {
  const a = new Vault("A");
  const client = a.client();
  a.turnOn();
  client.open();
  expect(a.asked).toEqual(["test"]);
  const open = vi.fn();
  a.plugins.plugins["lan-link"] = { api: { version: 1, open } };
  client.open();
  expect(open).toHaveBeenCalled();
  a.unload();
});
