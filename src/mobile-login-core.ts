import { parseMoodleErrorHtml } from "./scraper.js";
import { siteUrl } from "./site-root.js";
import {
  FUNC_GET_SITE_INFO,
  FUNC_MOBILE_AUTOLOGIN_KEY,
  FUNC_MOBILE_PUBLIC_CONFIG,
  LOGIN_TOKEN_PATH,
  MOBILE_AUTOLOGIN_PATH,
  MOBILE_LAUNCH_PATH,
  MOBILE_SERVICE_SHORTNAME,
  MOBILE_URL_SCHEME,
  MOBILE_USER_AGENT,
  MOODLE_SESSION_COOKIE_PREFIX,
  SERVICE_NOLOGIN_PATH,
  WEBSERVICE_REST_PATH,
} from "./constants.js";

/**
 * Moodle's own mobile-app login bridge, used here as a durable renewal channel.
 *
 * A one-time browser sign-in yields a MoodleSession cookie. While it is valid we
 * ask `launch.php` for a Web Service token, which does not expire the way a
 * session does. From then on `tool_mobile_get_autologin_key` plus `autologin.php`
 * mint a fresh MoodleSession cookie on demand with no browser and no cookie
 * store involved. That is the unattended renewal a cookie reader can never do.
 *
 * The whole path is HTTP only, so it lives in a runtime-neutral module the
 * Worker can share. It only works where the site enables the mobile web service;
 * unavailable features return null; transport failures during minting throw so
 * callers can keep the token and retry later.
 */

export interface MobileToken {
  wstoken: string;
  privatetoken?: string;
}

export interface MintedSession {
  cookie: { name: string; value: string; source: string };
}

export interface MobileLoginResult {
  token: MobileToken;
  siteUrl: string;
}

export interface MobileSiteInfo {
  userid: number;
  username?: string;
  fullname?: string;
  sitename?: string;
  siteurl?: string;
  lang?: string;
}

/** A refusal from one of Moodle's mobile-login endpoints, carrying Moodle's errorcode. */
export class MobileLoginError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "MobileLoginError";
    this.code = code;
  }
}

/**
 * How a session on this site keeps going. The mobile token is the only renewal that
 * needs nobody, so it wins wherever the site offers it; every surface (auth status,
 * the Worker's readiness, deploy, coverage) reports it under this one name.
 */
export type SessionRenewal = "mobile_token" | "sign_in";

/** How Moodle's own app signs in (`typeoflogin`): a password form in the app, or a browser. */
export type AppLogin = "app" | "browser" | "embedded";

/** What the site says about signing in, read without a session. */
export interface SiteAuthProfile {
  webServices: boolean;
  mobileService: boolean;
  appLogin?: AppLogin;
  /** What a new session here can expect, before any token has been captured. */
  renewal: SessionRenewal;
  /** Custom app-launch URL advertised by `tool_mobile_get_public_config`, when same-origin. */
  launchUrl?: string;
  /** Site root (`httpswwwroot` or `wwwroot`) advertised by `tool_mobile_get_public_config`. */
  siteUrl?: string;
}

export interface LaunchTokenExpectation {
  siteUrls: readonly string[];
  passport: string;
}

const APP_LOGIN: Record<number, AppLogin> = { 1: "app", 2: "browser", 3: "embedded" };

type Fetcher = typeof fetch;

/**
 * `launch.php` base64-encodes `siteid:::wstoken[:::privatetoken]` into the token
 * redirect, where `siteid = md5(wwwroot . passport)`. Parse both tokens back out;
 * the private token is what later unlocks the autologin key.
 */
export function parseLaunchToken(location: string, expected?: LaunchTokenExpectation): MobileToken | null {
  const match = /token=([^&#]+)/.exec(location);
  if (!match) return null;
  let decoded: string;
  try {
    // Strip trailing slashes some browsers append to authority-form custom URLs,
    // matching Moodle App's `getCustomURLTokenData`. Use atob rather than Buffer
    // because the Worker runs this without Node compatibility.
    const raw = decodeURIComponent(match[1]).replace(/\/+$/u, "");
    const binary = atob(raw);
    decoded = new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
  const parts = decoded.split(":::");
  // [siteid, wstoken] or [siteid, wstoken, privatetoken].
  if (parts.length < 2 || !parts[1]) return null;
  if (expected && !matchesLaunchSignature(parts[0], expected.siteUrls, expected.passport)) {
    return null;
  }
  return { wstoken: parts[1], privatetoken: parts[2] || undefined };
}

/**
 * Call `tool_mobile_get_public_config` anonymously. Moodle marks it `loginrequired: false`
 * and serves it through `service-nologin.php`, which never runs require_login, so a site
 * that forces SSO still answers. Redirects are not followed: a redirect here means the
 * address is not a Moodle install root, and following it would turn the POST into a GET.
 */
export async function fetchPublicConfig(
  baseUrl: string,
  fetchImpl: Fetcher = fetch,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  const url = new URL(siteUrl(baseUrl, SERVICE_NOLOGIN_PATH));
  url.searchParams.set("info", FUNC_MOBILE_PUBLIC_CONFIG);
  const body = JSON.stringify([{ index: 0, methodname: FUNC_MOBILE_PUBLIC_CONFIG, args: {} }]);
  const response = await fetchImpl(url.toString(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    redirect: "manual",
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) return null;
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return null;
  }
  const data = Array.isArray(payload) ? (payload[0] as { error?: unknown; data?: unknown } | undefined) : undefined;
  if (!data || data.error || !data.data || typeof data.data !== "object") return null;
  return data.data as Record<string, unknown>;
}

/** Read the site's public sign-in facts from `tool_mobile_get_public_config`, without signing in. */
export async function readSiteAuthProfile(
  baseUrl: string,
  fetchImpl: Fetcher = fetch,
): Promise<SiteAuthProfile | null> {
  let config: Record<string, unknown> | null;
  try {
    config = await fetchPublicConfig(baseUrl, fetchImpl);
  } catch {
    return null;
  }
  if (!config) return null;
  const mobileService = config.enablemobilewebservice === 1 || config.enablemobilewebservice === true;
  // typeoflogin describes the app's sign-in, so it means nothing while the app is shut
  // out: an SSO-only site with the service off still reports 1 ("app").
  const appLogin = mobileService && typeof config.typeoflogin === "number" ? APP_LOGIN[config.typeoflogin] : undefined;
  const launchUrl = typeof config.launchurl === "string" && isSameOriginHttpUrl(baseUrl, config.launchurl)
    ? config.launchurl
    : undefined;
  const rawSiteUrl = typeof config.httpswwwroot === "string" && config.httpswwwroot
    ? config.httpswwwroot
    : typeof config.wwwroot === "string" && config.wwwroot
      ? config.wwwroot
      : undefined;
  const advertisedSiteUrl = rawSiteUrl && isHttpUrl(rawSiteUrl) ? rawSiteUrl.replace(/\/+$/u, "") : undefined;
  return {
    webServices: config.enablewebservices === 1 || config.enablewebservices === true,
    mobileService,
    ...(appLogin ? { appLogin } : {}),
    renewal: mobileService ? "mobile_token" : "sign_in",
    ...(launchUrl ? { launchUrl } : {}),
    ...(advertisedSiteUrl ? { siteUrl: advertisedSiteUrl } : {}),
  };
}

/**
 * Sign in with Moodle's own app credential endpoint (`/login/token.php`) and
 * return the durable Web Service token plus the private token that unlocks
 * cookie renewal. This is the same request the Moodle app sends on first login.
 */
export async function loginWithMobileCredentials(
  baseUrl: string,
  username: string,
  password: string,
  fetchImpl: Fetcher = fetch,
): Promise<MobileLoginResult> {
  const user = username.trim();
  if (!user || !password) {
    throw new MobileLoginError("Username and password are required.", "missingcredentials");
  }
  // Never transmit credentials over cleartext HTTP: Moodle withholds the
  // renewal private token over HTTP anyway.
  let parsedBase: URL;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    throw new MobileLoginError(`Invalid Moodle site URL: ${baseUrl}.`, "invalidurl");
  }
  if (parsedBase.protocol !== "https:") {
    throw new MobileLoginError("Native login requires HTTPS.", "httpsrequired");
  }
  let loginSiteUrl = baseUrl;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const url = new URL(siteUrl(loginSiteUrl, LOGIN_TOKEN_PATH));
    const form = new URLSearchParams({
      username: user,
      password,
      service: MOBILE_SERVICE_SHORTNAME,
    });
    let response: Response;
    try {
      response = await fetchImpl(url.toString(), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": MOBILE_USER_AGENT },
        body: form.toString(),
        redirect: "manual",
      });
    } catch {
      throw new MobileLoginError(`Could not reach Moodle at ${loginSiteUrl}.`, "network");
    }
    if (response.status >= 300 && response.status < 400) {
      throw new MobileLoginError(`Moodle redirected the login request (HTTP ${response.status}).`, "redirect");
    }
    if (!response.ok) {
      throw new MobileLoginError(`Moodle returned HTTP ${response.status} from /login/token.php.`, `http_${response.status}`);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new MobileLoginError("Moodle returned a non-JSON response from /login/token.php.", "nonjsondata");
    }
    const data = isRecord(payload) ? payload : {};
    if (typeof data.token === "string" && data.token) {
      return {
        token: {
          wstoken: data.token,
          ...(typeof data.privatetoken === "string" && data.privatetoken ? { privatetoken: data.privatetoken } : {}),
        },
        siteUrl: loginSiteUrl,
      };
    }
    const code = typeof data.errorcode === "string" ? data.errorcode : undefined;
    // Moodle rejects a host that does not match wwwroot; the app retries once with www toggled.
    if (code === "requirecorrectaccess" && attempt === 0) {
      loginSiteUrl = toggleWww(loginSiteUrl);
      continue;
    }
    const message = typeof data.error === "string" && data.error
      ? data.error
      : code
        ? `Moodle login failed (${code}).`
        : "Moodle did not return a login token.";
    throw new MobileLoginError(message, code ?? "invalidresponse");
  }
  throw new MobileLoginError("Moodle declined the login attempt.", "requirecorrectaccess");
}

/** Read the token owner's profile with `core_webservice_get_site_info`. */
export async function fetchMobileSiteInfo(
  baseUrl: string,
  wstoken: string,
  fetchImpl: Fetcher = fetch,
): Promise<MobileSiteInfo> {
  const url = new URL(siteUrl(baseUrl, WEBSERVICE_REST_PATH));
  url.searchParams.set("moodlewsrestformat", "json");
  url.searchParams.set("wsfunction", FUNC_GET_SITE_INFO);
  // Keep wstoken in the POST body (matching Moodle App's CoreWSProvider) so the
  // durable credential never appears in access logs or redirect URLs.
  const form = new URLSearchParams({ wstoken, wsfunction: FUNC_GET_SITE_INFO });
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": MOBILE_USER_AGENT },
      body: form.toString(),
      redirect: "manual",
    });
  } catch {
    throw new MobileLoginError(`Could not reach Moodle at ${baseUrl}.`, "network");
  }
  if (response.status >= 300 && response.status < 400) {
    throw new MobileLoginError(`Moodle redirected the site info request (HTTP ${response.status}).`, "redirect");
  }
  if (!response.ok) {
    throw new MobileLoginError(`Moodle returned HTTP ${response.status} for site info.`, `http_${response.status}`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new MobileLoginError("Moodle returned a non-JSON response for site info.", "nonjsondata");
  }
  if (!isRecord(payload)) {
    throw new MobileLoginError("Moodle returned an invalid site info response.", "invalidresponse");
  }
  if ("exception" in payload || typeof payload.errorcode === "string") {
    const code = typeof payload.errorcode === "string" ? payload.errorcode : undefined;
    const message = typeof payload.message === "string" && payload.message
      ? payload.message
      : `Moodle rejected the Web Service token${code ? ` (${code})` : ""}.`;
    throw new MobileLoginError(message, code);
  }
  const userid = typeof payload.userid === "number" ? payload.userid : Number(payload.userid);
  if (!Number.isInteger(userid) || userid <= 0) {
    throw new MobileLoginError("Moodle did not return the token owner's userid.", "invalidresponse");
  }
  return {
    userid,
    ...(typeof payload.username === "string" ? { username: payload.username } : {}),
    ...(typeof payload.fullname === "string" ? { fullname: payload.fullname } : {}),
    ...(typeof payload.sitename === "string" ? { sitename: payload.sitename } : {}),
    ...(typeof payload.siteurl === "string" ? { siteurl: payload.siteurl } : {}),
    ...(typeof payload.lang === "string" ? { lang: payload.lang } : {}),
  };
}

function toggleWww(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.hostname = url.hostname.startsWith("www.") ? url.hostname.slice(4) : `www.${url.hostname}`;
  return url.toString().replace(/\/+$/u, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The app-launch URL that redirects a signed-in browser back with a mobile token. */
export function mobileLaunchUrl(
  baseUrl: string,
  passport: string = randomPassport(),
  scheme: string = MOBILE_URL_SCHEME,
  customLaunchUrl?: string,
): string {
  const target = customLaunchUrl && isSameOriginHttpUrl(baseUrl, customLaunchUrl)
    ? customLaunchUrl
    : siteUrl(baseUrl, MOBILE_LAUNCH_PATH);
  const url = new URL(target);
  url.searchParams.set("service", MOBILE_SERVICE_SHORTNAME);
  url.searchParams.set("passport", passport);
  url.searchParams.set("urlscheme", scheme);
  return url.toString();
}

/**
 * Trade a live MoodleSession cookie for a durable mobile Web Service token.
 * Returns null when the site does not offer the mobile service.
 */
export async function fetchMobileToken(
  baseUrl: string,
  cookie: { name: string; value: string },
  fetchImpl: Fetcher = fetch,
  customLaunchUrl?: string,
): Promise<MobileToken | null> {
  const url = new URL(mobileLaunchUrl(baseUrl, randomPassport(), MOBILE_URL_SCHEME, customLaunchUrl));

  let response: Response;
  try {
    // A MoodleMobile user agent keeps us on Moodle's Android redirect branch,
    // which returns the token in a Location header. The redirect targets a
    // custom URL scheme that no HTTP client can follow, so read it manually.
    response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: { "user-agent": MOBILE_USER_AGENT, cookie: `${cookie.name}=${cookie.value}` },
      redirect: "manual",
    });
  } catch {
    return null;
  }

  const location = response.headers.get("location");
  if (location) {
    await response.body?.cancel();
    return parseLaunchToken(location);
  }
  // Some builds render the launch link inline instead of redirecting, and sites
  // with `forcedurlscheme` emit their own scheme instead of `moodlecli://`.
  const html = await response.text().catch(() => "");
  const inline = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^"'\s]*token=[^"'\s]+/.exec(html);
  return inline ? parseLaunchToken(inline[0]) : null;
}

/**
 * Mint a fresh MoodleSession cookie from a stored mobile token, no browser
 * involved. Returns null when Moodle answered no (the mobile service was turned
 * off, the token revoked), so the caller can fall back to a real login. Throws
 * when Moodle could not be reached or did not answer, which says nothing about
 * the token.
 */
export async function mintSessionFromMobileToken(
  baseUrl: string,
  userid: number,
  token: MobileToken,
  fetchImpl: Fetcher = fetch,
  options: { strict?: boolean } = {},
): Promise<MintedSession | null> {
  if (!token.privatetoken) return null;
  const strict = options.strict === true;
  const autologin = await requestAutologinKey(baseUrl, token, fetchImpl, strict);
  if (!autologin) return null;
  return exchangeAutologinKey(baseUrl, userid, autologin.key, fetchImpl, strict, autologin.autologinUrl);
}

async function requestAutologinKey(
  baseUrl: string,
  token: MobileToken,
  fetchImpl: Fetcher,
  strict: boolean,
): Promise<{ key: string; autologinUrl?: string } | null> {
  const url = new URL(siteUrl(baseUrl, WEBSERVICE_REST_PATH));
  url.searchParams.set("moodlewsrestformat", "json");
  url.searchParams.set("wsfunction", FUNC_MOBILE_AUTOLOGIN_KEY);

  // Send wstoken and privatetoken in the POST body (matching Moodle App) so
  // neither credential is exposed in URLs or server access logs.
  const form = new URLSearchParams({
    wstoken: token.wstoken,
    wsfunction: FUNC_MOBILE_AUTOLOGIN_KEY,
    privatetoken: token.privatetoken ?? "",
  });
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": MOBILE_USER_AGENT },
      body: form.toString(),
      redirect: "manual",
    });
  } catch {
    throw new MobileLoginError(`Could not reach Moodle at ${baseUrl}.`, "network");
  }
  if (response.status >= 300 && response.status < 400) {
    throw new MobileLoginError(`Moodle redirected the autologin key request (HTTP ${response.status}).`, "redirect");
  }
  if (!response.ok) {
    throw new MobileLoginError(`Moodle returned HTTP ${response.status} for an autologin key`, `http_${response.status}`);
  }
  // Not JSON is a proxy or maintenance page rather than Moodle's answer; let it throw.
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new MobileLoginError("Moodle returned a non-JSON response for an autologin key.", "nonjsondata");
  }
  // A REST fault comes back as { exception, errorcode, message }; a success as { key, autologinurl }.
  // The lockout is Moodle's per-user rate limit, which another client minting first can
  // trip; it says the token is fine but busy.
  if (isRecord(payload) && typeof payload.errorcode === "string") {
    if (payload.errorcode === "autologinkeygenerationlockout") {
      throw new MobileLoginError("Moodle allows one autologin key per user every six minutes", payload.errorcode);
    }
    if (strict) {
      throw new MobileLoginError(
        typeof payload.message === "string" && payload.message ? payload.message : "Moodle refused the autologin key request.",
        payload.errorcode,
      );
    }
    return null;
  }
  if (!isRecord(payload) || "exception" in payload) {
    if (strict) {
      throw new MobileLoginError(
        isRecord(payload) && typeof payload.message === "string" && payload.message
          ? payload.message
          : "Moodle did not return an autologin key.",
        isRecord(payload) && typeof payload.errorcode === "string" ? payload.errorcode : "missingautologinkey",
      );
    }
    return null;
  }
  const key = payload.key;
  if (typeof key === "string" && key) {
    const autologinUrl = typeof payload.autologinurl === "string" && isSameOriginHttpUrl(baseUrl, payload.autologinurl)
      ? payload.autologinurl
      : undefined;
    return { key, ...(autologinUrl ? { autologinUrl } : {}) };
  }
  if (strict) throw new MobileLoginError("Moodle did not return an autologin key.", "missingautologinkey");
  return null;
}

async function exchangeAutologinKey(
  baseUrl: string,
  userid: number,
  key: string,
  fetchImpl: Fetcher,
  strict: boolean,
  autologinUrl?: string,
): Promise<MintedSession | null> {
  const url = new URL(autologinUrl ?? siteUrl(baseUrl, MOBILE_AUTOLOGIN_PATH));
  url.searchParams.set("userid", String(userid));
  url.searchParams.set("key", key);

  // autologin.php replies with a 3xx and Set-Cookie; read the header directly
  // rather than following the redirect so we can capture the new cookie.
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: { "user-agent": MOBILE_USER_AGENT },
      redirect: "manual",
    });
  } catch {
    throw new MobileLoginError(`Could not reach Moodle at ${baseUrl}.`, "network");
  }
  if (response.status >= 500) {
    throw new MobileLoginError(`Moodle returned HTTP ${response.status} for autologin`, `http_${response.status}`);
  }

  const value = extractSessionCookie(response);
  if (value) return { cookie: { name: value.name, value: value.value, source: "mobile-token" } };
  // A Moodle redirect can clear the cookie after refusing the key. An arbitrary
  // successful HTML page says nothing about the token and must remain retryable.
  if (response.status >= 300 && response.status < 400) {
    if (strict) throw new MobileLoginError("Moodle did not set a session cookie on autologin.", "nocookie");
    return null;
  }
  const refusal = parseMoodleErrorHtml(await response.text());
  if (refusal?.code) {
    if (strict) throw new MobileLoginError(refusal.message || `Moodle refused autologin (${refusal.code}).`, refusal.code);
    return null;
  }
  throw new Error(`Moodle did not return an autologin result (HTTP ${response.status})`);
}

function extractSessionCookie(response: Response): { name: string; value: string } | null {
  const headers = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie") ?? ""].filter(Boolean);
  // Apply Set-Cookie headers in order like a browser: PHP can emit an initial
  // anonymous session cookie before session_regenerate_id sets the logged-in one.
  let found: { name: string; value: string } | null = null;
  for (const header of headers) {
    const match = new RegExp(`(${MOODLE_SESSION_COOKIE_PREFIX}\\w*)=([^;\\s]+)`).exec(header);
    if (!match || !match[2]) continue;
    if (match[2] === "deleted") {
      if (found?.name === match[1]) found = null;
    } else {
      found = { name: match[1], value: match[2] };
    }
  }
  return found;
}

export function randomPassport(): string {
  // The app generates a random passport per launch; any value works for us.
  return (Math.random() * 1_000).toFixed(10);
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function isSameOriginHttpUrl(baseUrl: string, candidate: string): boolean {
  try {
    const base = new URL(baseUrl);
    const target = new URL(candidate);
    return (target.protocol === "https:" || target.protocol === "http:") && target.origin === base.origin;
  } catch {
    return false;
  }
}

function matchesLaunchSignature(signature: string, siteUrls: readonly string[], passport: string): boolean {
  const normalized = signature.toLowerCase();
  const candidates = new Set<string>();
  for (const raw of siteUrls) {
    const trimmed = raw.replace(/\/+$/u, "");
    if (!trimmed) continue;
    candidates.add(trimmed);
    // Match Moodle App's validateBrowserSSOLogin: check the opposite scheme in
    // case a TLS-terminating proxy advertises http:// in $CFG->wwwroot.
    if (trimmed.startsWith("https://")) candidates.add(`http://${trimmed.slice(8)}`);
    else if (trimmed.startsWith("http://")) candidates.add(`https://${trimmed.slice(7)}`);
  }
  for (const site of candidates) {
    if (md5Hex(`${site}${passport}`) === normalized) return true;
  }
  return false;
}

const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);

/** Runtime-neutral RFC 1321 MD5 (Web Crypto omits MD5, and this module runs in Workers). */
export function md5Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = (((bytes.length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLen >>> 0, true);
  view.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let offset = 0; offset < paddedLen; offset += 64) {
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i += 1) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) & 15;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) & 15;
      }
      const m = view.getUint32(offset + g * 4, true);
      const sum = (a + f + MD5_K[i]! + m) >>> 0;
      const shift = MD5_SHIFTS[i]!;
      const rotated = ((sum << shift) | (sum >>> (32 - shift))) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotated) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new DataView(new ArrayBuffer(16));
  out.setUint32(0, a0, true);
  out.setUint32(4, b0, true);
  out.setUint32(8, c0, true);
  out.setUint32(12, d0, true);
  return Array.from(new Uint8Array(out.buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
