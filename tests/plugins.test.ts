import type { App } from "obsidian";
import { beforeEach, expect, test, vi } from "vitest";
import { acceptPlugin, bratRepo, findRepo, installPlugin, lookUpRepos, packPlugin, unpackPlugin } from "../src/plugins";

const picker = vi.hoisted(() => ({ shown: [] as unknown[], choice: null as string | null | undefined }));
const github = vi.hoisted(() => ({ repos: null as Record<string, string> | null, asked: [] as string[] }));
const platform = vi.hoisted(() => ({ isMobile: false }));
vi.mock("obsidian", () => ({
  // The only one opened here asks about a repository.
  Modal: class {
    open() {
      picker.shown.push((this as any).repos);
      (this as any).onPick(picker.choice);
    }
  },
  requestUrl: async ({ url }: { url: string }) => {
    if (!github.repos) throw new Error("offline");
    const repo = url.slice("https://raw.githubusercontent.com/".length, -"/HEAD/manifest.json".length);
    github.asked.push(repo);
    return github.repos[repo] ? { status: 200, text: JSON.stringify({ id: github.repos[repo] }) } : { status: 404, text: "404: Not Found" };
  },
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
  const local: Record<string, unknown> = {};
  const storage = { loadLocalStorage: (k: string) => local[k] ?? null, saveLocalStorage: (k: string, v: unknown) => void (local[k] = v) };
  return { app: { ...storage, plugins, vault: { configDir: ".obsidian", adapter } } as unknown as App, disk, events, plugins, adapter };
}

const manifest = (more = {}) => JSON.stringify({ id: "tally", name: "Tally", version: "2.0.0", ...more });
const pack = (files: Record<string, unknown>, repo?: unknown) => new TextEncoder().encode(JSON.stringify({ files, repo })).buffer as ArrayBuffer;
const offer = (more = {}) => pack({ "manifest.json": manifest(more), "main.js": "new" });

/** Turns on BRAT, with these repositories in its list. */
function addBrat(to: ReturnType<typeof device>, pluginList: unknown, more = {}) {
  const brat = { settings: { pluginList, pluginSubListFrozenVersion: [] as unknown, ...more }, saveSettings: vi.fn(async () => undefined) };
  to.plugins.plugins["obsidian42-brat"] = brat;
  return brat;
}
const yes = { accepted: true, turnOn: true, brat: true };

beforeEach(() => {
  platform.isMobile = false;
  picker.shown = [];
  github.repos = null;
  github.asked = [];
});

test("sends the plugin and its BRAT repository, but not its settings", async () => {
  const a = device({ [`${DIR}/odd-folder/manifest.json`]: manifest(), [`${DIR}/odd-folder/main.js`]: "new", [`${DIR}/odd-folder/data.json`]: "SECRET" });
  await a.plugins.loadManifests();
  addBrat(a, ["me/obsidian-tally", "me/other"]);
  const data = await packPlugin(a.app, "tally", bratRepo(a.app, "tally"));
  expect(new TextDecoder().decode(data)).not.toContain("SECRET");

  const b = device();
  const got = await unpackPlugin(b.app, data);
  expect(got).toMatchObject({ repo: "me/obsidian-tally", brat: "off", current: null, identical: false });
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
  const d = device();
  const { app } = d;
  expect(bratRepo(app, "tally")).toBeNull();
  addBrat(d, ["a/tally", "b/obsidian-tally"]);
  expect(bratRepo(app, "tally")).toBeNull();
  addBrat(d, "changed format");
  expect(bratRepo(app, "tally")).toBeNull();
  addBrat(d, [null, "Me/Tally-Plugin"]);
  expect(bratRepo(app, "tally")).toBe("Me/Tally-Plugin");
});

test("asks once which repository a plugin is from, if the name doesn't tell", async () => {
  const d = device({ [`${DIR}/tally/manifest.json`]: manifest(), [`${DIR}/notes/manifest.json`]: manifest({ id: "notes", name: "Notes" }) });
  await d.plugins.loadManifests();
  const [notes, tally] = ["notes", "tally"].map((id) => d.plugins.manifests[id] as Parameters<typeof findRepo>[1]);
  addBrat(d, ["me/obsidian-notes"]);
  expect(await findRepo(d.app, tally)).toBeNull(); // the only repository is for something else
  expect(picker.shown).toEqual([]);

  addBrat(d, ["me/obsidian-notes", "me/odd"]);
  picker.choice = undefined; // closing the question is not an answer
  expect(await findRepo(d.app, tally)).toBeUndefined();
  picker.shown = [];
  picker.choice = null;
  expect([await findRepo(d.app, tally), await findRepo(d.app, tally), await findRepo(d.app, notes)]).toEqual([null, null, "me/obsidian-notes"]);
  expect(picker.shown).toEqual([["me/odd"]]);

  addBrat(d, ["me/obsidian-notes", "me/odd", "me/new"]); // a new repository could be it
  picker.choice = "me/new";
  expect([await findRepo(d.app, tally), await findRepo(d.app, tally)]).toEqual(["me/new", "me/new"]);
  expect(picker.shown).toHaveLength(2);
});

const fromBrat = () => pack({ "manifest.json": manifest(), "main.js": "new" }, "me/obsidian-tally");

test("adds the repository to BRAT so the plugin gets updates", async () => {
  const b = device();
  const frozen = { repo: "me/other", version: "1.0.0" };
  const brat = addBrat(b, ["me/other"], { pluginSubListFrozenVersion: [frozen] });
  const got = await unpackPlugin(b.app, fromBrat());
  expect(got.brat).toBe("can add");
  expect(await acceptPlugin(b.app, got, yes, "lan-link")).toBe("Installed Tally 2.0.0, added to BRAT for updates");
  expect(brat.settings).toEqual({
    pluginList: ["me/obsidian-tally", "me/other"],
    pluginSubListFrozenVersion: [{ repo: "me/obsidian-tally", version: "latest" }, frozen],
  });
  expect(brat.saveSettings).toHaveBeenCalledOnce();
  expect((await unpackPlugin(b.app, fromBrat())).brat).toBe("listed");
});

test("adds a plugin to BRAT that is already installed, without reinstalling it", async () => {
  const b = device({ [`${DIR}/tally/manifest.json`]: manifest(), [`${DIR}/tally/main.js`]: "new" }, ["tally"]);
  const brat = addBrat(b, []);
  const got = await unpackPlugin(b.app, fromBrat());
  expect(got).toMatchObject({ identical: true, brat: "can add" });
  expect(await acceptPlugin(b.app, got, yes, "lan-link")).toBe("Tally 2.0.0 was already there, added to BRAT for updates");
  expect(brat.settings.pluginList).toEqual(["me/obsidian-tally"]);
  expect(b.events).toEqual([]);
});

test("leaves BRAT alone when told to, when already listed, or when it is off", async () => {
  const b = device();
  const brat = addBrat(b, []);
  await acceptPlugin(b.app, await unpackPlugin(b.app, fromBrat()), { ...yes, brat: false }, "lan-link");
  brat.settings.pluginList = ["Me/Obsidian-Tally"];
  await acceptPlugin(b.app, await unpackPlugin(b.app, fromBrat()), yes, "lan-link");
  expect(brat.saveSettings).not.toHaveBeenCalled();
  expect(await acceptPlugin(device().app, await unpackPlugin(device().app, fromBrat()), yes, "lan-link")).toBe("Installed Tally 2.0.0");
});

test("still installs when BRAT can't be changed", async () => {
  const b = device();
  addBrat(b, []).saveSettings.mockRejectedValue(new Error("no"));
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  expect(await acceptPlugin(b.app, await unpackPlugin(b.app, fromBrat()), yes, "lan-link")).toBe("Installed Tally 2.0.0, but couldn't add me/obsidian-tally to BRAT");
  error.mockRestore();
});

/** Kese comes from obsidian-money, and My Places from obsidian-places. */
async function withKese(list: string[]) {
  const ids = ["kese", "my-places", "store"];
  const d = device(Object.fromEntries(ids.map((id) => [`${DIR}/${id}/manifest.json`, manifest({ id, name: id })])));
  await d.plugins.loadManifests();
  addBrat(d, list);
  const find = async (id: string) => {
    await lookUpRepos(d.app);
    return findRepo(d.app, d.plugins.manifests[id] as Parameters<typeof findRepo>[1]);
  };
  return { d, find };
}

test("looks up plugins that are called differently from their repository", async () => {
  github.repos = { "me/obsidian-money": "kese", "me/obsidian-places": "my-places" };
  const { d, find } = await withKese(Object.keys(github.repos));
  expect([await find("kese"), await find("my-places"), await find("store")]).toEqual(["me/obsidian-money", "me/obsidian-places", null]);
  expect(picker.shown).toEqual([]);
  expect(github.asked).toEqual(Object.keys(github.repos)); // once each
  github.repos = null; // remembered when offline
  expect(bratRepo(d.app, "kese")).toBe("me/obsidian-money");
});

test("what was looked up wins over names and earlier answers", async () => {
  const { d, find } = await withKese(["me/obsidian-money", "me/obsidian-store"]);
  picker.choice = "me/obsidian-money";
  expect([await find("my-places"), await find("store")]).toEqual(["me/obsidian-money", "me/obsidian-store"]); // offline, both wrong
  github.repos = { "me/obsidian-money": "kese", "me/obsidian-store": "something-else" };
  expect([await find("my-places"), await find("store"), await find("kese")]).toEqual([null, null, "me/obsidian-money"]);
  expect(bratRepo(d.app, "store")).toBeNull();
});

test("asks only about repositories that couldn't be looked up", async () => {
  github.repos = { "me/obsidian-money": "kese" };
  const { find } = await withKese(["me/obsidian-money", "me/private"]);
  picker.choice = null;
  expect(await find("store")).toBeNull();
  expect(picker.shown).toEqual([["me/private"]]);
});
