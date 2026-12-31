/** What other plugins on this device may do with one other device. */
interface Grant {
  every?: boolean;
  plugins: string[];
  at: number;
}

const MAX_DEVICES = 100;
const ID = /^[\w.-]{1,64}$/;

/**
 * Which plugins may use which device. A plugin gets the devices that were connected from it, and all else is up to
 * the user, in the LAN Link panel. Kept by device, so it also counts after reconnecting or scanning again.
 */
export class Access {
  private grants: Record<string, Grant> = {};

  constructor(private save: (grants: unknown) => void) {}

  load(raw: unknown): void {
    for (const [device, g] of Object.entries((raw ?? {}) as Record<string, Grant>)) {
      if (Array.isArray(g?.plugins)) this.grants[device] = { every: g.every === true, plugins: g.plugins.filter((p) => typeof p === "string"), at: Number(g.at) || 0 };
    }
  }

  allows(device: string, plugin: string): boolean {
    const g = this.grants[device];
    return !!g && (!!g.every || g.plugins.includes(plugin));
  }
  hasEvery(device: string): boolean {
    return !!this.grants[device]?.every;
  }
  /** The ones that were allowed one by one. */
  plugins(device: string): string[] {
    return this.grants[device]?.plugins ?? [];
  }

  set(device: string, plugin: string, on: boolean): void {
    const others = this.plugins(device).filter((p) => p !== plugin);
    this.put(device, { ...this.grants[device], plugins: on ? [...others, plugin] : others });
  }
  setEvery(device: string, every: boolean): void {
    this.put(device, { every, plugins: this.plugins(device) });
  }

  private put(device: string, grant: Omit<Grant, "at">): void {
    this.grants[device] = { ...grant, at: Date.now() };
    const newest = Object.entries(this.grants).sort(([, a], [, b]) => b.at - a.at);
    this.grants = Object.fromEntries(newest.slice(0, MAX_DEVICES));
    this.save(this.grants);
  }
}

/** The plugin that an id for a channel or for syncing belongs to. It is the plugin's id, or starts with it. */
export function ownerOf(id: string, installed: string[]): string {
  const owns = (p: string) => id === p || (id.startsWith(p) && !/[a-z0-9]/i.test(id[p.length]));
  return installed.filter(owns).sort((a, b) => b.length - a.length)[0] ?? id;
}

/**
 * The id of a pairing also says which plugin it is for, after a dot. Older versions take any id and repeat it in
 * their reply, so they can still be paired with.
 */
export function pairingId(plugin: string | null): string {
  const id = Math.random().toString(36).slice(2, 8);
  return plugin && ID.test(plugin) ? `${id}.${plugin}` : id;
}
export function pluginOf(pairing: string): string | null {
  const plugin = pairing.slice(pairing.indexOf(".") + 1);
  return pairing.includes(".") && ID.test(plugin) ? plugin : null;
}
