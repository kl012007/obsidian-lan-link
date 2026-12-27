import { App, normalizePath, TFile } from "obsidian";
import { hash } from "./link";

/**
 * Validates a path sent by the other device. Hidden folders are refused because
 * writing into .obsidian would let the other device install plugins here without asking (see plugins.ts).
 */
export function safePath(path: unknown): string {
  if (typeof path !== "string" || /[\x00-\x1f\\:*?"<>|]/.test(path)) throw new Error("Unsupported file name");
  const p = normalizePath(path);
  if (!p || p === "/" || p.split("/").some((s) => !s || s.startsWith("."))) throw new Error("Path not allowed");
  return p;
}

export async function hasSame(app: App, path: string, size: number, h: string): Promise<boolean> {
  const f = app.vault.getAbstractFileByPath(safePath(path));
  return f instanceof TFile && f.stat.size === size && hash(await app.vault.readBinary(f)) === h;
}

/** Saves without ever overwriting: a differing file gets a "(from ...)" sibling. */
export async function saveNew(app: App, path: string, data: ArrayBuffer, from: string): Promise<string> {
  const p = safePath(path);
  const slash = p.lastIndexOf("/");
  if (slash > 0) await ensureFolder(app, p.slice(0, slash));
  const dot = p.lastIndexOf(".");
  const [stem, ext] = dot > slash + 1 ? [p.slice(0, dot), p.slice(dot)] : [p, ""];
  let target = p;
  // adapter.exists also catches names differing only by case on case-insensitive storage.
  for (let n = 1; await app.vault.adapter.exists(target); n++) {
    target = `${stem} (from ${from}${n > 1 ? ` ${n}` : ""})${ext}`;
    const existing = app.vault.getAbstractFileByPath(target);
    if (existing instanceof TFile && existing.stat.size === data.byteLength) {
      if (hash(await app.vault.readBinary(existing)) === hash(data)) return target;
    }
  }
  await app.vault.createBinary(target, data);
  return target;
}

async function ensureFolder(app: App, folder: string): Promise<void> {
  let at = "";
  for (const part of folder.split("/")) {
    at = at ? `${at}/${part}` : part;
    if (!(await app.vault.adapter.exists(at))) await app.vault.createFolder(at);
  }
}
