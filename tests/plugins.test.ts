import type { App } from "obsidian";
import { beforeEach, expect, test, vi } from "vitest";
import { bratRepo, installPlugin, packPlugin, unpackPlugin } from "../src/plugins";

const platform = vi.hoisted(() => ({ isMobile: false }));
vi.mock("obsidian", () => ({
  Modal: class {},
  FuzzySuggestModal: class {},
  Platform: platform,
  requireApiVersion: (v: string) => v !== "99.0.0",
}));

const DIR = ".obsidian/plugins";

/** A device: its files, and as much of Obsidian's plugin list as is needed. */
function device(files: Record<string, string> = {}, on: string[] = []) {
  const disk = new Map(Object.entries(files));
  const events: string[] = [];
  const plugins = {
    manifests: {} as Record<string, unknown>,
    plugins: Object.fromEntries(on.map((id) => [id, {}])) as Record<string, unknown>,
    enabledPlugins: new Set(on),
    async loadManifests() {
      this.manifests = {};
      for (const [path, text] of disk) {
        if (path.endsWith("/manifest.json")) this.manifests[JSON.parse(text).id] = { ...JSON.parse(text), dir: path.slice(0, -14) };
      }
    },
    async enablePlugin(id: string) {
      events.push(`on ${id}`);
      this.plugins[id] = {};
    },
    async enablePluginAndSave(id: string) {
      this.enabledPlugins.add(id);
      await this.enablePlugin(id);
    },
    async disablePlugin(id: string) {
      events.push(`off ${id}`);
      delete this.plugins[id];
    },
  };
  const adapter = {
    exists: async (p: string) => disk.has(p) || [...disk.keys()].some((k) => k.startsWith(`${p}/`)),
    read: async (p: string) => disk.get(p),
    write: async (p: string, text: string) => void disk.set(p, text),
    remove: async (p: string) => void disk.delete(p),
    mkdir: async () => undefined,
  };
  return { app: { plugins, vault: { configDir: ".obsidian", adapter } } as unknown as App, disk, events, plugins, adapter };
}

const manifest = (more = {}) => JSON.stringify({ id: "tally", name: "Tally", version: "2.0.0", ...more });
const pack = (files: Record<string, unknown>, repo?: unknown) => new TextEncoder().encode(JSON.stringify({ files, repo })).buffer as ArrayBuffer;
const offer = (more = {}) => pack({ "manifest.json": manifest(more), "main.js": "new" });

beforeEach(() => void (platform.isMobile = false));

test("sends the plugin and its BRAT repository, but not its settings", async () => {
  const a = device({ [`${DIR}/odd-folder/manifest.json`]: manifest(), [`${DIR}/odd-folder/main.js`]: "new", [`${DIR}/odd-folder/data.json`]: "SECRET" });
  await a.plugins.loadManifests();
  a.plugins.plugins["obsidian42-brat"] = { settings: { pluginList: ["me/obsidian-tally", "me/other"] } };
  const data = await packPlugin(a.app, "tally");
  expect(new TextDecoder().decode(data)).not.toContain("SECRET");

  const b = device();
  const got = await unpackPlugin(b.app, data);
  expect(got).toMatchObject({ repo: "me/obsidian-tally", current: null, identical: false });
  expect(b.disk.size).toBe(0); // nothing happens before the user agrees
  expect(await installPlugin(b.app, got, true, "lan-link")).toBe("");
  expect([...b.disk.keys()]).toEqual([`${DIR}/tally/manifest.json`, `${DIR}/tally/main.js`]);
  expect(b.plugins.enabledPlugins.has("tally")).toBe(true);
  expect((await unpackPlugin(b.app, data)).identical).toBe(true);
});

test("can be installed without turning it on", async () => {
  const b = device();
  expect(await installPlugin(b.app, await unpackPlugin(b.app, offer()), false, "lan-link")).toBe("turned off");
  expect(b.events).toEqual([]);
});

const old = { [`${DIR}/tally/manifest.json`]: manifest({ version: "1.0.0" }), [`${DIR}/tally/main.js`]: "old", [`${DIR}/tally/styles.css`]: "old", [`${DIR}/tally/data.json`]: "mine" };

test("replaces an older version, keeping its settings", async () => {
  const b = device(old, ["tally"]);
  const got = await unpackPlugin(b.app, offer());
  expect(got.current).toBe("1.0.0");
  await installPlugin(b.app, got, true, "lan-link");
  expect(b.events).toEqual(["off tally", "on tally"]);
  expect(b.disk.get(`${DIR}/tally/main.js`)).toBe("new");
  expect(b.disk.get(`${DIR}/tally/data.json`)).toBe("mine");
  expect(b.disk.has(`${DIR}/tally/styles.css`)).toBe(false);
});

test("leaves a plugin that is turned off alone, and doesn't stop LAN Link itself", async () => {
  const off = device(old);
  expect(await installPlugin(off.app, await unpackPlugin(off.app, offer()), true, "lan-link")).toBe("turned off");
  const self = device(old, ["tally"]);
  expect(await installPlugin(self.app, await unpackPlugin(self.app, offer()), true, "tally")).toContain("restart");
  expect([...off.events, ...self.events]).toEqual([]);
});

test("puts the old version back when installing fails", async () => {
  const b = device(old, ["tally"]);
  const got = await unpackPlugin(b.app, offer());
  const { write } = b.adapter;
  b.adapter.write = async (p, text) => {
    if (text === "new") throw new Error("Disk full");
    return write(p, text);
  };
  await expect(installPlugin(b.app, got, true, "lan-link")).rejects.toThrow("Disk full");
  expect(Object.fromEntries(b.disk)).toEqual(old);
  expect(b.events).toEqual(["off tally", "on tally"]);
});

test.each(["../x", "..", ".hidden", "a/b", "a\\b", "x.", "", 5])("refuses the id %j", async (id) => {
  await expect(unpackPlugin(device().app, offer({ id }))).rejects.toThrow("Not a valid plugin");
});

test("refuses what can't work here", async () => {
  const { app } = device({ [`${DIR}/tally/manifest.json`]: manifest({ id: "Tally" }) });
  await expect(unpackPlugin(app, offer())).rejects.toThrow("already used by Tally");
  await expect(unpackPlugin(app, offer({ minAppVersion: "99.0.0" }))).rejects.toThrow("99.0.0");
  await expect(unpackPlugin(app, pack({ "manifest.json": manifest() }))).rejects.toThrow("Not a valid plugin");
  await expect(unpackPlugin(app, new TextEncoder().encode("null").buffer as ArrayBuffer)).rejects.toThrow("Not a valid plugin");
  platform.isMobile = true;
  await expect(unpackPlugin(app, offer({ isDesktopOnly: true }))).rejects.toThrow("computers");
});

test("names a BRAT repository only when it is clear which one", () => {
  const { app, plugins } = device();
  expect(bratRepo(app, "tally")).toBeNull();
  const brat = (pluginList: unknown) => (plugins.plugins["obsidian42-brat"] = { settings: { pluginList } });
  brat(["a/tally", "b/obsidian-tally"]);
  expect(bratRepo(app, "tally")).toBeNull();
  brat("changed format");
  expect(bratRepo(app, "tally")).toBeNull();
  brat([null, "Me/Tally-Plugin"]);
  expect(bratRepo(app, "tally")).toBe("Me/Tally-Plugin");
});
