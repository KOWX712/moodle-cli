const ENCODER = new TextEncoder();
const CHALLENGE = ENCODER.encode("moodle-mcp-bearer-digest");
// Cache only server-configured verify keys (allowedDigests), never untrusted caller Bearer tokens.
const HMAC_VERIFY_KEYS = new Map<string, Promise<CryptoKey>>();
const MAX_CACHED_KEYS = 64;

export async function digestBearerToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", ENCODER.encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function readBearerToken(authorization: string | null): string | null {
  if (!authorization?.startsWith("Bearer ")) return null;
  const token = authorization.slice("Bearer ".length);
  if (!token || token.trim() !== token) return null;
  return token;
}

export async function verifySecret(secret: string, allowedDigests: Array<string | undefined>): Promise<boolean> {
  const candidateKey = await importHmacKey(await digestBearerToken(secret), "sign");
  if (!candidateKey) return false;
  const signature = await crypto.subtle.sign("HMAC", candidateKey, CHALLENGE);
  for (const allowed of allowedDigests) {
    const allowedKey = allowed ? await importHmacKey(allowed, "verify") : null;
    if (allowedKey && await crypto.subtle.verify("HMAC", allowedKey, signature, CHALLENGE)) return true;
  }
  return false;
}

export async function verifyBearerToken(authorization: string | null, allowedDigests: Array<string | undefined>): Promise<boolean> {
  const token = readBearerToken(authorization);
  if (!token) return false;
  return verifySecret(token, allowedDigests);
}

export const FILE_DOWNLOAD_URL_TTL_MS = 5 * 60 * 1000;
const FILE_DOWNLOAD_KEY_DOMAIN = "moodle-mcp-file-download-v1\0";
const FILE_DOWNLOAD_KEYS = new Map<string, Promise<CryptoKey>>();

export async function signFileDownloadUrl(options: {
  baseUrl: string;
  ref: string;
  secret: string;
  now?: number;
  ttlMs?: number;
}): Promise<{ url: string; expiresAt: string }> {
  const ref = options.ref.trim();
  if (!ref) throw new Error("A file ref is required to sign a download URL.");
  if (!options.secret) throw new Error("A signing secret is required to sign a download URL.");
  const url = new URL(options.baseUrl);
  const ttlMs = Math.max(1_000, options.ttlMs ?? FILE_DOWNLOAD_URL_TTL_MS);
  const exp = Math.floor(((options.now ?? Date.now()) + ttlMs) / 1000);
  const key = await importFileDownloadKey(options.secret);
  const payload = fileDownloadPayload(url.origin, ref, exp);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, ENCODER.encode(payload)));
  url.search = "";
  url.hash = "";
  url.searchParams.set("ref", ref);
  url.searchParams.set("exp", String(exp));
  url.searchParams.set("sig", toBase64Url(mac));
  return { url: url.toString(), expiresAt: new Date(exp * 1000).toISOString() };
}

export async function verifyFileDownloadSignature(options: {
  origin: string;
  ref: string;
  exp: string | null;
  sig: string | null;
  secrets: Array<string | undefined>;
  now?: number;
}): Promise<"valid" | "expired" | "invalid"> {
  const ref = options.ref.trim();
  const expRaw = options.exp?.trim() ?? "";
  const sigRaw = options.sig?.trim() ?? "";
  if (!ref || !/^\d{1,12}$/u.test(expRaw) || !/^[A-Za-z0-9_-]{32,128}$/u.test(sigRaw)) {
    return "invalid";
  }
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || exp <= 0) return "invalid";
  const sigBytes = fromBase64Url(sigRaw);
  if (!sigBytes || sigBytes.byteLength !== 32) return "invalid";
  const payload = ENCODER.encode(fileDownloadPayload(options.origin, ref, exp));
  let matched = false;
  for (const secret of options.secrets) {
    if (!secret) continue;
    const key = await importFileDownloadKey(secret);
    if (await crypto.subtle.verify("HMAC", key, sigBytes, payload)) {
      matched = true;
      break;
    }
  }
  if (!matched) return "invalid";
  return exp * 1000 > (options.now ?? Date.now()) ? "valid" : "expired";
}

function fileDownloadPayload(origin: string, ref: string, exp: number): string {
  return `v1\0${origin}\0${ref}\0${exp}`;
}

async function importFileDownloadKey(secret: string): Promise<CryptoKey> {
  let pending = FILE_DOWNLOAD_KEYS.get(secret);
  if (!pending) {
    pending = (async () => {
      const material = await crypto.subtle.digest("SHA-256", ENCODER.encode(`${FILE_DOWNLOAD_KEY_DOMAIN}${secret}`));
      return crypto.subtle.importKey("raw", material, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    })();
    pending.catch(() => {
      if (FILE_DOWNLOAD_KEYS.get(secret) === pending) FILE_DOWNLOAD_KEYS.delete(secret);
    });
    if (FILE_DOWNLOAD_KEYS.size >= MAX_CACHED_KEYS) FILE_DOWNLOAD_KEYS.clear();
    FILE_DOWNLOAD_KEYS.set(secret, pending);
  }
  return pending;
}

function toBase64Url(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    if (typeof Buffer !== "undefined") {
      const buf = Buffer.from(value, "base64url");
      return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    }
    const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

const QUERY_CREDENTIAL_NAMES = new Set(["access_token", "api_key", "apikey", "authorization", "bearer", "token"]);

export function hasQueryCredential(url: URL): boolean {
  return Array.from(url.searchParams.keys()).some((name) => QUERY_CREDENTIAL_NAMES.has(name.toLowerCase()));
}

async function importHmacKey(digest: string, usage: "sign" | "verify"): Promise<CryptoKey | null> {
  if (!/^[0-9a-f]{64}$/i.test(digest)) return null;
  const key = digest.toLowerCase();
  if (usage === "sign") {
    const bytes = new Uint8Array(32);
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Number.parseInt(key.slice(index * 2, index * 2 + 2), 16);
    }
    return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  }
  let pending = HMAC_VERIFY_KEYS.get(key);
  if (!pending) {
    const bytes = new Uint8Array(32);
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Number.parseInt(key.slice(index * 2, index * 2 + 2), 16);
    }
    const created = crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    created.catch(() => {
      if (HMAC_VERIFY_KEYS.get(key) === created) HMAC_VERIFY_KEYS.delete(key);
    });
    if (HMAC_VERIFY_KEYS.size >= MAX_CACHED_KEYS) HMAC_VERIFY_KEYS.clear();
    HMAC_VERIFY_KEYS.set(key, created);
    pending = created;
  }
  return pending;
}
