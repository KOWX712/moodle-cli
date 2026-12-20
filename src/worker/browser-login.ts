// A remote Chrome in the owner's Cloudflare account that they sign in to Moodle
// with through Live View. The Worker never sees what they type; it only reads the
// Moodle cookie (and, on mobile-SSO sites, the launch.php redirect token) back out
// of the browser once they are signed in.

const CDP_TIMEOUT_MS = 15_000;
// Idle limit for an abandoned attempt. The waiting page polls every few seconds and
// Live View streams frames, so an attempt in progress never gets near it.
const BROWSER_IDLE_MS = 60_000;
const COMPLETE_HTML_BASE64 = btoa(
  '<!doctype html><meta charset="utf-8"><title>Moodle sign-in complete</title><body style="font-family:system-ui,sans-serif;padding:2rem;text-align:center"><h1>Signed in to Moodle</h1><p>You can close this tab and return to the previous page.</p></body>',
);

export interface BrowserRunBinding {
  acquire(options?: { keepAlive?: number }): Promise<{ sessionId: string }>;
  connectSession(sessionId: string, options?: { targetId?: string }): Promise<{ webSocket: { fetch(url: string, init: RequestInit): Promise<Response> } }>;
  getLiveView(sessionId: string, options: { targetId: string; mode: "tab"; expiresInMs: number }): Promise<{ devtoolsFrontendUrl: string }>;
  closeSession(sessionId: string): Promise<unknown>;
  devtools: {
    listTargets(sessionId: string): Promise<Array<{ id: string; type: string }>>;
    newTarget(sessionId: string, url?: string): Promise<{ id: string }>;
  };
}

export interface LoginBrowserHandle {
  sessionId: string;
  targetId: string;
}

export interface MoodleCookie {
  name: string;
  value: string;
}

export interface LaunchInterceptionOptions {
  origin: string;
  siteRoot: string;
  prefix: string;
}

export interface LoginBrowser {
  open(
    url: string,
    liveViewTtlMs: number,
    options?: { captureLaunch?: LaunchInterceptionOptions },
  ): Promise<LoginBrowserHandle & { liveViewUrl: string }>;
  // Throws when the browser is gone, so the caller can end the attempt.
  readMoodleCookie(handle: LoginBrowserHandle, moodleOrigin: string): Promise<MoodleCookie | null>;
  // Optional: read a custom-scheme launch token URL captured via CDP or rendered inline in the page.
  readLaunchTokenUrl?(handle: LoginBrowserHandle): Promise<string | null>;
  close(handle: LoginBrowserHandle): Promise<void>;
}

export interface BrowserRunLoginOptions {
  waitUntil?: (promise: Promise<unknown>) => void;
}

interface CdpSocket {
  accept(): void;
  send(data: string): void;
  close(): void;
  addEventListener(type: "message" | "close" | "error", listener: (event: { data?: unknown }) => void): void;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message?: string };
}

interface LivePageSession {
  send: CdpSend;
  onEvent(handler: (message: CdpMessage) => void): void;
  closed: boolean;
  done: Promise<void>;
  close(): void;
}

export function createBrowserRunLogin(
  binding: BrowserRunBinding,
  options: BrowserRunLoginOptions = {},
): LoginBrowser {
  const liveSessions = new Map<string, LivePageSession>();
  const capturedUrls = new Map<string, string>();

  async function openPageSocket(handle: LoginBrowserHandle): Promise<LivePageSession> {
    const connection = await binding.connectSession(handle.sessionId, { targetId: handle.targetId });
    const response = await connection.webSocket.fetch("https://browser-binding.invalid", { headers: { Upgrade: "websocket" } });
    const socket = (response as Response & { webSocket?: CdpSocket }).webSocket;
    if (!socket) throw new Error("Browser Run did not return a WebSocket.");
    socket.accept();
    return createLivePageSession(socket);
  }

  async function withPage<T>(handle: LoginBrowserHandle, use: (send: CdpSend) => Promise<T>): Promise<T> {
    const existing = liveSessions.get(handle.sessionId);
    if (existing && !existing.closed) {
      try {
        return await use(existing.send);
      } catch (error) {
        if (!existing.closed) throw error;
        liveSessions.delete(handle.sessionId);
      }
    }
    const session = await openPageSocket(handle);
    try {
      return await use(session.send);
    } finally {
      session.close();
    }
  }

  function recordCapturedUrl(sessionId: string, candidate: string): void {
    const previous = capturedUrls.get(sessionId);
    if (previous === candidate) return;
    // Never overwrite a URL that already carries a privatetoken with one that omits it.
    if (previous && hasPrivateToken(previous) && !hasPrivateToken(candidate)) return;
    capturedUrls.set(sessionId, candidate);
  }

  return {
    async open(url, liveViewTtlMs, openOptions) {
      const { sessionId } = await binding.acquire({ keepAlive: BROWSER_IDLE_MS });
      let persistent: LivePageSession | undefined;
      try {
        const targets = await binding.devtools.listTargets(sessionId);
        const targetId = targets.find((target) => target.type === "page")?.id
          ?? (await binding.devtools.newTarget(sessionId, "about:blank")).id;
        const handle = { sessionId, targetId };
        if (openOptions?.captureLaunch) {
          persistent = await openPageSocket(handle);
          const session = persistent;
          liveSessions.set(sessionId, session);
          const ttlTimer = setTimeout(() => session.close(), liveViewTtlMs + 5_000);
          (ttlTimer as { unref?: () => void }).unref?.();
          const cleanup = () => {
            clearTimeout(ttlTimer);
            if (liveSessions.get(sessionId) === session) liveSessions.delete(sessionId);
          };
          void session.done.finally(cleanup);
          options.waitUntil?.(session.done);
          await setupRemoteLaunchInterception(
            session,
            url,
            openOptions.captureLaunch,
            (captured) => { recordCapturedUrl(sessionId, captured); },
            () => {
              const current = capturedUrls.get(sessionId);
              return Boolean(current && hasPrivateToken(current));
            },
          );
          await session.send("Page.navigate", { url });
        } else {
          await withPage(handle, (send) => send("Page.navigate", { url }));
        }
        const liveView = await binding.getLiveView(sessionId, { targetId, mode: "tab", expiresInMs: liveViewTtlMs });
        return { ...handle, liveViewUrl: liveView.devtoolsFrontendUrl };
      } catch (error) {
        persistent?.close();
        liveSessions.delete(sessionId);
        capturedUrls.delete(sessionId);
        await binding.closeSession(sessionId).catch(() => undefined);
        throw error;
      }
    },

    readMoodleCookie(handle, moodleOrigin) {
      return withPage(handle, async (send) => {
        // A page URL inside the install: Moodle scopes the cookie to the install path, and
        // CDP only returns cookies whose path matches one of these URLs.
        const result = await send("Network.getCookies", { urls: [`${moodleOrigin.replace(/\/+$/u, "")}/my/`] }) as { cookies?: Array<{ name?: unknown; value?: unknown }> };
        const cookie = result.cookies?.find((item) =>
          typeof item.name === "string"
          && item.name.startsWith("MoodleSession")
          && typeof item.value === "string"
          && item.value.length > 0
          && item.value !== "deleted");
        return typeof cookie?.name === "string" && typeof cookie.value === "string"
          ? { name: cookie.name, value: cookie.value }
          : null;
      });
    },

    async readLaunchTokenUrl(handle) {
      const captured = capturedUrls.get(handle.sessionId);
      if (captured) return captured;
      return withPage(handle, async (send) => {
        const result = await send("Runtime.evaluate", {
          expression: `(() => {
            const href = typeof location?.href === "string" ? location.href : "";
            if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\\/\\/[^"'\\s]*token=/u.test(href)) return href;
            const link = document.querySelector('a[href*="://"][href*="token="]');
            return link ? link.getAttribute("href") : null;
          })()`,
          returnByValue: true,
        }, 2_000) as { result?: { value?: unknown } };
        return typeof result.result?.value === "string" ? result.result.value : null;
      }).catch(() => null);
    },

    async close(handle) {
      const existing = liveSessions.get(handle.sessionId);
      if (existing) {
        liveSessions.delete(handle.sessionId);
        existing.close();
      }
      capturedUrls.delete(handle.sessionId);
      await binding.closeSession(handle.sessionId).catch(() => undefined);
    },
  };
}

type CdpSend = (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;

function createLivePageSession(socket: CdpSocket): LivePageSession {
  let nextId = 0;
  let closed = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const eventHandlers: Array<(message: CdpMessage) => void> = [];

  const markClosed = () => {
    if (closed) return;
    closed = true;
    for (const entry of pending.values()) entry.reject(new Error("CDP WebSocket closed."));
    pending.clear();
    resolveDone();
  };

  socket.addEventListener("close", markClosed);
  socket.addEventListener("error", markClosed);
  socket.addEventListener("message", (event) => {
    let message: CdpMessage;
    try {
      message = JSON.parse(typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer)) as CdpMessage;
    } catch {
      return;
    }
    if (typeof message.id === "number") {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message ?? "CDP command failed."));
      else entry.resolve(message.result);
    } else if (typeof message.method === "string") {
      for (const handler of eventHandlers) {
        try {
          handler(message);
        } catch {
          // A listener error must never break the CDP session.
        }
      }
    }
  });

  const send: CdpSend = (method, params = {}, timeoutMs = CDP_TIMEOUT_MS) => new Promise((resolve, reject) => {
    if (closed) {
      reject(new Error("CDP WebSocket closed."));
      return;
    }
    const id = ++nextId;
    const timer = setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`${method} timed out.`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    try {
      socket.send(JSON.stringify({ id, method, params }));
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error instanceof Error ? error : new Error("CDP WebSocket send failed."));
    }
  });

  return {
    send,
    onEvent(handler) {
      eventHandlers.push(handler);
    },
    get closed() {
      return closed;
    },
    done,
    close() {
      if (!closed) {
        try {
          socket.close();
        } catch {
          // Best-effort close.
        }
      }
      markClosed();
    },
  };
}

// Keep a Fetch + Network listener on the remote page target so launch.php's
// custom-scheme redirect (carrying privatetoken) is captured directly and
// post-SSO redirects that drop wantsurl are steered back to launch.php before
// rendering /my/ clears Moodle's `justloggedin` flag.
async function setupRemoteLaunchInterception(
  session: LivePageSession,
  launchUrl: string,
  options: LaunchInterceptionOptions,
  onCapturedUrl: (url: string) => void,
  hasCapturedPrivateToken: () => boolean,
): Promise<void> {
  const { origin, siteRoot, prefix } = options;
  const launchRelPath = sitePath(siteRoot, launchUrl);
  let launchPattern: string | undefined;
  try {
    const launch = new URL(launchUrl);
    launchPattern = `${launch.origin}${launch.pathname}*`;
  } catch {
    launchPattern = undefined;
  }

  const patterns: Array<{ urlPattern: string; resourceType: string; requestStage: string }> = [];
  if (launchPattern) {
    patterns.push({ urlPattern: launchPattern, resourceType: "Document", requestStage: "Response" });
  }
  patterns.push({ urlPattern: `${origin}/*`, resourceType: "Document", requestStage: "Request" });

  const paused = new Map<string, { method: string; url: string; afterAuth: boolean }>();
  let steered = 0;
  let sawAuthStep = false;

  const report = (candidate: unknown): void => {
    if (typeof candidate !== "string") return;
    if (!candidate.startsWith(prefix) && !isLaunchSchemeUrl(candidate)) return;
    onCapturedUrl(candidate);
  };

  const reportHeaders = (headers: unknown): void => {
    if (!headers || typeof headers !== "object") return;
    for (const [name, value] of Object.entries(headers)) {
      if (name.toLowerCase() === "location" && typeof value === "string") report(value);
    }
  };

  session.onEvent((message) => {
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
      const isResponseStage = typeof params?.responseStatusCode === "number"
        || typeof params?.responseErrorReason === "string";

      if (isResponseStage) {
        if (typeof params?.responseErrorReason === "string") {
          void session.send("Fetch.failRequest", { requestId, errorReason: params.responseErrorReason }).catch(() => undefined);
          return;
        }
        const location = responseHeader(params?.responseHeaders, "location");
        if (location && (location.startsWith(prefix) || isLaunchSchemeUrl(location))) {
          report(location);
          const setCookies = responseHeadersByName(params?.responseHeaders, "set-cookie");
          void session.send("Fetch.fulfillRequest", {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: "content-type", value: "text/html; charset=utf-8" },
              ...setCookies,
            ],
            body: COMPLETE_HTML_BASE64,
          }).catch(() => undefined);
          return;
        }
        void session.send("Fetch.continueResponse", { requestId })
          .catch(() => session.send("Fetch.continueRequest", { requestId }))
          .catch(() => undefined);
        return;
      }

      const url = typeof params?.request?.url === "string" ? params.request.url : undefined;
      if (url) {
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
        if (afterAuth && !isLoginStep && !hasCapturedPrivateToken() && steered < 3) {
          steered += 1;
          void session.send("Fetch.failRequest", { requestId, errorReason: "Aborted" })
            .catch(() => undefined)
            .then(() => session.send("Page.navigate", { url: launchUrl }))
            .catch(() => undefined);
          return;
        }
      }
      void session.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
    } else if (message.method === "Network.requestWillBeSent") {
      const params = message.params as
        | { request?: { url?: unknown }; redirectResponse?: { headers?: unknown } }
        | undefined;
      reportHeaders(params?.redirectResponse?.headers);
      report(params?.request?.url);
    } else if (message.method === "Network.responseReceived") {
      const params = message.params as
        | { response?: { url?: unknown; headers?: unknown } }
        | undefined;
      reportHeaders(params?.response?.headers);
      report(params?.response?.url);
    }
  });

  await session.send("Network.enable").catch(() => undefined);
  await session.send("Fetch.enable", { patterns }).catch(() => undefined);
}

function isLaunchSchemeUrl(url: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^"'\s]*token=/u.test(url) && !/^https?:/iu.test(url);
}

function hasPrivateToken(url: string): boolean {
  const match = /:\/\/token=([A-Za-z0-9+/=%_-]+)/u.exec(url);
  if (!match) return false;
  try {
    const raw = decodeURIComponent(match[1]!);
    const decoded = atob(raw.replace(/-/gu, "+").replace(/_/gu, "/"));
    const parts = decoded.split(":::");
    return Boolean(parts[2]?.trim());
  } catch {
    return false;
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

function sitePath(siteRoot: string, rawUrl: string): string | null {
  try {
    const root = new URL(siteRoot);
    const target = new URL(rawUrl);
    if (target.origin !== root.origin) return null;
    const base = root.pathname.replace(/\/+$/u, "");
    if (!base) return target.pathname;
    if (target.pathname === base) return "/";
    if (target.pathname.startsWith(`${base}/`)) return target.pathname.slice(base.length);
    return null;
  } catch {
    return null;
  }
}

function responseHeader(headers: unknown, targetName: string): string | undefined {
  if (!Array.isArray(headers)) return undefined;
  const lower = targetName.toLowerCase();
  for (const header of headers) {
    if (
      header
      && typeof header === "object"
      && typeof (header as { name?: unknown }).name === "string"
      && (header as { name: string }).name.toLowerCase() === lower
      && typeof (header as { value?: unknown }).value === "string"
    ) {
      return (header as { value: string }).value;
    }
  }
  return undefined;
}

function responseHeadersByName(headers: unknown, targetName: string): Array<{ name: string; value: string }> {
  if (!Array.isArray(headers)) return [];
  const lower = targetName.toLowerCase();
  const matched: Array<{ name: string; value: string }> = [];
  for (const header of headers) {
    if (
      header
      && typeof header === "object"
      && typeof (header as { name?: unknown }).name === "string"
      && (header as { name: string }).name.toLowerCase() === lower
      && typeof (header as { value?: unknown }).value === "string"
    ) {
      matched.push({ name: (header as { name: string }).name, value: (header as { value: string }).value });
    }
  }
  return matched;
}
