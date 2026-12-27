import { App, Modal, Platform, PluginManifest, requestUrl, requireApiVersion, Setting } from "obsidian";

/** Obsidian's own plugin list. Not in the public API, so only what is used here. */
interface Registry {
  manifests: Record<string, PluginManifest>;
  plugins: Record<string, unknown>;
  enabledPlugins: Set<string>;
  loadManifests(): Promise<void>;
  enablePlugin(id: string): Promise<unknown>;
  enablePluginAndSave(id: string): Promise<unknown>;
  disablePlugin(id: string): Promise<unknown>;
}
const registry = (app: App) => (app as unknown as { plugins: Registry }).plugins;

/** Everything a plugin consists of. Its settings (data.json) are never sent: they can hold passwords and keys. */
const FILES = ["manifest.json", "main.js", "styles.css"] as const;
type Files = Partial<Record<(typeof FILES)[number], string>>;

/** A plugin that another device wants to install here, after checking it. */
export interface PluginOffer {
  manifest: PluginManifest;
  files: Files;
  /** Its GitHub repository, if the sender has it from BRAT. */
  repo: string | null;
  /** Whether BRAT here could take over updating it, already does, or isn't turned on. */
  brat: "can add" | "listed" | "off" | null;
  /** Where it goes, and the version that is there now. */
  dir: string;
  current: string | null;
  identical: boolean;
}

export function installedPlugins(app: App): PluginManifest[] {
  return Object.values(registry(app).manifests).sort((a, b) => a.name.localeCompare(b.name));
}

const folderOf = (app: App, id: string) => registry(app).manifests[id]?.dir ?? `${app.vault.configDir}/plugins/${id}`;

export const BRAT = "obsidian42-brat";

/** The parts of BRAT used here, as in its version 2.2.0. */
interface Brat {
  settings: { pluginList: unknown[]; pluginSubListFrozenVersion?: unknown };
  saveSettings(): Promise<void>;
}

/** BRAT, if it is turned on and still works the way this expects. */
function getBrat(app: App): Brat | null {
  const brat = registry(app).plugins[BRAT] as Partial<Brat> | undefined;
  return Array.isArray(brat?.settings?.pluginList) && typeof brat.saveSettings === "function" ? (brat as Brat) : null;
}

const bratList = (app: App) => (getBrat(app)?.settings.pluginList ?? []).filter(isRepo);
const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What the user said about plugins whose repository isn't clear, and which ones they could choose from. */
const REPOS_KEY = "lan-link-brat-repos";
type Answers = Record<string, { repo: string | null; among: string[] } | undefined>;
const answers = (app: App) => (app.loadLocalStorage(REPOS_KEY) as Answers | null) ?? {};

/** Which plugin each repository has, as far as looked up. BRAT itself doesn't record it. */
const IDS_KEY = "lan-link-brat-ids";
const repoIds = (app: App) => (app.loadLocalStorage(IDS_KEY) as Record<string, string | undefined> | null) ?? {};
let lookup: Promise<void> | null = null;

/**
 * Looks up which plugins BRAT's repositories have, once for each. Names can't tell:
 * "obsidian-money" may well have a plugin called "kese". This is the only thing LAN Link
 * uses the internet for, and everything still works without it.
 */
export function lookUpRepos(app: App): Promise<void> {
  return (lookup ??= (async () => {
    const known = repoIds(app);
    const found = await Promise.all(bratList(app).filter((r) => !known[r]).map(async (r) => [r, await fetchId(r)] as const));
    const fresh = found.filter(([, id]) => id);
    if (fresh.length) app.saveLocalStorage(IDS_KEY, { ...known, ...Object.fromEntries(fresh) });
  })().finally(() => (lookup = null)));
}

async function fetchId(repo: string): Promise<string | null> {
  try {
    const request = requestUrl({ url: `https://raw.githubusercontent.com/${repo}/HEAD/manifest.json`, throw: false });
    // On a Wi-Fi without internet this could otherwise take very long to fail.
    const answer = await Promise.race([request, new Promise<null>((done) => setTimeout(() => done(null), 4000))]);
    const id = answer?.status === 200 ? parse(answer.text).id : null;
    return typeof id === "string" ? id : null;
  } catch {
    return null; // offline, or a private repository
  }
}

/**
 * The repository BRAT has for a plugin: the one that was looked up, or else the one
 * with a matching name, or else what the user answered before.
 */
export function bratRepo(app: App, id: string): string | null {
  const ids = repoIds(app);
  const list = bratList(app);
  const sure = list.find((r) => ids[r] === id);
  if (sure) return sure;
  const unknown = list.filter((r) => !ids[r]);
  const plain = (s: string) => s.toLowerCase().replace(/^obsidian-|-obsidian$|-plugin$/g, "");
  const found = unknown.filter((r) => plain(r.split("/")[1]) === plain(id));
  if (found.length === 1) return found[0];
  const said = answers(app)[id]?.repo;
  return said && unknown.includes(said) ? said : null;
}

/**
 * Like bratRepo, but asks if it isn't clear. A wrong guess is worse than a question:
 * BRAT installs whatever plugin a listed repository has. Undefined if the user closes the question.
 */
export async function findRepo(app: App, { id, name }: PluginManifest): Promise<string | null | undefined> {
  const known = bratRepo(app, id);
  if (known) return known;
  const taken = installedPlugins(app).map((p) => bratRepo(app, p.id));
  const among = bratList(app).filter((r) => !repoIds(app)[r] && !taken.includes(r));
  const before = answers(app)[id];
  if (among.every((r) => before?.among.includes(r))) return null;
  const repo = await new Promise<string | null | undefined>((done) => new PickRepoModal(app, name, among, done).open());
  if (repo !== undefined) app.saveLocalStorage(REPOS_KEY, { ...answers(app), [id]: { repo, among } });
  return repo;
}

/** Has BRAT keep a plugin updated, the way its own "Add beta plugin" does. */
async function addToBrat(app: App, repo: string): Promise<void> {
  const brat = getBrat(app);
  if (!brat) throw new Error("BRAT is not turned on");
  const { settings } = brat;
  if (bratList(app).some((r) => sameRepo(r, repo))) return;
  settings.pluginList = [repo, ...settings.pluginList];
  const versions = settings.pluginSubListFrozenVersion;
  if (Array.isArray(versions)) settings.pluginSubListFrozenVersion = [{ repo, version: "latest" }, ...versions.filter((v) => v?.repo !== repo)];
  await brat.saveSettings();
}

const isRepo = (r: unknown): r is string => typeof r === "string" && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(r);

async function readFiles(app: App, dir: string): Promise<Files> {
  const files: Files = {};
  for (const name of FILES) {
    if (await app.vault.adapter.exists(`${dir}/${name}`)) files[name] = await app.vault.adapter.read(`${dir}/${name}`);
  }
  return files;
}

export async function packPlugin(app: App, id: string, repo: string | null): Promise<ArrayBuffer> {
  const files = await readFiles(app, folderOf(app, id));
  if (!files["manifest.json"] || !files["main.js"]) throw new Error("Some of its files are missing on this device");
  return new TextEncoder().encode(JSON.stringify({ files, repo })).buffer as ArrayBuffer;
}

/** Checks what the other device sent. Throws if it can't be installed here. */
export async function unpackPlugin(app: App, data: ArrayBuffer): Promise<PluginOffer> {
  const { files: sent, repo: from } = parse(new TextDecoder().decode(data)) as { files?: Record<string, unknown>; repo?: unknown };
  const repo = isRepo(from) ? from : null;
  const brat = !repo ? null : !getBrat(app) ? "off" : bratList(app).some((r) => sameRepo(r, repo)) ? "listed" : "can add";
  const files: Files = {};
  for (const name of FILES) {
    const text = sent?.[name];
    if (typeof text === "string") files[name] = text;
  }
  const manifest = parse(files["manifest.json"] ?? "") as unknown as PluginManifest;
  const { id, name, version, minAppVersion } = manifest;
  // The id becomes a folder name, so nothing that could lead out of the plugins folder.
  if (typeof id !== "string" || !/^[a-z0-9]([\w.-]{0,98}[\w-])?$/i.test(id)) throw new Error("Not a valid plugin");
  if (!files["main.js"] || typeof name !== "string" || typeof version !== "string") throw new Error("Not a valid plugin");
  if (manifest.isDesktopOnly && Platform.isMobile) throw new Error("It only works on computers");
  if (typeof minAppVersion === "string" && !requireApiVersion(minAppVersion)) throw new Error(`It needs Obsidian ${minAppVersion} or newer`);

  const dir = folderOf(app, id);
  const now = await readFiles(app, dir);
  let current: string | null = null;
  if (now["manifest.json"]) {
    let old: Partial<PluginManifest> = {};
    try {
      old = parse(now["manifest.json"]);
    } catch {
      // A broken install; replacing it is the way to fix it.
    }
    // Where upper and lower case are the same, this could be some other plugin's folder.
    if (old.id && old.id !== id) throw new Error(`Its folder is already used by ${old.id}`);
    current = String(old.version ?? "unknown");
  }
  return { manifest, files, repo, brat, dir, current, identical: FILES.every((f) => now[f] === files[f]) };
}

function parse(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object") return value as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  throw new Error("Not a valid plugin");
}

/** Does what the user agreed to. Returns a sentence about the result. */
export async function acceptPlugin(app: App, offer: PluginOffer, answer: InstallAnswer, ownId: string): Promise<string> {
  const label = labelOf(offer);
  const notes: string[] = [];
  if (!offer.identical) notes.push(await installPlugin(app, offer, answer.turnOn, ownId));
  if (offer.repo && offer.brat === "can add" && answer.brat) {
    try {
      await addToBrat(app, offer.repo);
      notes.push("added to BRAT for updates");
    } catch (e) {
      console.error("LAN Link", e);
      notes.push(`but couldn't add ${offer.repo} to BRAT`);
    }
  }
  return [offer.identical ? `${label} was already there` : `Installed ${label}`, ...notes.filter(Boolean)].join(", ");
}

export const labelOf = ({ manifest }: PluginOffer) => `${manifest.name} ${manifest.version}`.slice(0, 100);

/**
 * Installs a plugin the user has agreed to. One that is already here keeps its settings and
 * stays on or off as it was. Returns what the user should know about the result, if anything.
 */
export async function installPlugin(app: App, offer: PluginOffer, turnOn: boolean, ownId: string): Promise<string> {
  const plugins = registry(app);
  const { id } = offer.manifest;
  const wasOn = plugins.enabledPlugins.has(id);
  const isSelf = id === ownId; // stopping LAN Link would drop the connection half way
  const old = await readFiles(app, offer.dir);
  if (wasOn && !isSelf) await plugins.disablePlugin(id);
  try {
    await writeFiles(app, offer.dir, offer.files);
  } catch (e) {
    if (old["manifest.json"]) await writeFiles(app, offer.dir, old).catch(() => undefined);
    if (wasOn && !isSelf) await plugins.enablePlugin(id);
    throw e;
  }
  if (isSelf) return "restart Obsidian to finish";
  await plugins.loadManifests();
  if (wasOn) await plugins.enablePlugin(id);
  else if (turnOn && offer.current === null) await plugins.enablePluginAndSave(id);
  else return "turned off";
  return plugins.plugins[id] ? "" : "but it didn't start";
}

async function writeFiles(app: App, dir: string, files: Files): Promise<void> {
  const { adapter } = app.vault;
  if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
  for (const name of FILES) {
    const text = files[name];
    if (text !== undefined) await adapter.write(`${dir}/${name}`, text);
    else if (await adapter.exists(`${dir}/${name}`)) await adapter.remove(`${dir}/${name}`);
  }
}

/**
 * Picks any number of the plugins installed here. Not one of Obsidian's own pickers: those
 * take a single item, and open the keyboard on phones, where it covers most of the list.
 */
export class PickPluginsModal extends Modal {
  private picked = new Set<PluginManifest>();

  constructor(app: App, private to: string, private onPick: (plugins: PluginManifest[]) => void) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(`Send plugins to ${this.to}`);
    const search = this.contentEl.createEl("input", { type: "search", placeholder: "Search", cls: "lan-link-search" });
    if (Platform.isMobile) {
      // Can't get the focus while the window opens, so the keyboard stays away until it is tapped.
      search.disabled = true;
      window.setTimeout(() => (search.disabled = false), 300);
    } else search.focus();

    const list = this.contentEl.createDiv({ cls: "lan-link-list" });
    const rows = installedPlugins(this.app).map((p) => {
      const el = list.createEl("label", { cls: "lan-link-row" });
      const box = el.createEl("input", { type: "checkbox" });
      box.addEventListener("change", () => {
        if (box.checked) this.picked.add(p);
        else this.picked.delete(p);
        update();
      });
      const text = el.createDiv();
      text.createDiv({ text: p.name });
      const detail = text.createDiv({ cls: "lan-link-detail" });
      const describe = () => {
        const repo = bratRepo(this.app, p.id);
        detail.setText(`${p.version}${repo ? ` · BRAT: ${repo}` : ""}`);
      };
      describe();
      return { el, describe, words: `${p.name} ${p.id}`.toLowerCase() };
    });
    void lookUpRepos(this.app).then(() => rows.forEach((r) => r.describe()));
    search.addEventListener("input", () => {
      const query = search.value.trim().toLowerCase();
      for (const { el, words } of rows) el.toggle(words.includes(query));
    });

    let update = () => {};
    new Setting(this.contentEl).addButton((b) => {
      b.setCta().onClick(() => {
        this.close();
        this.onPick([...this.picked]);
      });
      update = () => {
        const n = this.picked.size;
        b.setButtonText(n > 1 ? `Send ${n} plugins` : "Send").setDisabled(!n);
      };
      update();
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Asks which of BRAT's repositories a plugin is from. Undefined if closed without an answer. */
class PickRepoModal extends Modal {
  private answer: string | null | undefined;

  constructor(app: App, private name: string, private repos: string[], private onPick: (repo: string | null | undefined) => void) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(`Which BRAT repository is ${this.name} from?`);
    const list = this.contentEl.createDiv({ cls: "lan-link-list" });
    for (const repo of [null, ...this.repos]) {
      const button = list.createEl("button", { text: repo ?? `None, ${this.name} is not from BRAT` });
      button.addEventListener("click", () => {
        this.answer = repo;
        this.close();
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
    this.onPick(this.answer);
  }
}

export interface InstallAnswer {
  accepted: boolean;
  turnOn: boolean;
  /** Add its repository to BRAT. */
  brat: boolean;
}

/** Asks before installing. Anything but the main button means no. */
export class InstallModal extends Modal {
  private answer: InstallAnswer = { accepted: false, turnOn: true, brat: true };

  constructor(app: App, private offer: PluginOffer, private from: string, private onAnswer: (a: InstallAnswer) => void) {
    super(app);
  }

  onOpen(): void {
    const { manifest, current, repo, brat, identical } = this.offer;
    const short = (s: unknown) => String(s ?? "").slice(0, 100);
    const p = (text: string, cls?: string) => this.contentEl.createEl("p", { text, cls });
    this.setTitle(identical ? `Update ${short(manifest.name)} with BRAT?` : `Install ${short(manifest.name)}?`);
    p(identical ? `${this.from} sent this plugin. You already have the same version, but BRAT doesn't update it yet.` : `${this.from} wants to install this plugin here.`);
    p(`${short(manifest.id)} ${short(manifest.version)}${manifest.author ? `, by ${short(manifest.author)}` : ""}`, "lan-link-detail");
    if (current !== null && !identical) p(`It replaces version ${short(current)} on this device. Its settings are kept.`);
    p("Plugins can read and change everything in your vault. Only install it if you trust the sender.", "mod-warning");
    if (brat === "off") p(`The sender gets it from BRAT, which isn't turned on here. For updates, turn BRAT on and add ${repo}.`);
    if (current === null) {
      new Setting(this.contentEl).setName("Turn it on now").addToggle((t) => t.setValue(true).onChange((v) => (this.answer.turnOn = v)));
    }
    if (brat === "can add") {
      const text = `BRAT will install new versions from ${repo}.`;
      if (identical) p(text);
      else new Setting(this.contentEl).setName("Update it with BRAT").setDesc(text).addToggle((t) => t.setValue(true).onChange((v) => (this.answer.brat = v)));
    }
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(identical ? "Not now" : "Don't install").onClick(() => this.close()))
      .addButton((b) => {
        b.setButtonText(identical ? "Add to BRAT" : current === null ? "Install" : "Replace")
          .setCta()
          .setDisabled(true)
          .onClick(() => {
            this.answer.accepted = true;
            this.close();
          });
        // Several plugins are asked about one after another. A double tap must not accept the next one too.
        window.setTimeout(() => b.setDisabled(false), 700);
      });
  }

  onClose(): void {
    this.contentEl.empty();
    this.onAnswer(this.answer);
  }
}
