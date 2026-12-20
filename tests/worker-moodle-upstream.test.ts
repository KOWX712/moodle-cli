import { FetchMoodleSessionUpstream } from "../src/worker/index.js";

const ORIGIN = "https://lms.example.edu";

describe("Worker Moodle session upstream", () => {
  it("calls the Cloudflare global fetch without binding a receiver", async () => {
    const originalFetch = globalThis.fetch;
    const bindingSensitiveFetch = vi.fn(function (this: unknown) {
      if (this !== undefined) throw new Error("Illegal invocation");
      return Promise.resolve(new Response('<script>window.M = {"sesskey":"sess-123","userid":42}</script>'));
    });
    vi.stubGlobal("fetch", bindingSensitiveFetch);
    try {
      const upstream = new FetchMoodleSessionUpstream(ORIGIN);
      await expect(upstream.validate({
        moodleOrigin: ORIGIN,
        cookieName: "MoodleSession",
        cookieValue: "candidate-cookie",
        expectedRevision: 0,
      })).resolves.toMatchObject({ valid: true, sesskey: "sess-123" });
      expect(bindingSensitiveFetch).toHaveBeenCalledOnce();
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("validates only against the configured Moodle origin and captures cookie rotation", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(`${ORIGIN}/my/`);
      expect(init).toMatchObject({ method: "GET", redirect: "manual" });
      expect(new Headers(init?.headers).get("cookie")).toBe("MoodleSession=candidate-cookie");
      return new Response('<script>window.M = {"sesskey":"sess-123","userid":42}</script>', {
        status: 200,
        headers: { "set-cookie": "MoodleSession=rotated-cookie; Path=/; Secure; HttpOnly" },
      });
    });
    const upstream = new FetchMoodleSessionUpstream(ORIGIN, fetchImpl as unknown as typeof fetch);

    const result = await upstream.validate({
      moodleOrigin: ORIGIN,
      cookieName: "MoodleSession",
      cookieValue: "candidate-cookie",
      expectedRevision: 0,
    });

    expect(result).toEqual({
      valid: true,
      sesskey: "sess-123",
      moodleUserId: 42,
      remainingSeconds: null,
      rotatedCookie: "rotated-cookie",
    });
  });

  it("keeps a Moodle install path for validation, touch, and mobile renewal", async () => {
    const root = `${ORIGIN}/elearning/moodle`;
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      urls.push(String(url));
      if (String(url).includes("/lib/ajax/service.php")) return Response.json([{ error: false, data: {} }, { error: false, data: { timeremaining: 60 } }]);
      if (String(url).includes("service-nologin.php")) return Response.json([{ error: false, data: { enablemobilewebservice: 0 } }]);
      return new Response('<script>window.M = {"sesskey":"sess-123","userid":42}</script>');
    });
    const upstream = new FetchMoodleSessionUpstream(`${root}/`, fetchImpl as unknown as typeof fetch);
    const candidate = { moodleOrigin: root, cookieName: "MoodleSession", cookieValue: "c", expectedRevision: 0 };

    await expect(upstream.validate(candidate)).resolves.toMatchObject({ valid: true });
    await expect(upstream.validate({ ...candidate, moodleOrigin: ORIGIN })).resolves.toEqual({ valid: false, code: "SESSION_INVALID" });
    await expect(upstream.touch({ ...candidate, sesskey: "sess-123" })).resolves.toMatchObject({ alive: true });
    await expect(upstream.captureMobileToken({ name: "MoodleSession", value: "c" })).resolves.toBeNull();
    expect(urls.map(url => url.split("?")[0])).toEqual([
      `${root}/my/`,
      `${root}/lib/ajax/service.php`,
      `${root}/lib/ajax/service-nologin.php`,
    ]);
  });

  it("touches the AJAX session services and reports the remaining server time", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toContain("/lib/ajax/service.php?sesskey=sess-123");
      expect(String(url)).toContain("info=core_session_touch%2Ccore_session_time_remaining");
      expect(JSON.parse(String(init?.body))).toEqual([
        { index: 0, methodname: "core_session_touch", args: {} },
        { index: 1, methodname: "core_session_time_remaining", args: {} },
      ]);
      return Response.json([
        { error: false, data: {} },
        { error: false, data: { timeremaining: 900 } },
      ]);
    });
    const upstream = new FetchMoodleSessionUpstream(ORIGIN, fetchImpl as unknown as typeof fetch);

    const result = await upstream.touch({
      moodleOrigin: ORIGIN,
      cookieName: "MoodleSession",
      cookieValue: "candidate-cookie",
      sesskey: "sess-123",
    });

    expect(result).toEqual({ alive: true, remainingSeconds: 900 });
  });

  it("distinguishes an expired session from an unreachable Moodle service", async () => {
    const expired = new FetchMoodleSessionUpstream(ORIGIN, vi.fn(async () => new Response("login", {
      status: 302,
      headers: { location: "/login/index.php" },
    })) as unknown as typeof fetch);
    const unreachable = new FetchMoodleSessionUpstream(ORIGIN, vi.fn(async () => new Response("down", { status: 503 })) as unknown as typeof fetch);

    await expect(expired.validate({
      moodleOrigin: ORIGIN,
      cookieName: "MoodleSession",
      cookieValue: "expired",
      expectedRevision: 0,
    })).resolves.toEqual({ valid: false, code: "SESSION_EXPIRED" });
    await expect(unreachable.validate({
      moodleOrigin: ORIGIN,
      cookieName: "MoodleSession",
      cookieValue: "candidate",
      expectedRevision: 0,
    })).rejects.toThrow("Moodle returned HTTP 503");
  });

  it("follows same-site dashboard redirects like /my/ -> /my/courses.php while rejecting off-site SSO redirects", async () => {
    const seen: string[] = [];
    const redirected = new FetchMoodleSessionUpstream(ORIGIN, vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seen.push(url);
      if (url === `${ORIGIN}/my/`) {
        expect(new Headers(init?.headers).get("cookie")).toBe("MoodleSession=live");
        return new Response(null, {
          status: 303,
          headers: {
            location: `${ORIGIN}/my/courses.php`,
            "set-cookie": "MoodleSession=rotated; Path=/; HttpOnly",
          },
        });
      }
      expect(url).toBe(`${ORIGIN}/my/courses.php`);
      expect(new Headers(init?.headers).get("cookie")).toBe("MoodleSession=rotated");
      return new Response('<script>M.cfg={"sesskey":"sess-courses"};</script><div data-userid="104786"></div>');
    }) as unknown as typeof fetch);

    await expect(redirected.validate({
      moodleOrigin: ORIGIN,
      cookieName: "MoodleSession",
      cookieValue: "live",
      expectedRevision: 0,
    })).resolves.toEqual({
      valid: true,
      sesskey: "sess-courses",
      moodleUserId: 104786,
      remainingSeconds: null,
      rotatedCookie: "rotated",
    });
    expect(seen).toEqual([`${ORIGIN}/my/`, `${ORIGIN}/my/courses.php`]);

    const ssoFetch = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { location: "https://idp.example.com/sso" },
    }));
    const sso = new FetchMoodleSessionUpstream(ORIGIN, ssoFetch as unknown as typeof fetch);
    await expect(sso.validate({
      moodleOrigin: ORIGIN,
      cookieName: "MoodleSession",
      cookieValue: "expired",
      expectedRevision: 0,
    })).resolves.toEqual({ valid: false, code: "SESSION_EXPIRED" });
    expect(ssoFetch).toHaveBeenCalledTimes(1);
  });

  it("bounds both mint requests by one deadline", async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const upstream = new FetchMoodleSessionUpstream(ORIGIN, async (input, init) => {
      signals.push(init?.signal);
      return String(input).includes("/webservice/rest/server.php")
        ? Response.json({ key: "login-key" })
        : new Response(null, { status: 303, headers: { "set-cookie": "MoodleSession=minted; path=/; HttpOnly" } });
    });
    await expect(upstream.mintSession(42, { wstoken: "ws", privatetoken: "p" })).resolves.toEqual({ name: "MoodleSession", value: "minted" });
    expect(signals).toHaveLength(2);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).toBe(signals[0]);
  });

  it.each(["config", "launch"])("bounds token capture when %s stops answering", async stage => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    let started!: () => void;
    const pending = new Promise<void>(resolve => { started = resolve; });
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      if (stage === "launch" && String(input).includes("service-nologin.php")) {
        return Response.json([{ data: { enablemobilewebservice: 1 } }]);
      }
      started();
      return new Promise<Response>((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
      });
    });
    try {
      const upstream = new FetchMoodleSessionUpstream(ORIGIN, fetchImpl);
      const captured = upstream.captureMobileToken({ name: "MoodleSession", value: "fixture" });
      await pending;
      const assertion = expect(captured).rejects.toThrow("fixture timeout");
      controller.abort(new Error("fixture timeout"));
      await assertion;
      expect(timeout).toHaveBeenCalledExactlyOnceWith(30_000);
      expect(fetchImpl.mock.calls.every(([, init]) => init?.signal === controller.signal)).toBe(true);
    } finally {
      controller.abort();
      timeout.mockRestore();
    }
  });

  it("verifies a supplied mobile token owner through core_webservice_get_site_info", async () => {
    const upstream = new FetchMoodleSessionUpstream(ORIGIN, async (input, init) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/webservice/rest/server.php");
      expect(url.searchParams.has("wstoken")).toBe(false);
      expect(new URLSearchParams(String(init?.body)).get("wstoken")).toBe("ws-token");
      return Response.json({ userid: 42 });
    });
    await expect(upstream.verifyMobileTokenUser({ wstoken: "ws-token", privatetoken: "pt" })).resolves.toBe(42);

    const refusing = new FetchMoodleSessionUpstream(ORIGIN, async () =>
      Response.json({ exception: "moodle_exception", errorcode: "invalidtoken", message: "Invalid token" }),
    );
    await expect(refusing.verifyMobileTokenUser({ wstoken: "bad", privatetoken: "pt" })).resolves.toBeNull();
  });
});
