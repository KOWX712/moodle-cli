import { describe, expect, it, vi } from "vitest";
import {
  fetchMobileSiteInfo,
  fetchMobileToken,
  loginWithMobileCredentials,
  md5Hex,
  mintSessionFromMobileToken,
  MobileLoginError,
  mobileLaunchUrl,
  parseLaunchToken,
  readSiteAuthProfile,
} from "../src/mobile-login-core.js";

const BASE_URL = "https://school.example.edu";

function launchTokenValue(siteid: string, wstoken: string, privatetoken?: string): string {
  const parts = privatetoken ? [siteid, wstoken, privatetoken] : [siteid, wstoken];
  return Buffer.from(parts.join(":::"), "utf8").toString("base64");
}

describe("parseLaunchToken", () => {
  it("decodes a token with a private token", () => {
    const location = `moodlecli://token=${encodeURIComponent(launchTokenValue("site", "ws-token", "private"))}`;
    expect(parseLaunchToken(location)).toEqual({ wstoken: "ws-token", privatetoken: "private" });
  });

  it("decodes a token without a private token", () => {
    const location = `moodlecli://token=${launchTokenValue("site", "ws-token")}`;
    expect(parseLaunchToken(location)).toEqual({ wstoken: "ws-token", privatetoken: undefined });
  });

  it("decodes a token when a trailing slash is appended", () => {
    const location = `moodlecli://token=${launchTokenValue("site", "ws-token", "private")}/`;
    expect(parseLaunchToken(location)).toEqual({ wstoken: "ws-token", privatetoken: "private" });
  });

  it("validates the Moodle passport signature when expected is provided", () => {
    expect(md5Hex("")).toBe("d41d8cd98f00b204e9800998ecf8427e");
    expect(md5Hex("abc")).toBe("900150983cd24fb0d6963f7d28e17f72");
    const passport = "42.1234567890";
    const validSig = md5Hex(`${BASE_URL}${passport}`);
    const httpSig = md5Hex(`http://school.example.edu${passport}`);
    expect(
      parseLaunchToken(`moodlecli://token=${launchTokenValue(validSig, "ws", "pt")}`, { siteUrls: [BASE_URL], passport }),
    ).toEqual({ wstoken: "ws", privatetoken: "pt" });
    expect(
      parseLaunchToken(`moodlecli://token=${launchTokenValue(httpSig, "ws", "pt")}`, { siteUrls: [BASE_URL], passport }),
    ).toEqual({ wstoken: "ws", privatetoken: "pt" });
    expect(
      parseLaunchToken(`moodlecli://token=${launchTokenValue("deadbeef", "ws", "pt")}`, { siteUrls: [BASE_URL], passport }),
    ).toBeNull();
  });

  it("rejects malformed input", () => {
    expect(parseLaunchToken("moodlecli://nope")).toBeNull();
    expect(parseLaunchToken(`moodlecli://token=${Buffer.from("only-one-part").toString("base64")}`)).toBeNull();
  });
});

describe("readSiteAuthProfile", () => {
  it("prefers the mobile token wherever the site offers the mobile service", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify([{ error: false, data: { enablewebservices: 1, enablemobilewebservice: 1, typeoflogin: 2 } }]), {
        status: 200,
      }),
    );
    await expect(readSiteAuthProfile(BASE_URL, fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      webServices: true,
      mobileService: true,
      appLogin: "browser",
      renewal: "mobile_token",
    });
  });

  it("captures same-origin launchurl and siteUrl while ignoring cross-origin launchurl", async () => {
    const sameOrigin = vi.fn(async () =>
      Response.json([{
        error: false,
        data: {
          enablewebservices: 1,
          enablemobilewebservice: 1,
          typeoflogin: 2,
          launchurl: `${BASE_URL}/local/mobile/launch.php`,
          httpswwwroot: `${BASE_URL}/`,
        },
      }]),
    );
    await expect(readSiteAuthProfile(BASE_URL, sameOrigin as unknown as typeof fetch)).resolves.toEqual({
      webServices: true,
      mobileService: true,
      appLogin: "browser",
      renewal: "mobile_token",
      launchUrl: `${BASE_URL}/local/mobile/launch.php`,
      siteUrl: BASE_URL,
    });
    expect(mobileLaunchUrl(BASE_URL, "123", "moodlecli", `${BASE_URL}/local/mobile/launch.php`)).toContain(
      `${BASE_URL}/local/mobile/launch.php?`,
    );

    const crossOrigin = vi.fn(async () =>
      Response.json([{
        error: false,
        data: {
          enablewebservices: 1,
          enablemobilewebservice: 1,
          typeoflogin: 2,
          launchurl: "https://evil.example.net/launch.php",
        },
      }]),
    );
    await expect(readSiteAuthProfile(BASE_URL, crossOrigin as unknown as typeof fetch)).resolves.toEqual({
      webServices: true,
      mobileService: true,
      appLogin: "browser",
      renewal: "mobile_token",
    });
  });

  it("falls back to browser sign-in where the mobile service is off, ignoring its app login type", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify([{ error: false, data: { enablewebservices: 0, enablemobilewebservice: 0, typeoflogin: 1 } }]), {
        status: 200,
      }),
    );
    await expect(readSiteAuthProfile(BASE_URL, fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      webServices: false,
      mobileService: false,
      renewal: "sign_in",
    });
  });

  it("returns null on a fault", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify([{ error: true }]), { status: 200 }));
    await expect(readSiteAuthProfile(BASE_URL, fetchImpl as unknown as typeof fetch)).resolves.toBeNull();
  });
});

describe("fetchMobileToken", () => {
  it("reads the token out of the launch redirect", async () => {
    const value = launchTokenValue("site", "ws-token", "private");
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(null, { status: 302, headers: { location: `moodlecli://token=${value}` } }),
    );
    const token = await fetchMobileToken(BASE_URL, { name: "MoodleSession", value: "live" }, fetchImpl as unknown as typeof fetch);
    expect(token).toEqual({ wstoken: "ws-token", privatetoken: "private" });
    // The launch request must present a MoodleMobile user agent.
    const init = fetchImpl.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(new Headers(init?.headers).get("user-agent")).toContain("MoodleMobile");
  });

  it("reads inline launch links even when forcedurlscheme changes the scheme", async () => {
    const value = launchTokenValue("site", "ws-inline", "pt-inline");
    const fetchImpl = vi.fn(async () =>
      new Response(`<html><a href="moodlemobile://token=${value}">Launch</a></html>`, { status: 200 }),
    );
    await expect(
      fetchMobileToken(BASE_URL, { name: "MoodleSession", value: "live" }, fetchImpl as unknown as typeof fetch),
    ).resolves.toEqual({ wstoken: "ws-inline", privatetoken: "pt-inline" });
  });

  it("returns null when the site never redirects to the scheme", async () => {
    const fetchImpl = vi.fn(async () => new Response("<html>login</html>", { status: 200 }));
    await expect(
      fetchMobileToken(BASE_URL, { name: "MoodleSession", value: "live" }, fetchImpl as unknown as typeof fetch),
    ).resolves.toBeNull();
  });
});

describe("mintSessionFromMobileToken", () => {
  it("trades a token for a fresh session cookie with credentials in the POST body", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/webservice/rest/server.php")) {
        expect(url.searchParams.has("wstoken")).toBe(false);
        expect(init?.redirect).toBe("manual");
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("wstoken")).toBe("ws-token");
        expect(body.get("privatetoken")).toBe("private");
        return new Response(JSON.stringify({ key: "login-key", autologinurl: `${BASE_URL}/custom/autologin.php` }), {
          status: 200,
        });
      }
      if (url.pathname.endsWith("/custom/autologin.php")) {
        // Simulate PHP emitting an initial anonymous cookie then regenerating on login.
        const headers = new Headers({ location: `${BASE_URL}/` });
        headers.append("set-cookie", "MoodleSession=anon-cookie; path=/; HttpOnly");
        headers.append("set-cookie", "MoodleSession=minted-cookie; path=/; HttpOnly");
        return new Response(null, { status: 303, headers });
      }
      throw new Error(`unexpected ${url}`);
    });

    const result = await mintSessionFromMobileToken(
      BASE_URL,
      42,
      { wstoken: "ws-token", privatetoken: "private" },
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toEqual({ cookie: { name: "MoodleSession", value: "minted-cookie", source: "mobile-token" } });
  });

  it("ignores a cross-origin autologinurl and falls back to the site's autologin path", async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.includes("/webservice/rest/server.php")) {
        return Response.json({ key: "login-key", autologinurl: "https://evil.example.net/autologin.php" });
      }
      return new Response(null, {
        status: 303,
        headers: { location: `${BASE_URL}/`, "set-cookie": "MoodleSession=safe-cookie; path=/" },
      });
    });

    const result = await mintSessionFromMobileToken(
      BASE_URL,
      42,
      { wstoken: "ws-token", privatetoken: "private" },
      fetchImpl as unknown as typeof fetch,
    );
    expect(result).toEqual({ cookie: { name: "MoodleSession", value: "safe-cookie", source: "mobile-token" } });
    expect(seen[1]).toContain(`${BASE_URL}/admin/tool/mobile/autologin.php`);
  });

  it("returns null without a private token", async () => {
    const fetchImpl = vi.fn();
    await expect(
      mintSessionFromMobileToken(BASE_URL, 1, { wstoken: "ws-token" }, fetchImpl as unknown as typeof fetch),
    ).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns null when Moodle refuses the token", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ exception: "moodle_exception", errorcode: "invalidtoken" }), {
        status: 200,
      }),
    );
    await expect(
      mintSessionFromMobileToken(BASE_URL, 1, { wstoken: "ws", privatetoken: "p" }, fetchImpl as unknown as typeof fetch),
    ).resolves.toBeNull();
  });

  // Each of these says nothing about the token, so a caller must not drop it.
  it.each([
    ["Moodle is unreachable", async () => { throw new TypeError("fetch failed"); }],
    ["a proxy answers in Moodle's place", async () => new Response("<html>Bad gateway</html>", { status: 502 })],
    ["a page that is not Moodle's answer", async () => new Response("<html>Maintenance</html>", { status: 200 })],
    ["another client minted within six minutes", async () => Response.json({ exception: "moodle_exception", errorcode: "autologinkeygenerationlockout" })],
  ])("throws when %s", async (_case, respond) => {
    await expect(
      mintSessionFromMobileToken(BASE_URL, 1, { wstoken: "ws", privatetoken: "p" }, vi.fn(respond) as unknown as typeof fetch),
    ).rejects.toThrow();
  });

  it("ignores the cleared sentinel cookie", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("server.php")) {
        return new Response(JSON.stringify({ key: "k", autologinurl: `${BASE_URL}/admin/tool/mobile/autologin.php` }), { status: 200 });
      }
      // Moodle clears the old cookie before setting the real one; a broken run
      // that only clears must not be mistaken for a live session.
      return new Response(null, { status: 303, headers: { "set-cookie": "MoodleSession=deleted; path=/" } });
    });
    await expect(
      mintSessionFromMobileToken(BASE_URL, 1, { wstoken: "ws", privatetoken: "p" }, fetchImpl as unknown as typeof fetch),
    ).resolves.toBeNull();
  });
  it.each([200, 429, 502])("preserves the token when autologin answers HTTP %s without a Moodle refusal", async status => {
    const fetchImpl = vi.fn<typeof fetch>(async input => String(input).includes("server.php")
      ? Response.json({ key: "fixture-key" })
      : new Response("<html>Maintenance proxy</html>", { status, headers: { "content-type": "text/html" } }));
    await expect(mintSessionFromMobileToken(BASE_URL, 42, { wstoken: "ws", privatetoken: "private" }, fetchImpl)).rejects.toThrow();
  });

  it("returns null for a Moodle autologin refusal", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async input => String(input).includes("server.php")
      ? Response.json({ key: "fixture-key" })
      : new Response('<html><div class="errormessage">Invalid key</div><a href="https://docs.moodle.org/en/error/moodle/invalidkey">More information</a></html>', { headers: { "content-type": "text/html" } }));
    await expect(mintSessionFromMobileToken(BASE_URL, 42, { wstoken: "ws", privatetoken: "private" }, fetchImpl)).resolves.toBeNull();
  });

});


describe("loginWithMobileCredentials", () => {
  function tokenFetch(payload: unknown, seen?: Array<{ url: string; init?: RequestInit }>) {
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seen?.push({ url: String(input), init });
      return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
    });
  }

  it("posts the app credentials and returns both tokens", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = tokenFetch({ token: "ws-token", privatetoken: "private-token" }, seen);
    const result = await loginWithMobileCredentials(
      BASE_URL,
      " Alice ",
      "p@ss word",
      fetchImpl as unknown as typeof fetch,
    );

    expect(result).toEqual({
      token: { wstoken: "ws-token", privatetoken: "private-token" },
      siteUrl: BASE_URL,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`${BASE_URL}/login/token.php`);
    expect(seen[0]?.init?.method).toBe("POST");
    expect(new Headers(seen[0]?.init?.headers).get("user-agent")).toContain("MoodleMobile");
    expect(new Headers(seen[0]?.init?.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
    const body = new URLSearchParams(String(seen[0]?.init?.body));
    expect(body.get("username")).toBe("Alice");
    expect(body.get("password")).toBe("p@ss word");
    expect(body.get("service")).toBe("moodle_mobile_app");
  });

  it("omits a null private token", async () => {
    const fetchImpl = tokenFetch({ token: "ws-token", privatetoken: null });
    await expect(
      loginWithMobileCredentials(BASE_URL, "alice", "secret", fetchImpl as unknown as typeof fetch),
    ).resolves.toEqual({ token: { wstoken: "ws-token" }, siteUrl: BASE_URL });
  });

  it("requires both credentials before making a request", async () => {
    const fetchImpl = vi.fn();
    await expect(
      loginWithMobileCredentials(BASE_URL, "", "secret", fetchImpl as unknown as typeof fetch),
    ).rejects.toMatchObject({ name: "MobileLoginError", code: "missingcredentials" });
    await expect(
      loginWithMobileCredentials(BASE_URL, "alice", "", fetchImpl as unknown as typeof fetch),
    ).rejects.toMatchObject({ name: "MobileLoginError", code: "missingcredentials" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("surfaces Moodle's credential error code and message", async () => {
    const fetchImpl = tokenFetch({ error: "Invalid login, please try again", errorcode: "invalidlogin" });
    await expect(
      loginWithMobileCredentials(BASE_URL, "alice", "wrong", fetchImpl as unknown as typeof fetch),
    ).rejects.toMatchObject({
      name: "MobileLoginError",
      message: "Invalid login, please try again",
      code: "invalidlogin",
    });
  });

  it("retries once with www toggled on requirecorrectaccess", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, init });
      return new URL(url).hostname === "school.example.edu"
        ? new Response(JSON.stringify({ error: "Wrong host", errorcode: "requirecorrectaccess" }), { status: 200 })
        : new Response(JSON.stringify({ token: "ws", privatetoken: "pt" }), { status: 200 });
    });

    const result = await loginWithMobileCredentials(
      BASE_URL,
      "alice",
      "secret",
      fetchImpl as unknown as typeof fetch,
    );
    expect(result.siteUrl).toBe("https://www.school.example.edu");
    expect(seen.map(({ url }) => new URL(url).hostname)).toEqual([
      "school.example.edu",
      "www.school.example.edu",
    ]);
  });

  it("removes www when that is the host Moodle rejects", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) =>
      new URL(String(input)).hostname === "www.school.example.edu"
        ? new Response(JSON.stringify({ error: "Wrong host", errorcode: "requirecorrectaccess" }), { status: 200 })
        : new Response(JSON.stringify({ token: "ws", privatetoken: "pt" }), { status: 200 }),
    );
    const result = await loginWithMobileCredentials(
      "https://www.school.example.edu",
      "alice",
      "secret",
      fetchImpl as unknown as typeof fetch,
    );
    expect(result.siteUrl).toBe(BASE_URL);
  });

  it.each([
    ["a redirect", () => new Response(null, { status: 302, headers: { location: `${BASE_URL}/login/index.php` } }), "redirect"],
    ["a non-JSON page", () => new Response("<html>proxy</html>", { status: 200 }), "nonjsondata"],
    ["an HTTP error", () => new Response("nope", { status: 503 }), "http_503"],
    ["an empty success body", () => Response.json({}), "invalidresponse"],
  ])("reports %s", async (_case, respond, code) => {
    const fetchImpl = vi.fn(async () => respond());
    await expect(
      loginWithMobileCredentials(BASE_URL, "alice", "secret", fetchImpl as unknown as typeof fetch),
    ).rejects.toMatchObject({ name: "MobileLoginError", code });
  });

  it("refuses plaintext HTTP before transmitting credentials", async () => {
    const fetchImpl = vi.fn();
    await expect(
      loginWithMobileCredentials("http://school.example.edu", "alice", "secret", fetchImpl as unknown as typeof fetch),
    ).rejects.toMatchObject({ name: "MobileLoginError", code: "httpsrequired" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("wraps transport failures as a network error naming the active host", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (new URL(String(input)).hostname === "school.example.edu") {
        return Response.json({ error: "Wrong host", errorcode: "requirecorrectaccess" });
      }
      throw new TypeError("fetch failed");
    });
    await expect(
      loginWithMobileCredentials(BASE_URL, "alice", "secret", fetchImpl as unknown as typeof fetch),
    ).rejects.toMatchObject({
      name: "MobileLoginError",
      code: "network",
      message: expect.stringContaining("https://www.school.example.edu"),
    });
  });
});

describe("fetchMobileSiteInfo", () => {
  it("reads the token owner's profile from the REST endpoint with wstoken in the POST body", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.origin + url.pathname).toBe(`${BASE_URL}/webservice/rest/server.php`);
      expect(url.searchParams.has("wstoken")).toBe(false);
      expect(url.searchParams.get("wsfunction")).toBe("core_webservice_get_site_info");
      expect(url.searchParams.get("moodlewsrestformat")).toBe("json");
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("manual");
      expect(new URLSearchParams(String(init?.body)).get("wstoken")).toBe("ws-token");
      expect(new Headers(init?.headers).get("user-agent")).toContain("MoodleMobile");
      return Response.json({
        userid: 42,
        username: "alice",
        fullname: "Alice Smith",
        sitename: "Campus",
        siteurl: BASE_URL,
        lang: "en",
      });
    });

    await expect(
      fetchMobileSiteInfo(BASE_URL, "ws-token", fetchImpl as unknown as typeof fetch),
    ).resolves.toEqual({
      userid: 42,
      username: "alice",
      fullname: "Alice Smith",
      sitename: "Campus",
      siteurl: BASE_URL,
      lang: "en",
    });
  });

  it("rejects redirects from site info instead of following them", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302, headers: { location: `${BASE_URL}/login/` } }));
    await expect(
      fetchMobileSiteInfo(BASE_URL, "ws-token", fetchImpl as unknown as typeof fetch),
    ).rejects.toMatchObject({ name: "MobileLoginError", code: "redirect" });
  });

  it("accepts a numeric string userid", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ userid: "42", username: "alice" }));
    await expect(
      fetchMobileSiteInfo(BASE_URL, "ws-token", fetchImpl as unknown as typeof fetch),
    ).resolves.toMatchObject({ userid: 42, username: "alice" });
  });

  it("surfaces a Moodle REST fault", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ exception: "moodle_exception", errorcode: "invalidtoken", message: "Invalid token" }));
    await expect(
      fetchMobileSiteInfo(BASE_URL, "bad-token", fetchImpl as unknown as typeof fetch),
    ).rejects.toMatchObject({ name: "MobileLoginError", code: "invalidtoken", message: "Invalid token" });
  });

  it("rejects a response without a valid userid", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ username: "alice" }));
    await expect(
      fetchMobileSiteInfo(BASE_URL, "ws-token", fetchImpl as unknown as typeof fetch),
    ).rejects.toMatchObject({ name: "MobileLoginError", code: "invalidresponse" });
  });

  it("wraps transport failures as a network error", async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError("fetch failed"); });
    await expect(
      fetchMobileSiteInfo(BASE_URL, "ws-token", fetchImpl as unknown as typeof fetch),
    ).rejects.toMatchObject({ name: "MobileLoginError", code: "network" });
  });
});

describe("strict mobile token minting", () => {
  it("explains a refused autologin key", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ exception: "moodle_exception", errorcode: "invalidprivatetoken", message: "Invalid private token" }),
    );
    await expect(
      mintSessionFromMobileToken(
        BASE_URL,
        42,
        { wstoken: "ws", privatetoken: "bad" },
        fetchImpl as unknown as typeof fetch,
        { strict: true },
      ),
    ).rejects.toBeInstanceOf(MobileLoginError);
    await expect(
      mintSessionFromMobileToken(
        BASE_URL,
        42,
        { wstoken: "ws", privatetoken: "bad" },
        fetchImpl as unknown as typeof fetch,
        { strict: true },
      ),
    ).rejects.toMatchObject({ code: "invalidprivatetoken", message: "Invalid private token" });
  });

  it("throws when autologin redirects without setting a cookie", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/webservice/rest/server.php")) {
        return Response.json({ key: "key", autologinurl: `${BASE_URL}/admin/tool/mobile/autologin.php` });
      }
      return new Response(null, { status: 303, headers: { location: `${BASE_URL}/my/` } });
    });
    await expect(
      mintSessionFromMobileToken(
        BASE_URL,
        42,
        { wstoken: "ws", privatetoken: "pt" },
        fetchImpl as unknown as typeof fetch,
        { strict: true },
      ),
    ).rejects.toMatchObject({ code: "nocookie" });
  });

  it("throws on a Moodle HTML autologin refusal", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/webservice/rest/server.php")) return Response.json({ key: "key" });
      return new Response(
        '<html><div class="errormessage">Invalid key</div><a href="https://docs.moodle.org/en/error/moodle/invalidkey">More information</a></html>',
        { status: 200, headers: { "content-type": "text/html" } },
      );
    });
    await expect(
      mintSessionFromMobileToken(
        BASE_URL,
        42,
        { wstoken: "ws", privatetoken: "pt" },
        fetchImpl as unknown as typeof fetch,
        { strict: true },
      ),
    ).rejects.toMatchObject({ code: "invalidkey" });
  });

  it("throws the lockout code so the caller can tell the user to wait", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ exception: "moodle_exception", errorcode: "autologinkeygenerationlockout" }));
    await expect(
      mintSessionFromMobileToken(
        BASE_URL,
        42,
        { wstoken: "ws", privatetoken: "pt" },
        fetchImpl as unknown as typeof fetch,
        { strict: true },
      ),
    ).rejects.toMatchObject({ code: "autologinkeygenerationlockout" });
  });

  it("returns the minted cookie in strict mode too", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/webservice/rest/server.php")) return Response.json({ key: "key" });
      return new Response(null, {
        status: 303,
        headers: { location: `${BASE_URL}/my/`, "set-cookie": "MoodleSession=minted; path=/; HttpOnly" },
      });
    });
    await expect(
      mintSessionFromMobileToken(
        BASE_URL,
        42,
        { wstoken: "ws", privatetoken: "pt" },
        fetchImpl as unknown as typeof fetch,
        { strict: true },
      ),
    ).resolves.toEqual({ cookie: { name: "MoodleSession", value: "minted", source: "mobile-token" } });
  });
});
