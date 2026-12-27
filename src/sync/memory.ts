import type { Key, SyncBefore } from "./types";

export interface Base {
  sum: string;
  data?: unknown;
}
/** A device to sync with. `base` is what both had when they were last the same. Only the leading device fills it. */
export interface Partner {
  name: string;
  last: number;
  base: Record<Key, Base>;
  /** Changes from it have to be accepted here first. */
  manual?: boolean;
  /** Changes that nobody wants here: what it was, and what it would be. They are asked about again when either changes. */
  skipped?: Record<Key, string>;
}
export interface Memory {
  /** The plugin in this vault on this device. */
  device: string;
  /** By `<LAN Link id>/<device>`. */
  partners: Record<string, Partner>;
  /** What was deleted here and when, or which key it has now. */
  gone: Record<Key, { at: number; to?: Key }>;
  /** What was taken out here, and stays on the other devices. */
  out: Record<Key, true>;
}

const YEAR = 366 * 24 * 3600_000;
export const isDevice = (x: unknown): x is string => typeof x === "string" && /^[a-z0-9-]{1,40}$/i.test(x);
export const newDevice = (): string => Array.from(crypto.getRandomValues(new Uint8Array(12)), (n) => (n % 36).toString(36)).join("");
/** Keys come from other devices too, and one could be "__proto__". */
export const table = <T>(from?: Record<string, T> | null): Record<string, T> => Object.assign(Object.create(null) as Record<string, T>, from ?? {});

export function readMemory(saved: unknown, before?: () => SyncBefore | null): Memory {
  let from = saved as Partial<Memory> | null;
  if (!from || typeof from !== "object" || !isDevice(from.device)) {
    const old = before?.();
    from = old && isDevice(old.device) ? { device: old.device, partners: old.partners, gone: old.gone, out: Object.fromEntries((old.out ?? []).map((k) => [k, true as const])) } : { device: newDevice() };
  }
  const memory: Memory = { device: from.device!, partners: table(), gone: table(), out: table(from.out) };
  for (const [key, p] of Object.entries(from.partners ?? {})) memory.partners[key] = { ...p, base: table(p.base), ...(p.skipped ? { skipped: table(p.skipped) } : {}) };
  const old = Date.now() - YEAR;
  for (const [k, g] of Object.entries(from.gone ?? {})) if (g.at >= old) memory.gone[k] = g;
  return memory;
}
