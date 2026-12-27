/** What plugins see of the sync engine. Nothing in this folder needs Obsidian. */

/** Another device, as LAN Link knows it. */
export interface SyncPeer {
  readonly id: string;
  readonly name: string;
}

/** What tells one item from another. The same item has the same key on every device. */
export type Key = string;

export interface SyncEntry {
  /** Different whenever the item is different, and the same on every device that has the same. */
  sum: string;
  /** When it was last changed, in milliseconds. Only counts if two devices changed the same thing. */
  at: number;
}

export interface SyncChange<U> {
  key: Key;
  /** The key that it had here until now, if that is another one. The item is here under this key. */
  from?: Key;
  /** The checksum of what is here now. Empty if nothing is. If it is something else by now, leave it alone. */
  was: string;
  /** Null to delete it, and with it everything that has it as its parent. */
  unit: U | null;
  /** Both devices changed it and it couldn't be merged, so what is here gets lost. Worth keeping a copy of. */
  replaced: boolean;
}

/** The data of a plugin. It decides what an item is, and is the only one that writes any. */
export interface SyncStore<U = unknown> {
  /** Everything that is here. Null for something that is here but can't be read right now: nobody touches it then. */
  read(): Promise<ReadonlyMap<Key, SyncEntry | null>>;
  get(key: Key): U | undefined | Promise<U | undefined>;
  /** Everything from another device goes through this first. Null if anything about it is wrong. */
  check(key: Key, value: unknown): U | null;
  sum(key: Key, unit: U): string;
  /** Only needed if the key comes from what is in the item, and so can change. */
  keyOf?(unit: U): Key;
  /** What `merge` needs to know later about how this was when both devices had the same. Checksums are enough, and small. */
  base?(key: Key, unit: U): unknown;
  /**
   * Puts together what two devices did since `base`, which is undefined if that isn't known. Null if it can't be done,
   * then the newer one stays. Without this function that is always so.
   */
  merge?(key: Key, base: unknown, mine: U, theirs: U, theirsNewer: boolean): U | null;
  /** The item that this one is a part of. It goes away together with it. An item with parts can't get another key. */
  parent?(key: Key): Key | undefined;
  /** Makes these changes, all at once if it can. What fails is tried again in the next round. */
  write(changes: SyncChange<U>[], from: SyncPeer): Promise<void>;
}

/** What was agreed on with other devices before the plugin used this engine, so that nobody has to start again. */
export interface SyncBefore {
  /** The id that this plugin gave itself in this vault on this device. */
  device: string;
  /** By `<LAN Link id>/<device>`, or `?/<device>` if the first isn't known. */
  partners: Record<string, { name: string; last: number; manual?: boolean; skipped?: Record<Key, string>; base: Record<Key, { sum: string; data?: unknown }> }>;
  gone?: Record<Key, { at: number; to?: Key }>;
  out?: Key[];
}

export interface SyncSettings {
  /** False stops all syncing, but messages still arrive. */
  on: boolean;
  /** False only syncs after `syncNow`, here or on the other device. */
  auto: boolean;
  /** False keeps what another device deleted. */
  deletions: boolean;
}

export interface SyncOptions<U = unknown> {
  store: SyncStore<U>;
  /** "ask": syncs with a device once both have turned it on for the other. "all": with every connected device that has the plugin. */
  partners: "ask" | "all";
  /** Raise it when the data changes so much that older versions of the plugin would lose something. They don't sync with each other then. */
  format?: number;
  /** For data that can always be merged without knowing how it was before, and where nothing is ever deleted. Nothing is remembered then. */
  additive?: boolean;
  settings?: Partial<SyncSettings>;
  before?: () => SyncBefore | null;
  /** Something about the devices changed, so a screen that shows them has to be drawn again. */
  changed?(): void;
  /** Another device turned on syncing with this one. Answer with `setSync` or `decline`. */
  asked?(from: SyncDevice): void;
  /** Both are the same now, or as much as they can be. */
  synced?(from: SyncDevice, result: { received: number; removed: number; left: number }): void;
  /** Changes wait to be accepted here, because the device is set to manual. */
  waiting?(from: SyncDevice): void;
  /** Something that the plugin itself sent, with `tell`. */
  heard?(kind: string, data: unknown, from: SyncDevice): void;
  /** Whether to take in something that the plugin itself sends. Asked before it arrives. */
  takes?(kind: string, from: SyncDevice): boolean;
  /** A device is there, and has the plugin. Also called when it comes back. */
  met?(from: SyncDevice): void;
}

/**
 * absent: the plugin isn't running there. old, newer: it has another version, which doesn't fit. off: nobody turned on
 * syncing. asked: the other device did. waiting: this one did. declined: the other one said no. review: changes wait to
 * be accepted here.
 */
export type SyncState = "absent" | "old" | "newer" | "off" | "asked" | "waiting" | "declined" | "syncing" | "synced" | "review" | "failed";

export interface SyncDevice extends SyncPeer {
  /** The id of the plugin in the vault that is open there. Empty until it says hello. */
  device: string;
  state: SyncState;
  /** When both last had the same. 0 for never. */
  last: number;
  /** Changes from it have to be accepted here. */
  manual: boolean;
  /** Keys of changes that wait to be accepted here. */
  waiting: Key[];
  /** Keys of changes that nobody wanted here. */
  skipped: Key[];
  /** How many items can't be the same on both, for example because a name isn't allowed on one of them. */
  left: number;
  /** Four digits that are the same on both devices, to tell apart devices with the same name. */
  code: string;
}

/** What a plugin gets from `api.sync(id, options)`. */
export interface LanLinkSync<U = unknown> {
  /** The id of the plugin in this vault on this device. Empty until `ready`. */
  readonly device: string;
  /** Resolves once it has read what it remembers. Everything else can be called before that. */
  readonly ready: Promise<void>;
  /** The devices that are connected now. */
  readonly devices: SyncDevice[];
  /** Devices that syncing is on for, but that aren't here now. */
  readonly away: { key: string; name: string; last: number }[];

  /** Something may have changed here. Call it as often as you like, best a moment after the last change. */
  touch(): void;
  /** Someone deleted this here. Without being told, the engine takes it for missing, and gets it back. */
  deleted(keys: Key | Key[]): void;
  /** The same item has another key now. What was changed about it elsewhere finds its way. */
  moved(from: Key, to: Key): void;
  /** It isn't here any more, but stays on the other devices, and isn't brought back. */
  left(key: Key): void;

  /** Syncs now. Returns false if there is nobody to sync with. */
  syncNow(peer?: string): boolean;
  configure(settings: Partial<SyncSettings>): void;
  /** Turns syncing with a device on or off, if `partners` is "ask". */
  setSync(peer: string, on: boolean): void;
  decline(peer: string): void;
  /** Forgets a device that isn't here, by its key in `away`. */
  forget(key: string): void;

  /** Changes from this device wait to be accepted here. */
  setManual(peer: string, on: boolean): void;
  /** What would change. A unit is null if it would be deleted. */
  held(peer: string): Map<Key, U | null>;
  accept(peer: string, keys: Key[]): Promise<void>;
  /** Leaves these as they are here, until either device changes them again. */
  skip(peer: string, keys: Key[]): void;
  unskip(peer: string): void;

  /** Sends anything that can be JSON, of any size, to the same plugin. Resolves to whether it arrived. */
  tell(peer: string, kind: string, data: unknown): Promise<boolean>;
  /** Runs something while no sync is writing. */
  quietly<T>(run: () => Promise<T>): Promise<T>;
  /** Stops it, for example when the plugin is turned off. */
  close(): void;
}
