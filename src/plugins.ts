import { App, FuzzyMatch, FuzzySuggestModal, Modal, Platform, PluginManifest, requireApiVersion, Setting } from "obsidian";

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
  /** Where it goes, and the version that is there now. */
  dir: string;
  current: string | null;
  identical: boolean;
}

export function installedPlugins(app: App): PluginManifest[] {
  return Object.values(registry(app).manifests).sort((a, b) => a.name.localeCompare(b.name));
}

const folderOf = (app: App, id: string) => registry(app).manifests[id]?.dir ?? `${app.vault.configDir}/plugins/${id}`;

/**
 * The repository BRAT has for a plugin. BRAT lists repositories without saying which plugin
 * each one is, so this goes by name and gives up if that isn't clear.
 */
export function bratRepo(app: App, id: string): string | null {
  const brat = registry(app).plugins["obsidian42-brat"] as { settings?: { pluginList?: unknown } } | undefined;
  const list = brat?.settings?.pluginList;
  if (!Array.isArray(list)) return null;
  const plain = (s: string) => s.toLowerCase().replace(/^obsidian-|-obsidian$|-plugin$/g, "");
  const found = list.filter((r) => isRepo(r) && plain(r.split("/")[1]) === plain(id));
  return found.length === 1 ? (found[0] as string) : null;
}

const isRepo = (r: unknown): r is string => typeof r === "string" && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(r);

async function readFiles(app: App, dir: string): Promise<Files> {
  const files: Files = {};
  for (const name of FILES) {
    if (await app.vault.adapter.exists(`${dir}/${name}`)) files[name] = await app.vault.adapter.read(`${dir}/${name}`);
  }
  return files;
}

export async function packPlugin(app: App, id: string): Promise<ArrayBuffer> {
  const files = await readFiles(app, folderOf(app, id));
  if (!files["manifest.json"] || !files["main.js"]) throw new Error("Some of its files are missing on this device");
  return new TextEncoder().encode(JSON.stringify({ files, repo: bratRepo(app, id) })).buffer as ArrayBuffer;
}

/** Checks what the other device sent. Throws if it can't be installed here. */
export async function unpackPlugin(app: App, data: ArrayBuffer): Promise<PluginOffer> {
  const { files: sent, repo } = parse(new TextDecoder().decode(data)) as { files?: Record<string, unknown>; repo?: unknown };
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
  return { manifest, files, repo: isRepo(repo) ? repo : null, dir, current, identical: FILES.every((f) => now[f] === files[f]) };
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

/** Picks one of the plugins installed here. */
export class PickPluginModal extends FuzzySuggestModal<PluginManifest> {
  constructor(app: App, to: string, private onPick: (plugin: PluginManifest) => void) {
    super(app);
    this.setPlaceholder(`Send a plugin to ${to}`);
  }
  getItems(): PluginManifest[] {
    return installedPlugins(this.app);
  }
  getItemText(p: PluginManifest): string {
    return p.name;
  }
  renderSuggestion(match: FuzzyMatch<PluginManifest>, el: HTMLElement): void {
    super.renderSuggestion(match, el);
    const repo = bratRepo(this.app, match.item.id);
    el.createEl("div", { cls: "lan-link-detail", text: `${match.item.version}${repo ? ` · BRAT: ${repo}` : ""}` });
  }
  onChooseItem(p: PluginManifest): void {
    this.onPick(p);
  }
}

/** Asks before installing. Anything but the install button means no. */
export class InstallModal extends Modal {
  private answer = { install: false, turnOn: true };

  constructor(app: App, private offer: PluginOffer, private from: string, private onAnswer: (a: { install: boolean; turnOn: boolean }) => void) {
    super(app);
  }

  onOpen(): void {
    const { manifest, current, repo } = this.offer;
    const short = (s: unknown) => String(s ?? "").slice(0, 100);
    const p = (text: string, cls?: string) => this.contentEl.createEl("p", { text, cls });
    this.setTitle(`Install ${short(manifest.name)}?`);
    p(`${this.from} wants to install this plugin here.`);
    p(`${short(manifest.id)} ${short(manifest.version)}${manifest.author ? `, by ${short(manifest.author)}` : ""}`, "lan-link-detail");
    if (current !== null) p(`It replaces version ${short(current)} on this device. Its settings are kept.`);
    p("Plugins can read and change everything in your vault. Only install it if you trust the sender.", "mod-warning");
    if (repo) p(`The sender gets it from BRAT. For updates, add ${repo} to BRAT here too.`);
    if (current === null) {
      new Setting(this.contentEl).setName("Turn it on now").addToggle((t) => t.setValue(true).onChange((v) => (this.answer.turnOn = v)));
    }
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Don't install").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText(current === null ? "Install" : "Replace")
          .setCta()
          .onClick(() => {
            this.answer.install = true;
            this.close();
          })
      );
  }

  onClose(): void {
    this.contentEl.empty();
    this.onAnswer(this.answer);
  }
}
