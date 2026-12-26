import type { Credentials } from "./link";
import { decode, Signal } from "./signal";

/**
 * How reconnecting works without a server:
 *
 * Phones get a new random port each time Obsidian opens, so there is no fixed
 * address to return to. Instead, while connected, each device opens a spare
 * "standby" connection that waits for the other one, and sends over its details.
 * If the link drops, or one app restarts, that device dials the other's standby.
 * The standby only accepts the encryption identity (certificate) it paired with.
 *
 * If Obsidian is closed on both devices, both standbys are gone and they have
 * to be paired again.
 */
export interface ResumeRecord {
  name: string;
  /** The other device's standby, packed like a QR code. */
  code: string;
  credentials: Credentials;
  savedAt: number;
}

const MAX_AGE = 24 * 60 * 60 * 1000;

export function parseRecord(raw: unknown): { record: ResumeRecord; offer: Signal } | null {
  const r = raw as ResumeRecord | null;
  if (!r || typeof r.code !== "string" || !validCredentials(r.credentials)) return null;
  if (!(Date.now() - r.savedAt < MAX_AGE)) return null;
  try {
    const offer = decode(r.code);
    return offer.type === "offer" ? { record: r, offer } : null;
  } catch {
    return null;
  }
}

/** These end up inside an SDP document, so only plain characters are allowed. */
export function validCredentials(c: unknown): c is Credentials {
  const { ufrag, pwd } = (c ?? {}) as Credentials;
  return typeof ufrag === "string" && typeof pwd === "string" && /^\w{4,64}$/.test(ufrag) && /^\w{22,64}$/.test(pwd);
}

export function newCredentials(): Credentials {
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");
  return { ufrag: hex.slice(0, 8), pwd: hex.slice(8) };
}

/**
 * This device's encryption identity. It has to survive a restart for the other
 * device to recognise us. The browser never reveals the private key, even here.
 */
export async function loadCertificate(): Promise<RTCCertificate> {
  const make = () =>
    RTCPeerConnection.generateCertificate({
      name: "ECDSA",
      namedCurve: "P-256",
      expires: 365 * 24 * 60 * 60 * 1000,
    } as EcKeyGenParams);
  try {
    const saved = (await dbGet("certificate")) as RTCCertificate | undefined;
    if (saved && saved.expires > Date.now() + 2 * MAX_AGE) return saved;
    const fresh = await make();
    await dbPut("certificate", fresh);
    return fresh;
  } catch (e) {
    // Still fine for this session; only reconnecting after a restart is lost.
    console.warn("LAN Link: could not store this device's identity", e);
    return make();
  }
}

/**
 * IndexedDB rather than localStorage: these writes reach the disk at once, while
 * localStorage can lose the last few minutes when a phone kills the app.
 */
async function withStore<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const opening = indexedDB.open("lan-link", 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore("state");
  const db = await request(opening);
  try {
    const tx = db.transaction("state", mode, { durability: "strict" });
    const finished = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    const result = await request(run(tx.objectStore("state")));
    await finished;
    return result;
  } finally {
    db.close();
  }
}

export const dbGet = (key: string): Promise<unknown> => withStore("readonly", (s) => s.get(key));
export const dbPut = (key: string, value: unknown): Promise<unknown> => withStore("readwrite", (s) => s.put(value, key));

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
