import { expect, test, vi } from "vitest";
import { readCaller } from "../src/once";
import { decode, encode, Signal } from "../src/signal";

vi.mock("obsidian", () => ({ Modal: class {}, Platform: {} }));

// The first packet a browser sent to a device that showed this name and password.
const PACKET =
  "000100702112a442453936734a5a463631523748000600307a4d4f593a6f6530744d337075314d486a32615935737266542b4c62565134674973716856456c76773162322b693938" +
  "c0570004000003e780290008f4acd351c4e867ca002400046e001eff0008001423af6a346236379ea5eb8b7097d95f43e0d57226802800048d0741d5";
const [ufrag, pwd] = ["zMOY", "rECKgYtS8VZ9HrsRpBeqU4D0"];
const packet = () => Uint8Array.from(PACKET.match(/../g)!, (h) => parseInt(h, 16));

test("reads the caller's fingerprint from a real packet", async () => {
  const caller = await readCaller(packet(), ufrag, pwd);
  expect(caller?.ufrag).toBe("oe0tM3pu1MHj2aY5srfT+LbVQ4gIsqhVElvw1b2+i98");
  expect(caller?.fingerprint).toMatch(/^A1:ED:2D:([0-9A-F]{2}:){28}DF$/);
});

test("ignores callers that don't know the password, and changed packets", async () => {
  expect(await readCaller(packet(), ufrag, "rECKgYtS8VZ9HrsRpBeqU4D1")).toBeNull();
  expect(await readCaller(packet(), "zMOZ", pwd)).toBeNull();
  const signed = PACKET.indexOf("00080014") / 2 + 24;
  for (let i = 0; i < signed; i++) {
    const changed = packet();
    changed[i] ^= 1;
    // The two bytes of the length are replaced for the check anyway.
    if (i !== 2 && i !== 3) expect(await readCaller(changed, ufrag, pwd), `byte ${i}`).toBeNull();
  }
});

test("copes with broken packets", async () => {
  for (let n = 0; n < packet().length - 8; n++) expect(await readCaller(packet().slice(0, n), ufrag, pwd)).toBeNull();
});

const offer: Signal = { type: "offer", id: "j9xob7", name: "PC", ufrag, pwd, fingerprint: Array(32).fill("AB").join(":"), candidates: [{ address: "192.168.1.5", port: 41444 }] };

test("codes for a single transfer say what happens, and older versions refuse them", () => {
  for (const once of ["send", "receive", "reply"] as const) expect(decode(encode({ ...offer, once }))).toEqual({ ...offer, once });
  expect(decode(encode(offer))).toEqual(offer);
  const raw = (s: Signal) => JSON.parse(atob(encode(s).replace(/-/g, "+").replace(/_/g, "/"))) as unknown[];
  expect([raw(offer)[0], raw({ ...offer, once: "send" })[0]]).toEqual([1, 2]);
  const unknown = btoa(JSON.stringify([2, 9, ...raw(offer).slice(2)]));
  expect(() => decode(unknown)).toThrow("different version");
});
