import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir } from "node:fs/promises";
import { accessSync, constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CDP_PROFILE_DIR_NAME, MOBILE_LAUNCH_PATH } from "./constants.js";
import { sitePath } from "./site-root.js";

/**
 * Sign-in by driving a Chromium browser the CLI owns, instead of reading the
 * user's browser cookie store off disk. This sidesteps every failure of the
 * store path at once: macOS Full Disk Access, the Chrome Safe Storage keychain
 * prompt, Windows app-bound cookie encryption, and sandboxed agent terminals
 * that cannot open the store at all. We launch our own browser with remote
 * debugging over a pipe, let the user complete whatever SSO the site uses, then
 * read the resulting cookies straight from the live browser over CDP.
 *
 * The profile persists between runs, so a later headless renewal reuses the
 * identity-provider session the interactive login established.
 */

export interface CdpCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
}

export interface ChromiumBrowser {
  path: string;
  name: string;
}

export interface CdpLoginOptions {
  /** The page to open; the site's login URL for an interactive sign-in. */
  url: string;
  /** Stop as soon as this returns true for the live cookie set. */
  isDone: (cookies: CdpCookie[]) => boolean | Promise<boolean>;
  /** true renders no window; use it only when a session already exists. */
  headless?: boolean;
  profileDir?: string;
  browserPath?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** Bounds a single CDP request; a hung browser cannot wedge a poll. */
  rpcTimeoutMs?: number;
  /** How long the polite Browser.close is given before the process is killed. */
  closeTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawn?: typeof spawn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Called once the browser window is up, so the CLI can prompt the user. */
  onOpened?: () => void;
  /**
   * Report navigations whose URL starts with this prefix, including redirects
   * to a custom app scheme that Chromium refuses to follow. Used to read a
   * launch.php token straight from the browser instead of racing a second request.
   */
  captureUrlPrefix?: string;
  onCapturedUrl?: (url: string) => void;
  /**
   * Run the sign-in as a logged-out session on this origin: clear the browser's
   * cookies for it first, then steer the document request that follows the
   * identity provider's callback back to `url`.
   *
   * Clearing forces launch.php through require_login, so Moodle marks the new
   * session just-logged-in instead of reusing a browser session. Steering keeps
   * that flag set: when an SSO plugin loses Moodle's stored return URL, the
   * callback lands on the site home, whose first page render consumes the flag,
   * and launch.php then withholds the private renewal token.
   */
  freshLogin?: { origin: string; siteRoot?: string };
}

export interface CdpLoginResult {
  cookies: CdpCookie[];
  browserName: string;
}

export class CdpError extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message);
    this.name = "CdpError";
  }
}

export const NO_CHROMIUM_HINT =
  "Install Google Chrome, Microsoft Edge, Brave, or Chromium, or run `moodle auth login --paste` to hand over the cookie yourself.";

const DEFAULT_INTERACTIVE_TIMEOUT_MS = 300_000;
const DEFAULT_HEADLESS_TIMEOUT_MS = 45_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
// A single CDP request must not outlive an unresponsive browser; cookie polls
// and Browser.close both go through this bound.
const RPC_TIMEOUT_MS = 10_000;
// Browser.close is best-effort. If it does not acknowledge quickly we stop
// waiting and fall through to killing the process.
const CLOSE_TIMEOUT_MS = 2_000;
// Grace between SIGTERM and SIGKILL when the process ignores the polite signal.
const KILL_GRACE_MS = 1_000;

/**
 * Resolve with the promise, or with `onTimeout()` once `ms` elapses, whichever
 * comes first. The timer is always cleared and unref'd, so a resolved race never
 * keeps the event loop alive waiting on a stale timeout. This is what stops a
 * successful login from lingering until the old handshake timer fired.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(onTimeout()), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export function cdpProfileDir(homeDir = homedir()): string {
  return join(homeDir, CDP_PROFILE_DIR_NAME);
}

/**
 * Chromium refuses remote debugging on the default profile since v136, and we
 * never want to read the user's own cookies here anyway, so we always launch
 * against a private profile directory the CLI created.
 */
function launchFlags(profileDir: string, url: string, headless: boolean): string[] {
  return [
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-pipe",
    "--no-first-run",
    "--no-default-browser-check",
    "--no-service-autorun",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-features=Translate,MediaRouter,OptimizationHints",
    // macOS: use an in-memory key so decrypting cookies never prompts Keychain.
    "--use-mock-keychain",
    // Linux: avoid a gnome-keyring/kwallet unlock prompt for the same reason.
    "--password-store=basic",
    ...(headless ? ["--headless=new"] : []),
    url,
  ];
}

const MAC_BROWSERS: ChromiumBrowser[] = [
  { name: "Google Chrome", path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
  { name: "Microsoft Edge", path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
  { name: "Brave", path: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" },
  { name: "Chromium", path: "/Applications/Chromium.app/Contents/MacOS/Chromium" },
];

const LINUX_BROWSERS: ChromiumBrowser[] = [
  { name: "Google Chrome", path: "google-chrome" },
  { name: "Google Chrome", path: "google-chrome-stable" },
  { name: "Chromium", path: "chromium" },
  { name: "Chromium", path: "chromium-browser" },
  { name: "Microsoft Edge", path: "microsoft-edge" },
  { name: "Brave", path: "brave-browser" },
];

function windowsBrowsers(env: NodeJS.ProcessEnv): ChromiumBrowser[] {
  const windowsEnv = Object.fromEntries(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]));
  const roots = [windowsEnv.PROGRAMFILES, windowsEnv["PROGRAMFILES(X86)"], windowsEnv.LOCALAPPDATA].filter(Boolean) as string[];
  const relative: Array<[string, string]> = [
    ["Google Chrome", "Google/Chrome/Application/chrome.exe"],
    ["Microsoft Edge", "Microsoft/Edge/Application/msedge.exe"],
    ["Brave", "BraveSoftware/Brave-Browser/Application/brave.exe"],
    ["Chromium", "Chromium/Application/chrome.exe"],
  ];
  return roots.flatMap((root) => relative.map(([name, tail]) => ({ name, path: join(root, tail) })));
}

/** The first installed Chromium-family browser, or null when none is present. */
export async function findChromiumBrowser(options: CdpLoginOptions = {} as CdpLoginOptions): Promise<ChromiumBrowser | null> {
  if (options.browserPath) {
    return { name: "Chromium", path: options.browserPath };
  }
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform === "linux") {
    for (const candidate of LINUX_BROWSERS) {
      const resolved = resolveFromPath(candidate.path, env, platform);
      if (resolved) return { name: candidate.name, path: resolved };
    }
    return null;
  }
  const candidates = platform === "win32" ? windowsBrowsers(env) : MAC_BROWSERS;
  for (const candidate of candidates) {
    if (await isExecutable(candidate.path)) return candidate;
  }
  return null;
}

export async function loginWithCdp(options: CdpLoginOptions): Promise<CdpLoginResult> {
  const browser = await findChromiumBrowser(options);
  if (!browser) {
    throw new CdpError("No Chromium-family browser is installed.", NO_CHROMIUM_HINT);
  }

  const profileDir = options.profileDir ?? cdpProfileDir(options.homeDir);
  await mkdir(profileDir, { recursive: true, mode: 0o700 });

  const headless = options.headless ?? false;
  const spawnImpl = options.spawn ?? spawn;
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? (headless ? DEFAULT_HEADLESS_TIMEOUT_MS : DEFAULT_INTERACTIVE_TIMEOUT_MS);
  const pollIntervalMs = options.pollIntervalMs ?? 500;

  const child = spawnImpl(browser.path, launchFlags(profileDir, options.freshLogin ? "about:blank" : options.url, headless), {
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
  });

  const connection = new CdpConnection(child, { rpc: options.rpcTimeoutMs, close: options.closeTimeoutMs });
  try {
    await connection.handshake(options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);
    options.onOpened?.();
    const capture = options.captureUrlPrefix && options.onCapturedUrl
      ? { prefix: options.captureUrlPrefix, onUrl: options.onCapturedUrl }
      : undefined;
    if (capture || options.freshLogin) {
      await connection.setupLaunchInterception({
        launchUrl: options.url,
        capture,
        freshLogin: options.freshLogin,
      });
    }

    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      if (connection.closed) {
        throw new CdpError(
          "The browser closed before sign-in completed.",
          "Another moodle login or renewal may be using the same browser profile. Wait for it to finish, then retry.",
        );
      }
      const cookies = await connection.getCookies();
      if (await options.isDone(cookies)) {
        return { cookies, browserName: browser.name };
      }
      await sleep(pollIntervalMs);
    }
    throw new CdpError(
      headless ? "Timed out renewing the session in the background browser." : "Timed out waiting for sign-in.",
      headless ? "Run `moodle auth login` to sign in again." : "Complete the sign-in in the browser window, then retry.",
    );
  } finally {
    await connection.close();
  }
}

/** A minimal Chrome DevTools Protocol client over the --remote-debugging-pipe fds. */
class CdpConnection {
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<number, (message: CdpMessage) => void>();
  private readonly eventHandlers: Array<(message: CdpMessage) => void> = [];
  closed = false;
  private exited = false;
  private hardKill?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly child: ChildProcess,
    private readonly timeouts: { rpc?: number; close?: number } = {},
  ) {
    child.on("exit", () => {
      this.exited = true;
      clearTimeout(this.hardKill);
      this.markClosed();
    });
    // A spawn failure (ENOENT) or a broken pipe (EPIPE) arrives as an 'error'
    // event; without a listener Node turns it into an uncaught exception that
    // skips the CLI's error reporting entirely. Close the transport, while still
    // tracking process exit separately so cleanup terminates a live browser.
    child.on("error", () => this.markClosed());
    const toBrowser = child.stdio[3] as NodeJS.WritableStream | null;
    toBrowser?.on("error", () => this.markClosed());
    const fromBrowser = child.stdio[4] as NodeJS.ReadableStream | null;
    fromBrowser?.on("error", () => this.markClosed());
    fromBrowser?.on("data", (chunk: Buffer) => this.consume(chunk));
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const resolve of this.pending.values()) resolve({ error: { message: "browser closed" } });
    this.pending.clear();
  }

  private consume(chunk: Buffer): void {
    this.buffer += chunk.toString("utf8");
    let index: number;
    while ((index = this.buffer.indexOf("\0")) !== -1) {
      const raw = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      let message: CdpMessage;
      try {
        message = JSON.parse(raw) as CdpMessage;
      } catch {
        continue;
      }
      if (typeof message.id === "number") {
        this.pending.get(message.id)?.(message);
        this.pending.delete(message.id);
      } else if (typeof message.method === "string") {
        for (const handler of this.eventHandlers) {
          try {
            handler(message);
          } catch {
            // A listener failure must never break the CDP transport.
          }
        }
      }
    }
  }

  private call(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.timeouts.rpc ?? RPC_TIMEOUT_MS,
    sessionId?: string,
  ): Promise<CdpMessage> {
    if (this.closed) return Promise.resolve({ error: { message: "browser closed" } });
    const id = this.nextId++;
    const toBrowser = this.child.stdio[3] as NodeJS.WritableStream | null;
    const request = new Promise<CdpMessage>((resolve) => {
      this.pending.set(id, resolve);
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      try {
        toBrowser?.write(`${JSON.stringify(payload)}\0`);
      } catch {
        // Writing to a dead pipe throws synchronously on some platforms; resolve
        // as an error rather than letting it escape.
        this.pending.delete(id);
        resolve({ error: { message: "pipe write failed" } });
      }
    });
    // A reply may never come if the browser hangs; drop the pending entry and
    // report a timeout so the caller is never wedged on one request.
    return withTimeout(request, timeoutMs, () => {
      this.pending.delete(id);
      return { error: { message: "timeout" } };
    });
  }

  async handshake(timeoutMs: number): Promise<void> {
    const version = await this.call("Browser.getVersion", {}, timeoutMs);
    if (version.error || this.closed) {
      throw new CdpError(
        "Could not talk to the browser over remote debugging.",
        "Update the browser, or run `moodle auth login --paste` instead.",
      );
    }
  }

  /**
   * Attach one DevTools session per page target to combine custom-scheme token
   * capture and fresh-login callback steering. Sharing one session avoids
   * duplicate Fetch domains racing on the same target.
   *
   * When capturing launch.php, pause its document response before Chromium acts
   * on the custom-scheme redirect: on a desktop that redirect invokes xdg-open
   * (or open/explorer.exe) and can open the user's default browser with the
   * token URL. Answering locally stops that hand-off while preserving any
   * Set-Cookie headers. Sites may force `moodlemobile://` via `forcedurlscheme`,
   * so the Location header is matched by scheme shape as well as `prefix`.
   *
   * When `freshLogin` is set, clear origin cookies first, then steer post-SSO
   * redirects landing outside the site's login/auth paths back to `launchUrl`
   * before a Moodle page render can consume `justloggedin`.
   */
  async setupLaunchInterception(options: {
    launchUrl: string;
    capture?: { prefix: string; onUrl: (url: string) => void };
    freshLogin?: { origin: string; siteRoot?: string };
  }): Promise<void> {
    const { launchUrl, capture, freshLogin } = options;
    const rpc = this.timeouts.rpc ?? RPC_TIMEOUT_MS;
    if (freshLogin) {
      await this.call("Storage.clearDataForOrigin", { origin: freshLogin.origin, storageTypes: "cookies" }, rpc);
    }

    const siteRoot = freshLogin ? (freshLogin.siteRoot ?? deriveSiteRoot(launchUrl, freshLogin.origin)) : undefined;
    const launchRelPath = siteRoot ? sitePath(siteRoot, launchUrl) : null;

    let launchPattern: string | undefined;
    if (capture) {
      try {
        const launch = new URL(launchUrl);
        launchPattern = `${launch.origin}${launch.pathname}*`;
      } catch {
        launchPattern = undefined;
      }
    }

    const fetchPatterns: Array<{ urlPattern: string; resourceType: string; requestStage: string }> = [];
    if (capture && launchPattern) {
      fetchPatterns.push({ urlPattern: launchPattern, resourceType: "Document", requestStage: "Response" });
    }
    if (freshLogin) {
      fetchPatterns.push({ urlPattern: `${freshLogin.origin}/*`, resourceType: "Document", requestStage: "Request" });
    }

    const attached = new Set<string>();
    const sessions = new Set<string>();
    const seen = new Set<string>();
    const paused = new Map<string, { method: string; url: string; afterAuth: boolean }>();
    let steered = 0;
    let sawAuthStep = false;

    const report = (url: unknown): void => {
      if (!capture || typeof url !== "string" || seen.has(url)) return;
      if (!url.startsWith(capture.prefix) && !isLaunchSchemeUrl(url)) return;
      seen.add(url);
      try {
        capture.onUrl(url);
      } catch {
        // Caller parsing must not stop network event handling.
      }
    };
    const reportHeaders = (headers: unknown): void => {
      if (!headers || typeof headers !== "object") return;
      for (const [name, value] of Object.entries(headers)) {
        if (name.toLowerCase() === "location" && typeof value === "string") report(value);
      }
    };

    const blockedBody = Buffer.from("<!doctype html><title>Moodle sign-in complete</title>").toString("base64");
    const attach = async (targetId: string): Promise<string | undefined> => {
      if (attached.has(targetId)) return undefined;
      attached.add(targetId);
      const reply = await this.call("Target.attachToTarget", { targetId, flatten: true }, rpc);
      const sessionId = typeof reply.result?.sessionId === "string" ? reply.result.sessionId : undefined;
      if (!sessionId) return undefined;
      sessions.add(sessionId);
      if (capture) {
        await this.call("Network.enable", {}, rpc, sessionId);
      }
      if (fetchPatterns.length) {
        await this.call("Fetch.enable", { patterns: fetchPatterns }, rpc, sessionId);
      }
      return sessionId;
    };

    this.eventHandlers.push((message) => {
      if (message.method === "Target.targetCreated") {
        const info = message.params?.targetInfo as { type?: unknown; targetId?: unknown } | undefined;
        if (info?.type === "page" && typeof info.targetId === "string" && !attached.has(info.targetId)) {
          void attach(info.targetId).catch(() => undefined);
        }
        return;
      }
      if (message.sessionId && !sessions.has(message.sessionId)) return;

      if (message.method === "Fetch.requestPaused") {
        const params = message.params as
          | {
              requestId?: unknown;
              request?: { url?: unknown; method?: unknown };
              redirectedRequestId?: unknown;
              responseStatusCode?: unknown;
              responseErrorReason?: unknown;
              responseHeaders?: unknown;
            }
          | undefined;
        const requestId = typeof params?.requestId === "string" ? params.requestId : undefined;
        if (!requestId) return;
        const sessionId = message.sessionId;
        const isResponseStage = typeof params?.responseStatusCode === "number"
          || typeof params?.responseErrorReason === "string";

        if (isResponseStage) {
          if (typeof params?.responseErrorReason === "string") {
            void this.call("Fetch.failRequest", { requestId, errorReason: params.responseErrorReason }, rpc, sessionId);
            return;
          }
          if (capture) {
            const location = responseHeader(params?.responseHeaders, "location");
            if (location && (location.startsWith(capture.prefix) || isLaunchSchemeUrl(location))) {
              report(location);
              const setCookies = responseHeadersByName(params?.responseHeaders, "set-cookie");
              void this.call("Fetch.fulfillRequest", {
                requestId,
                responseCode: 200,
                responseHeaders: [
                  { name: "content-type", value: "text/html; charset=utf-8" },
                  ...setCookies,
                ],
                body: blockedBody,
              }, rpc, sessionId);
              return;
            }
          }
          void this.continuePausedResponse(requestId, sessionId);
          return;
        }

        const url = typeof params?.request?.url === "string" ? params.request.url : undefined;
        if (freshLogin && siteRoot && url) {
          const method = typeof params?.request?.method === "string" ? params.request.method : "";
          const fromId = typeof params?.redirectedRequestId === "string" ? params.redirectedRequestId : undefined;
          const from = fromId ? paused.get(fromId) : undefined;
          const fromPath = from ? sitePath(siteRoot, from.url) : null;
          const path = sitePath(siteRoot, url);
          if (
            (method === "POST" && path !== null && (path.startsWith("/login/") || isAuthCallbackPath(path)))
            || (isAuthCallbackPath(path) && hasAuthCallbackParams(url))
          ) {
            sawAuthStep = true;
          }
          const afterAuth = method === "GET" && (
            sawAuthStep
            || (from !== undefined && (from.afterAuth || from.method === "POST" || isAuthCallbackPath(fromPath)))
          );
          paused.set(requestId, { method, url, afterAuth });
          const isLoginStep = path === null || path === launchRelPath || path.startsWith("/login/") || isAuthCallbackPath(path);
          if (afterAuth && !isLoginStep && steered < 3) {
            steered += 1;
            void this.call("Fetch.failRequest", { requestId, errorReason: "Aborted" }, rpc, sessionId).then(() =>
              this.call("Page.navigate", { url: launchUrl }, rpc, sessionId),
            );
            return;
          }
        }
        void this.call("Fetch.continueRequest", { requestId }, rpc, sessionId);
      } else if (capture && message.method === "Network.requestWillBeSent") {
        const params = message.params as
          | { request?: { url?: unknown }; redirectResponse?: { headers?: unknown } }
          | undefined;
        reportHeaders(params?.redirectResponse?.headers);
        report(params?.request?.url);
      } else if (capture && message.method === "Network.responseReceived") {
        const params = message.params as
          | { response?: { url?: unknown; headers?: unknown } }
          | undefined;
        reportHeaders(params?.response?.headers);
        report(params?.response?.url);
      }
    });

    await this.call("Target.setDiscoverTargets", { discover: true }, rpc);
    const targets = await this.call("Target.getTargets", {}, rpc);
    const infos = Array.isArray(targets.result?.targetInfos) ? targets.result.targetInfos : [];
    let firstSessionId: string | undefined;
    for (const info of infos) {
      const target = info as { type?: unknown; targetId?: unknown };
      if (target?.type === "page" && typeof target.targetId === "string") {
        const sessionId = await attach(target.targetId).catch(() => undefined);
        if (!firstSessionId && sessionId) firstSessionId = sessionId;
      }
    }

    if (freshLogin) {
      if (firstSessionId) {
        await this.call("Page.navigate", { url: launchUrl }, rpc, firstSessionId);
      } else {
        // Create an about:blank page and attach Fetch before navigating so
        // launchUrl cannot race ahead of interception setup.
        const created = await this.call("Target.createTarget", { url: "about:blank" }, rpc);
        const createdId = typeof created.result?.targetId === "string" ? created.result.targetId : undefined;
        const createdSession = createdId ? await attach(createdId).catch(() => undefined) : undefined;
        if (createdSession) {
          await this.call("Page.navigate", { url: launchUrl }, rpc, createdSession);
        } else {
          await this.call("Target.createTarget", { url: launchUrl }, rpc);
        }
      }
    }
  }

  private async continuePausedResponse(requestId: string, sessionId: string | undefined): Promise<void> {
    const rpc = this.timeouts.rpc ?? RPC_TIMEOUT_MS;
    const reply = await this.call("Fetch.continueResponse", { requestId }, rpc, sessionId);
    if (reply.error) {
      await this.call("Fetch.continueRequest", { requestId }, rpc, sessionId);
    }
  }

  async getCookies(): Promise<CdpCookie[]> {
    const response = await this.call("Storage.getCookies");
    const cookies = (response.result?.cookies ?? []) as Array<Record<string, unknown>>;
    return cookies.map((cookie) => ({
      name: String(cookie.name ?? ""),
      value: String(cookie.value ?? ""),
      domain: String(cookie.domain ?? ""),
      path: typeof cookie.path === "string" ? cookie.path : undefined,
      secure: Boolean(cookie.secure),
      httpOnly: Boolean(cookie.httpOnly),
    }));
  }

  async close(): Promise<void> {
    if (!this.closed) {
      // Bound the polite shutdown: a wedged browser must never hold the CLI here.
      await this.call("Browser.close", {}, this.timeouts.close ?? CLOSE_TIMEOUT_MS);
    }
    // Browser.close is best-effort; make sure the process is gone.
    if (this.exited) return;
    if (!this.child.killed) this.child.kill();
    // If SIGTERM is ignored, escalate once. The timer is unref'd so it never
    // keeps the process alive on its own.
    if (!this.exited) {
      this.hardKill = setTimeout(() => {
        if (!this.exited) this.child.kill("SIGKILL");
      }, KILL_GRACE_MS);
      this.hardKill.unref?.();
    }
  }
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: { cookies?: unknown; sessionId?: unknown; targetId?: unknown; targetInfos?: unknown };
  error?: { message?: string };
}

function responseHeader(headers: unknown, wanted: string): string | undefined {
  return responseHeadersByName(headers, wanted)[0]?.value;
}

function responseHeadersByName(headers: unknown, wanted: string): Array<{ name: string; value: string }> {
  if (!Array.isArray(headers)) return [];
  const matches: Array<{ name: string; value: string }> = [];
  for (const entry of headers) {
    if (!entry || typeof entry !== "object") continue;
    const header = entry as { name?: unknown; value?: unknown };
    if (typeof header.name === "string" && header.name.toLowerCase() === wanted && typeof header.value === "string") {
      matches.push({ name: header.name, value: header.value });
    }
  }
  return matches;
}

function deriveSiteRoot(launchUrl: string, fallbackOrigin: string): string {
  try {
    const parsed = new URL(launchUrl);
    if (parsed.pathname.endsWith(MOBILE_LAUNCH_PATH)) {
      const prefix = parsed.pathname.slice(0, -MOBILE_LAUNCH_PATH.length).replace(/\/+$/u, "");
      return `${parsed.origin}${prefix}`;
    }
    return parsed.origin;
  } catch {
    return fallbackOrigin;
  }
}

function isAuthCallbackPath(path: string | null): boolean {
  return path !== null && (path.startsWith("/auth/") || path === "/admin/oauth2callback.php");
}

function hasAuthCallbackParams(rawUrl: string): boolean {
  try {
    const params = new URL(rawUrl).searchParams;
    return params.has("code") || params.has("state") || params.has("ticket") || params.has("token");
  } catch {
    return false;
  }
}

function isLaunchSchemeUrl(url: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/token=/u.test(url);
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveFromPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  if (name.includes("/")) return null;
  const separator = platform === "win32" ? ";" : ":";
  for (const dir of (env.PATH ?? "").split(separator).filter(Boolean)) {
    const candidate = join(dir, name);
    try {
      // Synchronous existence check keeps discovery ordering simple and cheap.
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}
