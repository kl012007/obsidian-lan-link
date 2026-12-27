import type { Plugin } from "obsidian";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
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
      registerEvent() {}, registerInterval() {}, register: (run: () => void) => (this.unload = run),
    } as unknown as Plugin;
  }
  unload = () => {};
  turnOn(version = "1.0.0") {
    const vault = this;
    const sendApp = (ch: string, data: unknown) => {
      if (JSON.stringify(data).length > 60_000) throw new Error("Too long");
      const m = JSON.parse(JSON.stringify(data)) as unknown;
      setTimeout(() => this.other?.host?.deliver(ch, m, { id: this.name, name: this.name }));
    };
    const link = { isOpen: true, sendApp };
    const open = () => (this.other?.host ? [{ id: this.other.name, name: this.other.name, link }] : []);
    this.host = new ApiHost({ vaultId: "v", get open() { return open(); }, get link() { return link; } } as unknown as LanLinkPlugin, { get: async (k) => vault.stored.get(k), put: async (k, v) => vault.stored.set(k, v) });
    this.plugins.manifests["lan-link"] = {};
    this.plugins.plugins["lan-link"] = { api: version === "1.0.0" ? this.host.api : { ...this.host.api, sync: undefined, version: 1 } };
    this.tell();
    this.host.statusChanged();
    this.other?.host?.statusChanged();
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
  const client = a.client();
  a.turnOn();
  await client.sync!.ready;
  expect([a.host!.api.peers.length, client.sync!.devices]).toEqual([1, []]);
});
