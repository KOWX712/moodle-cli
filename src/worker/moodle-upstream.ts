import type {
  MoodleSessionUpstream,
  SessionCandidate,
  SessionTouchResult,
  SessionValidationFailure,
  SessionValidationSuccess,
} from "./session-broker.js";
import { fetchMobileSiteInfo, fetchMobileToken, mintSessionFromMobileToken, readSiteAuthProfile, type MobileToken } from "../mobile-login-core.js";
import { isSiteLoginUrl, isSiteUrl, sameSiteRoot, siteRootPath, siteUrl } from "../site-root.js";

const DASHBOARD_PATH = "/my/";
const AJAX_PATH = "/lib/ajax/service.php";
const SESSION_TOUCH = "core_session_touch";
const SESSION_TIME_REMAINING = "core_session_time_remaining";
const MINT_DEADLINE_MS = 30_000;
const MAX_VALIDATE_REDIRECTS = 5;

export class FetchMoodleSessionUpstream implements MoodleSessionUpstream {
  /** The Moodle site root (MOODLE_ORIGIN): origin plus install path, no trailing slash. */
  private readonly root: string;
  private readonly fetchImpl: typeof fetch;

  constructor(root: string, fetchImpl?: typeof fetch) {
    this.root = `${new URL(root).origin}${siteRootPath(root)}`;
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async validate(candidate: SessionCandidate): Promise<SessionValidationSuccess | SessionValidationFailure> {
    if (!sameSiteRoot(candidate.moodleOrigin, this.root)) return { valid: false, code: "SESSION_INVALID" };
    const signal = AbortSignal.timeout(30_000);
    let url = siteUrl(this.root, DASHBOARD_PATH);
    let cookieValue = candidate.cookieValue;
    let rotatedCookie: string | undefined;
    let response: Response | undefined;
    // Moodle 4/5 commonly redirects /my/ -> /my/courses.php (303) when the
    // default homepage is My courses. Follow bounded same-site non-login hops
    // while still treating login or off-site SSO redirects as expired.
    for (let hop = 0; hop <= MAX_VALIDATE_REDIRECTS; hop += 1) {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: { cookie: `${candidate.cookieName}=${cookieValue}` },
        redirect: "manual",
        signal,
      });
      const updated = cookieFromResponse(response, candidate.cookieName);
      if (updated) {
        cookieValue = updated;
        rotatedCookie = updated;
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location || hop === MAX_VALIDATE_REDIRECTS) return { valid: false, code: "SESSION_EXPIRED" };
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          return { valid: false, code: "SESSION_EXPIRED" };
        }
        if (!isSiteUrl(this.root, next) || isSiteLoginUrl(this.root, next)) {
          return { valid: false, code: "SESSION_EXPIRED" };
        }
        url = next.toString();
        continue;
      }
      break;
    }
    if (!response) return { valid: false, code: "SESSION_EXPIRED" };
    if (response.status >= 500) throw new Error(`Moodle returned HTTP ${response.status}.`);
    if (!response.ok) return { valid: false, code: "SESSION_INVALID" };

    const html = await response.text();
    if (/name=["']username["']/i.test(html) && /name=["']password["']/i.test(html)) {
      return { valid: false, code: "SESSION_EXPIRED" };
    }
    const sesskey = firstMatch(html, [
      /"sesskey"\s*:\s*"([^"]+)"/,
      /\bsesskey\s*:\s*'([^']+)'/,
      /name=["']sesskey["'][^>]*value=["']([^"']+)["']/i,
    ]);
    if (!sesskey) return { valid: false, code: "SESSION_EXPIRED" };
    const userId = firstMatch(html, [
      /"userid"\s*:\s*(\d+)/,
      /data-userid=["'](\d+)["']/i,
      /\buserid\s*:\s*['"]?(\d+)/,
    ]);
    if (!userId || !Number.isSafeInteger(Number(userId)) || Number(userId) <= 0) return { valid: false, code: "SESSION_INVALID" };
    return {
      valid: true,
      sesskey,
      moodleUserId: Number(userId),
      remainingSeconds: null,
      ...(rotatedCookie ? { rotatedCookie } : {}),
    };
  }

  // Mirrors the CLI: a site that says no is not asked, and one whose public config
  // cannot be read still gets one launch attempt.
  async captureMobileToken(cookie: { name: string; value: string }): Promise<MobileToken | null> {
    // Optional renewal setup must not hold the owner login or OAuth verification queue.
    const signal = AbortSignal.timeout(30_000);
    const fetchImpl: typeof fetch = (input, init) => this.fetchImpl(input, { ...init, signal });
    const profile = await readSiteAuthProfile(this.root, fetchImpl);
    signal.throwIfAborted();
    if (profile && !profile.mobileService) return null;
    const token = await fetchMobileToken(this.root, cookie, fetchImpl, profile?.launchUrl);
    signal.throwIfAborted();
    return token;
  }

  async verifyMobileTokenUser(token: MobileToken): Promise<number | null> {
    const signal = AbortSignal.timeout(30_000);
    const fetchImpl: typeof fetch = (input, init) => this.fetchImpl(input, { ...init, signal });
    try {
      const info = await fetchMobileSiteInfo(this.root, token.wstoken, fetchImpl);
      signal.throwIfAborted();
      return info.userid;
    } catch {
      return null;
    }
  }

  // One deadline for both requests: every tool call waits on a renewal in flight, so a
  // Moodle that stops answering must not hold them past it. Throws on the deadline and
  // other transport failures, which leave the token in place.
  async mintSession(moodleUserId: number, token: MobileToken): Promise<{ name: string; value: string } | null> {
    const signal = AbortSignal.timeout(MINT_DEADLINE_MS);
    const fetchImpl: typeof fetch = (input, init) => this.fetchImpl(input, { ...init, signal });
    const minted = await mintSessionFromMobileToken(this.root, moodleUserId, token, fetchImpl);
    return minted ? { name: minted.cookie.name, value: minted.cookie.value } : null;
  }

  async touch(session: {
    moodleOrigin: string;
    cookieName: string;
    cookieValue: string;
    sesskey: string;
  }): Promise<SessionTouchResult> {
    if (!sameSiteRoot(session.moodleOrigin, this.root)) return { alive: false, remainingSeconds: null };
    const methods = [SESSION_TOUCH, SESSION_TIME_REMAINING];
    const search = new URLSearchParams({ sesskey: session.sesskey, info: methods.join(",") });
    const response = await this.fetchImpl(siteUrl(this.root, `${AJAX_PATH}?${search}`), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `${session.cookieName}=${session.cookieValue}`,
      },
      body: JSON.stringify(methods.map((methodname, index) => ({ index, methodname, args: {} }))),
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status >= 300 && response.status < 400) return { alive: false, remainingSeconds: null };
    if (!response.ok) return { alive: null, remainingSeconds: null };

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { alive: false, remainingSeconds: null };
    }
    if (!Array.isArray(body) || body.length === 0) return { alive: null, remainingSeconds: null };
    const first = isRecord(body[0]) ? body[0] : undefined;
    if (first?.error) {
      const exception = isRecord(first.exception) ? first.exception : undefined;
      const errorCode = typeof exception?.errorcode === "string" ? exception.errorcode : "";
      if (errorCode === "servicerequireslogin" || errorCode === "sitepolicynotagreed") {
        return { alive: false, remainingSeconds: null };
      }
      return { alive: null, remainingSeconds: null };
    }

    const last = isRecord(body.at(-1)) ? body.at(-1) : undefined;
    const data = isRecord(last?.data) ? last.data : undefined;
    const remainingSeconds = typeof data?.timeremaining === "number" ? data.timeremaining : null;
    const rotatedCookie = cookieFromResponse(response, session.cookieName);
    return {
      alive: true,
      remainingSeconds,
      ...(rotatedCookie ? { rotatedCookie } : {}),
    };
  }
}

function firstMatch(value: string, patterns: RegExp[]): string | undefined {
  for (const pattern of patterns) {
    const match = value.match(pattern)?.[1];
    if (match) return match;
  }
  return undefined;
}

function cookieFromResponse(response: Response, cookieName: string): string | undefined {
  const headers = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie") ?? ""].filter(Boolean);
  const escaped = cookieName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?:^|,\\s*)${escaped}=([^;,\\s]+)`);
  let value: string | undefined;
  for (const header of headers) {
    const match = header.match(pattern)?.[1];
    if (!match) continue;
    value = match === "deleted" ? undefined : match;
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
