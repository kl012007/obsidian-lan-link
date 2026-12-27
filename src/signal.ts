// Packs the WebRTC handshake into a string short enough for a QR code.
// A full SDP is ~600+ characters of mostly boilerplate; only these fields vary.

export interface Signal {
  type: "offer" | "answer";
  /** Ties an answer to the offer it belongs to. */
  id: string;
  name: string;
  ufrag: string;
  pwd: string;
  /** SHA-256 DTLS fingerprint, hex pairs separated by colons. */
  fingerprint: string;
  candidates: { address: string; port: number }[];
  /** For an offer of a single transfer: what the device showing it does, or that it sends and needs a reply. */
  once?: "send" | "receive" | "reply";
}

const VERSION = 1;
/** Codes for a single transfer, since 0.9.0. Older versions ask for an update. */
const ONCE_VERSION = 2;
const ONCE_KINDS = ["send", "receive", "reply"] as const;
const MAX_CANDIDATES = 5;

/** Private IPv4, IPv6 ULA, or the .local names browsers use to mask private IPs. */
export function isLanAddress(a: string): boolean {
  return (
    /^10\./.test(a) ||
    /^192\.168\./.test(a) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(a) ||
    /^169\.254\./.test(a) ||
    /^f[cd][0-9a-f]{2}:/i.test(a) ||
    /^[0-9a-z-]+\.local$/i.test(a)
  );
}

export function fromSdp(type: Signal["type"], sdp: string, id: string, name: string): Signal {
  const field = (re: RegExp, what: string) => {
    const m = sdp.match(re);
    if (!m) throw new Error(`Connection details are missing the ${what}`);
    return m[1].trim();
  };
  const candidates: Signal["candidates"] = [];
  for (const m of sdp.matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ host/gim)) {
    if (isLanAddress(m[1])) candidates.push({ address: m[1], port: Number(m[2]) });
  }
  if (!candidates.length) {
    throw new Error("No Wi-Fi address found. Connect to Wi-Fi, turn off mobile data and any VPN, then try again.");
  }
  return {
    type,
    id,
    name,
    ufrag: field(/^a=ice-ufrag:(.+)$/m, "ICE name"),
    pwd: field(/^a=ice-pwd:(.+)$/m, "ICE password"),
    fingerprint: field(/^a=fingerprint:sha-256 (.+)$/im, "fingerprint"),
    candidates: candidates.slice(0, MAX_CANDIDATES),
  };
}

export function toSdp(s: Signal): string {
  const lines = [
    "v=0",
    "o=- 1 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    ...s.candidates.map(
      (c, i) => `a=candidate:${i + 1} 1 udp ${2122260223 - i * 256} ${c.address} ${c.port} typ host`
    ),
    `a=ice-ufrag:${s.ufrag}`,
    `a=ice-pwd:${s.pwd}`,
    `a=fingerprint:sha-256 ${s.fingerprint}`,
    `a=setup:${s.type === "offer" ? "actpass" : "active"}`,
    "a=mid:0",
    "a=sctp-port:5000",
    "a=max-message-size:65536",
  ];
  return lines.join("\r\n") + "\r\n";
}

export function encode(s: Signal): string {
  const json = JSON.stringify([
    s.once ? ONCE_VERSION : VERSION,
    s.once ? ONCE_KINDS.indexOf(s.once) : s.type === "offer" ? 0 : 1,
    s.id,
    s.name,
    s.ufrag,
    s.pwd,
    `${toBase64(s.fingerprint)}=`,
    ...s.candidates.slice(0, MAX_CANDIDATES).map((c) => `${c.address}|${c.port}`),
  ]);
  const utf8 = String.fromCharCode(...new TextEncoder().encode(json));
  return btoa(utf8).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Accepts a bare code or a whole obsidian://lan-link?c=... link. */
export function decode(input: string): Signal {
  const bad = new Error("That isn't a valid LAN Link code.");
  const text = input.trim();
  const code = text.match(/[?&]c=([\w-]+)/)?.[1] ?? text;
  let v: unknown;
  try {
    const raw = atob(code.replace(/-/g, "+").replace(/_/g, "/"));
    v = JSON.parse(new TextDecoder().decode(Uint8Array.from(raw, (c) => c.charCodeAt(0))));
  } catch {
    throw bad;
  }
  if (!Array.isArray(v) || v.length < 8 || !v.slice(2).every((x) => typeof x === "string")) throw bad;
  const once = v[0] === ONCE_VERSION ? ONCE_KINDS[v[1] as number] : undefined;
  if (v[0] !== VERSION && !once) throw new Error("The other device runs a different version of LAN Link.");
  const [, kind, id, name, ufrag, pwd, fp, ...cands] = v as [number, number, ...string[]];
  // These end up inside an SDP document, so nothing may smuggle in extra lines.
  if (!/^[\w+/-]+$/.test(ufrag) || !/^[\w+/-]+$/.test(pwd)) throw bad;
  let fingerprint: string;
  try {
    fingerprint = fromBase64(fp);
  } catch {
    throw bad;
  }
  const candidates = cands.slice(0, MAX_CANDIDATES).map((c) => {
    const [address, port] = c.split("|");
    if (!isLanAddress(address) || !/^[\w.:-]+$/.test(address) || !/^\d{1,5}$/.test(port ?? "")) throw bad;
    return { address, port: Number(port) };
  });
  const signal: Signal = { type: once || kind === 0 ? "offer" : "answer", id, name: cleanName(name), ufrag, pwd, fingerprint, candidates };
  return once ? { ...signal, once } : signal;
}

/** A SHA-256 fingerprint as 43 characters, all of which are allowed in an ICE user name. */
export function toBase64(fingerprint: string): string {
  return btoa(String.fromCharCode(...fingerprint.split(":").map((h) => parseInt(h, 16)))).replace(/=+$/, "");
}

export function fromBase64(text: string): string {
  return Array.from(atob(text), (c) => c.charCodeAt(0).toString(16).padStart(2, "0").toUpperCase()).join(":");
}

/** Device names are used in file names, so keep them safe for every platform. */
export function cleanName(name: string): string {
  return name.replace(/[\\/:*?"<>|#^[\]\x00-\x1f]/g, "").trim().slice(0, 30) || "other device";
}
