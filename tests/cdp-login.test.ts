import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CdpError, findChromiumBrowser, loginWithCdp, type CdpCookie } from "../src/cdp-login.js";

/**
 * A stand-in for a Chromium process speaking CDP over fds 3 and 4. It answers
 * Browser.getVersion, replays a script of cookie sets for Storage.getCookies,
 * and records Browser.close.
 */
type FakeCommand = {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
};

function fakeChrome(
  cookieScript: CdpCookie[][],
  exitAfterCookies?: number,
  ignoreClose = false,
  onCommand?: (
    message: FakeCommand,
    reply: (result: unknown) => void,
    emit: (event: unknown) => void,
  ) => boolean,
) {
  const child = new EventEmitter() as EventEmitter & {
    stdio: [null, null, PassThrough, PassThrough, PassThrough];
    killed: boolean;
    kill: (signal?: NodeJS.Signals) => void;
  };
  const toBrowser = new PassThrough(); // fd 3: CLI -> browser
  const fromBrowser = new PassThrough(); // fd 4: browser -> CLI
  child.stdio = [null, null, new PassThrough(), toBrowser, fromBrowser];
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.emit("exit", null, "SIGTERM");
  };

  let getCookieCalls = 0;
  let buffer = "";
  toBrowser.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index: number;
    while ((index = buffer.indexOf("\0")) !== -1) {
      const message = JSON.parse(buffer.slice(0, index)) as FakeCommand;
      buffer = buffer.slice(index + 1);
      const reply = (result: unknown) => fromBrowser.write(`${JSON.stringify({ id: message.id, result })}\0`);
      const emit = (event: unknown) => fromBrowser.write(`${JSON.stringify(event)}\0`);
      if (message.method === "Browser.close" && ignoreClose) continue; // simulate a wedged browser
      if (onCommand?.(message, reply, emit)) continue;
      if (message.method === "Browser.getVersion") reply({ product: "Chrome/999" });
      else if (message.method === "Storage.getCookies") {
        const frame = cookieScript[Math.min(getCookieCalls, cookieScript.length - 1)] ?? [];
        getCookieCalls += 1;
        reply({ cookies: frame });
        // Simulate the profile being locked: the browser dies after answering.
        if (exitAfterCookies !== undefined && getCookieCalls >= exitAfterCookies) {
          setImmediate(() => child.emit("exit", 0));
        }
      } else reply({});
    }
  });

  return { child, spawn: vi.fn(() => child) };
}

describe("findChromiumBrowser", () => {
  it("honours an explicit browser path", async () => {
    await expect(findChromiumBrowser({ browserPath: "/opt/chrome" } as never)).resolves.toEqual({
      name: "Chromium",
      path: "/opt/chrome",
    });
  });

  it("finds Windows Chrome with a mixed-case ProgramFiles key", async () => {
    const root = await mkdtemp(join(tmpdir(), "cdp-program-files-"));
    try {
      const application = join(root, "Google", "Chrome", "Application");
      const path = join(application, "chrome.exe");
      await mkdir(application, { recursive: true });
      await writeFile(path, "", { mode: 0o755 });

      await expect(findChromiumBrowser({
        platform: "win32",
        env: { ProgramFiles: root },
      } as never)).resolves.toEqual({ name: "Google Chrome", path });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Every Windows install ships Edge, and the CLI copies process.env before this lookup,
  // which turns its case-insensitive keys into plain ones.
  it.runIf(process.platform === "win32")("finds an installed browser through a copied Windows environment", async () => {
    await expect(findChromiumBrowser({ env: { ...process.env } } as never)).resolves.not.toBeNull();
  });

  it("returns null on Linux with an empty PATH", async () => {
    await expect(findChromiumBrowser({ platform: "linux", env: { PATH: "" } } as never)).resolves.toBeNull();
  });
});

describe("loginWithCdp", () => {
  it("reads cookies from the live browser once the login predicate passes", async () => {
    const { child, spawn } = fakeChrome([
      [{ name: "MoodleSession", value: "anon", domain: "school.example.edu" }],
      [{ name: "MoodleSession", value: "live", domain: "school.example.edu" }],
    ]);

    const result = await loginWithCdp({
      url: "https://school.example.edu/login/index.php",
      profileDir: await mkdtemp(join(tmpdir(), "cdp-profile-")),
      browserPath: "/fake/chrome",
      spawn: spawn as never,
      pollIntervalMs: 1,
      sleep: async () => undefined,
      isDone: (cookies) => cookies.some((cookie) => cookie.value === "live"),
    });

    expect(result.cookies.find((cookie) => cookie.name === "MoodleSession")?.value).toBe("live");
    // Best-effort shutdown of the browser we launched.
    expect(child.killed).toBe(true);
  });

  it("reports a custom-scheme redirect the browser refuses to follow", async () => {
    const captured: string[] = [];
    const { spawn } = fakeChrome([[]], undefined, false, (message, reply, emit) => {
      if (message.method === "Target.setDiscoverTargets") {
        reply({});
        return true;
      }
      if (message.method === "Target.getTargets") {
        reply({ targetInfos: [{ targetId: "page-1", type: "page" }] });
        return true;
      }
      if (message.method === "Target.attachToTarget") {
        expect(message.params).toMatchObject({ targetId: "page-1", flatten: true });
        reply({ sessionId: "session-1" });
        return true;
      }
      if (message.method === "Network.enable") {
        expect(message.sessionId).toBe("session-1");
        reply({});
        emit({
          method: "Network.requestWillBeSent",
          sessionId: "session-1",
          params: {
            request: { url: "moodlecli://token=QUJDREVG" },
            redirectResponse: { status: 303, headers: { Location: "moodlecli://token=QUJDREVG" } },
          },
        });
        return true;
      }
      return false;
    });

    await expect(loginWithCdp({
      url: "https://school.example.edu/admin/tool/mobile/launch.php",
      profileDir: await mkdtemp(join(tmpdir(), "cdp-profile-capture-")),
      browserPath: "/fake/chrome",
      spawn: spawn as never,
      pollIntervalMs: 1,
      sleep: async () => undefined,
      captureUrlPrefix: "moodlecli://",
      onCapturedUrl: (url) => captured.push(url),
      isDone: () => captured.length > 0,
    })).resolves.toMatchObject({ cookies: [] });
    expect(captured).toEqual(["moodlecli://token=QUJDREVG"]);
  });

  it("captures launch.php's redirect regardless of the emitted app scheme and blocks the external protocol launch", async () => {
    const captured: string[] = [];
    const commands: FakeCommand[] = [];
    const { spawn } = fakeChrome([[]], undefined, false, (message, reply, emit) => {
      commands.push(message);
      if (message.method === "Target.getTargets") {
        reply({ targetInfos: [{ targetId: "page-1", type: "page" }] });
        return true;
      }
      if (message.method === "Target.attachToTarget") {
        reply({ sessionId: "session-1" });
        return true;
      }
      if (message.method === "Network.enable") {
        emit({
          method: "Fetch.requestPaused",
          sessionId: "session-1",
          params: {
            requestId: "launch-response",
            responseStatusCode: 302,
            responseHeaders: [
              { name: "Location", value: "moodlemobile://token=QUJDREVG" },
              { name: "Content-Type", value: "text/html" },
            ],
            request: { url: "https://school.example.edu/admin/tool/mobile/launch.php", method: "GET" },
          },
        });
        reply({});
        return true;
      }
      return false;
    });

    await loginWithCdp({
      url: "https://school.example.edu/admin/tool/mobile/launch.php?service=moodle_mobile_app",
      profileDir: await mkdtemp(join(tmpdir(), "cdp-profile-forced-scheme-")),
      browserPath: "/fake/chrome",
      spawn: spawn as never,
      pollIntervalMs: 1,
      sleep: async () => undefined,
      captureUrlPrefix: "moodlecli://",
      onCapturedUrl: (url) => captured.push(url),
      isDone: () => captured.length > 0,
    });

    expect(captured).toEqual(["moodlemobile://token=QUJDREVG"]);
    expect(commands).toContainEqual(expect.objectContaining({
      method: "Fetch.enable",
      params: {
        patterns: [{
          urlPattern: "https://school.example.edu/admin/tool/mobile/launch.php*",
          resourceType: "Document",
          requestStage: "Response",
        }],
      },
    }));
    expect(commands).toContainEqual(expect.objectContaining({
      method: "Fetch.fulfillRequest",
      params: expect.objectContaining({ requestId: "launch-response", responseCode: 200 }),
    }));
    expect(commands.some((command) =>
      command.method === "Fetch.continueRequest" && command.params?.requestId === "launch-response"
    )).toBe(false);
  });

  it("steers the post-callback redirect to the launch URL before a page can clear the login flag", async () => {
    const commands: FakeCommand[] = [];
    let navigations = 0;
    let steered!: () => void;
    const wasSteered = new Promise<void>((resolve) => { steered = resolve; });
    const { spawn } = fakeChrome([[]], undefined, false, (message, reply, emit) => {
      commands.push(message);
      if (message.method === "Target.getTargets") {
        reply({ targetInfos: [{ targetId: "page-1", type: "page" }] });
        return true;
      }
      if (message.method === "Target.attachToTarget") {
        reply({ sessionId: "session-1" });
        return true;
      }
      if (message.method === "Page.navigate") {
        navigations += 1;
        reply({ frameId: "frame-1" });
        if (navigations === 1) {
          // SSO callback POST, then its redirect target on the site home.
          emit({
            method: "Fetch.requestPaused",
            sessionId: "session-1",
            params: { requestId: "callback", request: { url: "https://school.example.edu/auth/oidc/", method: "POST" } },
          });
          emit({
            method: "Fetch.requestPaused",
            sessionId: "session-1",
            params: {
              requestId: "landing",
              redirectedRequestId: "callback",
              request: { url: "https://school.example.edu/my/courses.php", method: "GET" },
            },
          });
        } else {
          steered();
        }
        return true;
      }
      if (message.method === "Fetch.failRequest") {
        reply({});
        return true;
      }
      return false;
    });

    await loginWithCdp({
      url: "https://school.example.edu/admin/tool/mobile/launch.php?service=moodle_mobile_app&urlscheme=moodlecli",
      freshLogin: { origin: "https://school.example.edu" },
      profileDir: await mkdtemp(join(tmpdir(), "cdp-profile-steer-")),
      browserPath: "/fake/chrome",
      spawn: spawn as never,
      pollIntervalMs: 1,
      sleep: async () => undefined,
      isDone: async () => {
        await wasSteered;
        return true;
      },
    });

    expect(commands).toContainEqual(expect.objectContaining({
      method: "Storage.clearDataForOrigin",
      params: { origin: "https://school.example.edu", storageTypes: "cookies" },
    }));
    expect(commands).toContainEqual(expect.objectContaining({
      method: "Fetch.continueRequest",
      params: { requestId: "callback" },
    }));
    expect(commands).toContainEqual(expect.objectContaining({
      method: "Fetch.failRequest",
      params: { requestId: "landing", errorReason: "Aborted" },
    }));
    expect(navigations).toBe(2);
    const secondNavigation = commands.filter((command) => command.method === "Page.navigate")[1];
    expect(secondNavigation?.params).toEqual({
      url: "https://school.example.edu/admin/tool/mobile/launch.php?service=moodle_mobile_app&urlscheme=moodlecli",
    });
  });

  it("uses one CDP session when captureUrlPrefix and freshLogin are both enabled, preserving Set-Cookie and handling response errors", async () => {
    const captured: string[] = [];
    const commands: FakeCommand[] = [];
    let attachCount = 0;
    const { spawn } = fakeChrome([[]], undefined, false, (message, reply, emit) => {
      commands.push(message);
      if (message.method === "Target.getTargets") {
        reply({ targetInfos: [{ targetId: "page-1", type: "page" }] });
        return true;
      }
      if (message.method === "Target.attachToTarget") {
        attachCount += 1;
        reply({ sessionId: `session-${attachCount}` });
        return true;
      }
      if (message.method === "Page.navigate") {
        reply({ frameId: "frame-1" });
        // A response-stage network error must fail cleanly instead of being misrouted as a request pause.
        emit({
          method: "Fetch.requestPaused",
          sessionId: "session-1",
          params: {
            requestId: "failed-resp",
            responseErrorReason: "ConnectionReset",
            request: { url: "https://school.example.edu/admin/tool/mobile/launch.php", method: "GET" },
          },
        });
        emit({
          method: "Fetch.requestPaused",
          sessionId: "session-1",
          params: {
            requestId: "launch-ok",
            responseStatusCode: 302,
            responseHeaders: [
              { name: "Location", value: "moodlemobile://token=QUJDREVG" },
              { name: "Set-Cookie", value: "MoodleSession=rotated; Path=/; HttpOnly" },
            ],
            request: { url: "https://school.example.edu/admin/tool/mobile/launch.php", method: "GET" },
          },
        });
        return true;
      }
      return false;
    });

    await loginWithCdp({
      url: "https://school.example.edu/admin/tool/mobile/launch.php?service=moodle_mobile_app",
      captureUrlPrefix: "moodlecli://",
      onCapturedUrl: (url) => captured.push(url),
      freshLogin: { origin: "https://school.example.edu", siteRoot: "https://school.example.edu" },
      profileDir: await mkdtemp(join(tmpdir(), "cdp-profile-combined-")),
      browserPath: "/fake/chrome",
      spawn: spawn as never,
      pollIntervalMs: 1,
      sleep: async () => undefined,
      isDone: () => captured.length > 0,
    });

    expect(attachCount).toBe(1);
    expect(captured).toEqual(["moodlemobile://token=QUJDREVG"]);
    expect(commands).toContainEqual(expect.objectContaining({
      method: "Fetch.enable",
      params: {
        patterns: [
          {
            urlPattern: "https://school.example.edu/admin/tool/mobile/launch.php*",
            resourceType: "Document",
            requestStage: "Response",
          },
          {
            urlPattern: "https://school.example.edu/*",
            resourceType: "Document",
            requestStage: "Request",
          },
        ],
      },
    }));
    expect(commands).toContainEqual(expect.objectContaining({
      method: "Fetch.failRequest",
      params: { requestId: "failed-resp", errorReason: "ConnectionReset" },
    }));
    expect(commands).toContainEqual(expect.objectContaining({
      method: "Fetch.fulfillRequest",
      params: expect.objectContaining({
        requestId: "launch-ok",
        responseCode: 200,
        responseHeaders: [
          { name: "content-type", value: "text/html; charset=utf-8" },
          { name: "Set-Cookie", value: "MoodleSession=rotated; Path=/; HttpOnly" },
        ],
      }),
    }));
  });

  it("handles subpath login hops without aborting them and steers OAuth2 callbacks to launchUrl", async () => {
    const commands: FakeCommand[] = [];
    let navigations = 0;
    let steered!: () => void;
    const wasSteered = new Promise<void>((resolve) => { steered = resolve; });
    const siteRoot = "https://school.example.edu/moodle";
    const launchUrl = `${siteRoot}/admin/tool/mobile/launch.php?service=moodle_mobile_app&urlscheme=moodlecli`;
    const { spawn } = fakeChrome([[]], undefined, false, (message, reply, emit) => {
      commands.push(message);
      if (message.method === "Target.getTargets") {
        reply({ targetInfos: [{ targetId: "page-1", type: "page" }] });
        return true;
      }
      if (message.method === "Target.attachToTarget") {
        reply({ sessionId: "session-1" });
        return true;
      }
      if (message.method === "Page.navigate") {
        navigations += 1;
        reply({ frameId: "frame-1" });
        if (navigations === 1) {
          // Standard Moodle POST login redirecting to testsession under /moodle/login/ must continue.
          emit({
            method: "Fetch.requestPaused",
            sessionId: "session-1",
            params: { requestId: "post-login", request: { url: `${siteRoot}/login/index.php`, method: "POST" } },
          });
          emit({
            method: "Fetch.requestPaused",
            sessionId: "session-1",
            params: {
              requestId: "testsession",
              redirectedRequestId: "post-login",
              request: { url: `${siteRoot}/login/index.php?testsession=7`, method: "GET" },
            },
          });
          // Core OAuth2 GET callback redirecting to /moodle/my/ must be steered to launchUrl.
          emit({
            method: "Fetch.requestPaused",
            sessionId: "session-1",
            params: { requestId: "oauth-cb", request: { url: `${siteRoot}/admin/oauth2callback.php?code=abc`, method: "GET" } },
          });
          emit({
            method: "Fetch.requestPaused",
            sessionId: "session-1",
            params: {
              requestId: "oauth-landing",
              redirectedRequestId: "oauth-cb",
              request: { url: `${siteRoot}/my/`, method: "GET" },
            },
          });
        } else {
          steered();
        }
        return true;
      }
      if (message.method === "Fetch.failRequest") {
        reply({});
        return true;
      }
      return false;
    });

    await loginWithCdp({
      url: launchUrl,
      freshLogin: { origin: "https://school.example.edu", siteRoot },
      profileDir: await mkdtemp(join(tmpdir(), "cdp-profile-subpath-")),
      browserPath: "/fake/chrome",
      spawn: spawn as never,
      pollIntervalMs: 1,
      sleep: async () => undefined,
      isDone: async () => {
        await wasSteered;
        return true;
      },
    });

    expect(commands).toContainEqual(expect.objectContaining({
      method: "Fetch.continueRequest",
      params: { requestId: "testsession" },
    }));
    expect(commands).toContainEqual(expect.objectContaining({
      method: "Fetch.failRequest",
      params: { requestId: "oauth-landing", errorReason: "Aborted" },
    }));
    expect(navigations).toBe(2);
  });

  it("returns promptly and kills the process when Browser.close is never acknowledged", async () => {
    const { child, spawn } = fakeChrome(
      [[{ name: "MoodleSession", value: "live", domain: "school.example.edu" }]],
      undefined,
      true, // ignore Browser.close, as a hung browser would
    );

    const result = await loginWithCdp({
      url: "https://school.example.edu/login/index.php",
      profileDir: await mkdtemp(join(tmpdir(), "cdp-profile-")),
      browserPath: "/fake/chrome",
      spawn: spawn as never,
      pollIntervalMs: 1,
      sleep: async () => undefined,
      closeTimeoutMs: 5, // do not wait the real 2s for the unresponsive close
      isDone: (cookies) => cookies.some((cookie) => cookie.value === "live"),
    });

    expect(result.cookies.find((cookie) => cookie.name === "MoodleSession")?.value).toBe("live");
    // The polite close timed out, so we fell through to killing the process.
    expect(child.killed).toBe(true);
  });

  it("surfaces a spawn/pipe error as a CdpError instead of an uncaught exception", async () => {
    const { child, spawn } = fakeChrome([[]]);
    // A failed launch (ENOENT) or broken pipe arrives as an 'error' event on the
    // child. Emit it right after spawn, before the handshake can complete.
    const spawnThenError = vi.fn(() => {
      queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")));
      return child;
    });

    await expect(
      loginWithCdp({
        url: "https://school.example.edu/login/index.php",
        profileDir: await mkdtemp(join(tmpdir(), "cdp-profile-")),
        browserPath: "/fake/chrome",
        spawn: spawnThenError as never,
        handshakeTimeoutMs: 1_000,
        sleep: async () => undefined,
        isDone: () => false,
      }),
    ).rejects.toBeInstanceOf(CdpError);
  });

  it("terminates a live browser after its CDP pipe breaks", async () => {
    const { child, spawn } = fakeChrome([[]]);
    const kill = vi.spyOn(child, "kill");
    await expect(loginWithCdp({
      url: "https://school.example.edu/login/index.php",
      profileDir: await mkdtemp(join(tmpdir(), "cdp-broken-pipe-")),
      browserPath: "/fake/chrome", spawn: spawn as never,
      onOpened: () => child.stdio[3].emit("error", new Error("EPIPE")),
      isDone: () => false,
    })).rejects.toBeInstanceOf(CdpError);
    expect(kill).toHaveBeenCalledOnce();
  });

  it("escalates to SIGKILL when a browser with a broken pipe ignores SIGTERM", async () => {
    const profileDir = await mkdtemp(join(tmpdir(), "cdp-broken-stubborn-"));
    const { child, spawn } = fakeChrome([[]]);
    const kill = vi.spyOn(child, "kill").mockImplementation((signal) => {
      child.killed = true;
      if (signal === "SIGKILL") child.emit("exit", null, signal);
    });
    vi.useFakeTimers();
    try {
      await expect(loginWithCdp({
        url: "https://school.example.edu/login/index.php",
        profileDir, browserPath: "/fake/chrome", spawn: spawn as never,
        onOpened: () => child.stdio[4].emit("error", new Error("Pipe failed")),
        isDone: () => false,
      })).rejects.toBeInstanceOf(CdpError);
      expect(kill).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(kill).toHaveBeenLastCalledWith("SIGKILL");
      expect(kill).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails with a clear error when the browser exits before sign-in", async () => {
    const { spawn } = fakeChrome([[]], 1);

    await expect(
      loginWithCdp({
        url: "https://school.example.edu/login/index.php",
        profileDir: await mkdtemp(join(tmpdir(), "cdp-profile-")),
        browserPath: "/fake/chrome",
        spawn: spawn as never,
        pollIntervalMs: 1,
        // A real macrotask yield, so the simulated exit is observed between polls.
        sleep: () => new Promise((resolve) => setTimeout(resolve, 1)),
        timeoutMs: 1_000,
        isDone: () => false,
      }),
    ).rejects.toThrow(/closed before sign-in/);
  });
});
