import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import test from "node:test";
import { CookieJar } from "tough-cookie";
import { createLarkCookieJar, sanitizeLarkCookies } from "../src/lark-cookies.ts";
import { assertTrustedUrl, LarkSessionManager, type LoginEvent, type LoginOptions } from "../src/lark-session.ts";
import type { CredentialStore, Credentials } from "../src/types.ts";

class MemoryStore implements CredentialStore {
  value: Credentials;
  writes = 0;
  constructor(value: Credentials = {}) { this.value = value; }
  async read() { return structuredClone(this.value); }
  async write(value: Credentials) { this.writes += 1; this.value = structuredClone(value); }
}

function json(body: unknown, headers: Record<string, string> = {}, status = 200) {
  return new Response(JSON.stringify(body), { status, headers });
}

function options(overrides: Partial<LoginOptions> = {}): LoginOptions {
  return { force: false, timeoutMs: 5_000, pollIntervalMs: 1, onEvent: () => {}, ...overrides };
}

const oldCredentials: Credentials = { larkSessionId: "old-secret", smartcanteenSessionId: "canteen-secret" };
const SESSION = "XN0YXJ0-123e4567-e89b-42d3-a456-426614174000-WVuZA";
const sessionCookie = `session_list=${SESSION}; Domain=.feishu.cn; Path=/; Secure; HttpOnly`;

function loginFetch(calls: string[], cookie = sessionCookie): typeof fetch {
  let polls = 0;
  return async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    const headers = new Headers(init?.headers);
    if (url.pathname === "/accounts/qrlogin/init") {
      assert.equal(init?.redirect, "manual");
      assert.deepEqual(JSON.parse(String(init.body)), { biz_type: null, redirect_uri: "https://ask.feishu.cn/" });
      return json({ code: 0, data: { step_info: { token: "qr-secret" } } }, {
        "x-flow-key": "flow-secret", "set-cookie": "challenge=private; Path=/; Secure",
      });
    }
    if (url.pathname === "/accounts/qrlogin/polling") {
      assert.equal(headers.get("x-flow-key"), "flow-secret");
      assert.match(headers.get("cookie") ?? "", /challenge=private/);
      polls += 1;
      return json({ code: 0, data: polls === 1 ? { next_step: "qrlogin", step_info: { status: 2 } } : {
        next_step: "enter_app", step_info: { cross_login_uri: "https://login.feishu.cn/cross?ticket=private" },
      } });
    }
    if (url.pathname === "/cross") {
      assert.equal(headers.get("cookie"), null, "host-only challenge must not leak to login.feishu.cn");
      return new Response(null, { status: 302, headers: { location: "https://ask.feishu.cn/", "set-cookie": cookie } });
    }
    if (url.hostname === "ask.feishu.cn") {
      assert.match(headers.get("cookie") ?? "", /session/);
      return new Response("<html>Welcome</html>");
    }
    if (url.pathname.endsWith("mina/v2/login")) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.appid, "cli_9f847db13cead00d");
      assert.equal(headers.get("cookie"), null);
      return body.sessionid === SESSION
        ? json({ code: 0, data: { code: "mina-code" } })
        : json({ code: 401, message: `session ${body.sessionid} expired` });
    }
    throw new Error(`Unexpected request: ${url.origin}${url.pathname}`);
  };
}

test("QR login sends and saves the complete opaque session_list token and clears old canteen credentials", async () => {
  const credentials = new MemoryStore(oldCredentials);
  const calls: string[] = [];
  const events: LoginEvent[] = [];
  let qrPath = "";
  const manager = new LarkSessionManager({ credentials, fetchImplementation: loginFetch(calls) });
  const result = await manager.login(options({ force: true, onEvent: (event) => {
    events.push(event);
    if (event.event === "qr") {
      qrPath = event.qrImagePath;
      assert.equal(statSync(qrPath).mode & 0o777, 0o600);
      assert.equal(statSync(new URL(".", `file://${qrPath}`)).mode & 0o777, 0o700);
      assert.equal(readFileSync(qrPath).subarray(1, 4).toString(), "PNG");
    }
  } }));
  assert.deepEqual(result, { event: "complete", larkSessionSaved: true, reused: false });
  assert.equal(credentials.value.larkSessionId, SESSION);
  assert.equal(credentials.value.smartcanteenSessionId, undefined);
  assert.equal(credentials.value.larkCookies?.find((cookie) => cookie.key === "session_list")?.value, SESSION);
  assert.equal(credentials.writes, 1);
  assert.deepEqual(events.map((event) => event.event), ["qr", "scanned", "approved"]);
  assert.equal(calls.filter((call) => call.endsWith("mina/v2/login")).length, 1);
  assert.doesNotMatch(JSON.stringify({ result, events }), /secret|private|mina-code/);
  assert.equal(JSON.stringify({ result, events }).includes(SESSION), false);
  assert.equal(existsSync(qrPath), false);
});

test("a rejected session_list token preserves saved credentials without exposing the token", async () => {
  const credentials = new MemoryStore(oldCredentials);
  const checked: string[] = [];
  const manager = new LarkSessionManager({
    credentials,
    fetchImplementation: loginFetch([]),
    validateSession: async (session) => { checked.push(session); return false; },
  });

  await assert.rejects(manager.login(options({ force: true })), (error: Error & { code?: string }) => {
    assert.equal(error.code, "NO_USABLE_SESSION");
    assert.equal(error.message.includes(SESSION), false);
    return true;
  });
  assert.deepEqual(checked, [SESSION]);
  assert.equal(credentials.writes, 0);
  assert.deepEqual(credentials.value, oldCredentials);
});

test("login validates and reuses an existing session without QR or credential writes", async () => {
  const credentials = new MemoryStore(oldCredentials);
  const checked: string[] = [];
  const manager = new LarkSessionManager({
    credentials,
    validateSession: async (session) => { checked.push(session); return true; },
    fetchImplementation: async () => { throw new Error("Should not start QR"); },
  });
  assert.equal((await manager.login(options())).reused, true);
  assert.deepEqual(checked, ["old-secret"]);
  assert.equal(credentials.writes, 0);
  assert.deepEqual(credentials.value, oldCredentials);
});

test("login falls back to QR after a saved session is rejected", async () => {
  const credentials = new MemoryStore(oldCredentials);
  const calls: string[] = [];
  const manager = new LarkSessionManager({ credentials, fetchImplementation: loginFetch(calls) });
  assert.equal((await manager.login(options())).reused, false);
  assert.match(calls[0]!, /mina\/v2\/login/);
  assert.equal(credentials.value.larkSessionId, SESSION);
});

test("a saved cookie jar can recover a session without QR", async () => {
  const jar = new CookieJar();
  await jar.setCookie(sessionCookie, "https://login.feishu.cn/");
  const credentials = new MemoryStore({ ...oldCredentials, larkCookies: jar.serializeSync()?.cookies ?? [] });
  const calls: string[] = [];
  const manager = new LarkSessionManager({ credentials, fetchImplementation: loginFetch(calls) });
  assert.equal((await manager.login(options())).reused, true);
  assert.equal(credentials.value.larkSessionId, SESSION);
  assert.equal(calls.some((call) => call.includes("qrlogin")), false);
});

test("a host-only session_list can be selected without sending it to other hosts", async () => {
  const credentials = new MemoryStore();
  const manager = new LarkSessionManager({
    credentials,
    fetchImplementation: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/init")) {
        return json({ code: 0, data: { step_info: { token: "qr-secret" } } }, { "x-flow-key": "flow-secret" });
      }
      if (url.pathname.endsWith("/polling")) {
        return json({ code: 0, data: { next_step: "enter_app", step_info: {} } }, {
          "set-cookie": `session_list=${SESSION}; Path=/accounts; Secure`,
        });
      }
      return new Response("Welcome");
    },
    validateSession: async (session) => session === SESSION,
  });
  await manager.login(options());
  assert.equal(credentials.value.larkSessionId, SESSION);
  const jar = createLarkCookieJar(credentials.value.larkCookies);
  assert.equal(await jar.getCookieString("https://ask.feishu.cn/"), "");
});

test("unauthorized cookie warm-up falls back to QR, while refresh starts with a clean jar", async () => {
  const jar = new CookieJar();
  jar.setCookieSync("stale=old; Domain=.feishu.cn; Path=/; Secure", "https://accounts.feishu.cn/");
  for (const force of [false, true]) {
    const credentials = new MemoryStore({ ...oldCredentials, larkCookies: jar.serializeSync()!.cookies });
    const baseFetch = loginFetch([]);
    let startedQr = false;
    const manager = new LarkSessionManager({ credentials, fetchImplementation: async (input, init) => {
      const url = new URL(String(input));
      if (!startedQr && url.hostname === "ask.feishu.cn") return new Response(null, { status: 401 });
      if (url.pathname.endsWith("/init")) {
        startedQr = true;
        if (force) assert.equal(new Headers(init?.headers).get("cookie"), null);
      }
      // The base fixture expects an otherwise empty login.feishu.cn cookie header.
      if (url.pathname === "/cross") {
        return new Response(null, { status: 302, headers: { location: "https://ask.feishu.cn/", "set-cookie": sessionCookie } });
      }
      return baseFetch(input, init);
    } });
    await manager.login(options({ force }));
    assert.equal(startedQr, true);
    assert.equal(credentials.value.larkSessionId, SESSION);
  }
});

test("a session cookie alone cannot replace session_list; failed refresh preserves old credentials", async () => {
  const credentials = new MemoryStore(oldCredentials);
  let qrPath = "";
  const manager = new LarkSessionManager({
    credentials, fetchImplementation: loginFetch([], "session=wrong-secret; Domain=.feishu.cn; Path=/; Secure"),
  });
  await assert.rejects(manager.login(options({ force: true, onEvent: (event) => {
    if (event.event === "qr") qrPath = event.qrImagePath;
  } })), /session_list cookie was missing or rejected/);
  assert.deepEqual(credentials.value, oldCredentials);
  assert.equal(credentials.writes, 0);
  assert.equal(existsSync(qrPath), false);
});

for (const failure of ["expired", "timeout", "cancelled", "untrusted", "invalid-json", "server-error"] as const) {
  test(`${failure} ends login, removes QR, and preserves credentials`, async () => {
    const credentials = new MemoryStore(oldCredentials);
    const controller = new AbortController();
    const baseFetch = loginFetch([]);
    let qrPath = "";
    const manager = new LarkSessionManager({ credentials, fetchImplementation: async (input, init) => {
      if (String(input).includes("polling")) {
        if (failure === "expired") return json({ code: 0, data: { step_info: { status: 5 } } });
        if (failure === "invalid-json") return new Response("secret not JSON");
        if (failure === "server-error") return json({ code: 1, message: "secret" });
        if (failure === "untrusted") return json({ code: 0, data: { next_step: "enter_app", step_info: { cross_login_uri: "https://evil.example/?secret=private" } } });
        if (failure === "timeout") {
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
          return json({ code: 0, data: { step_info: { status: 1 } } });
        }
      }
      return baseFetch(input, init);
    } });
    const codes = { expired: "QR_EXPIRED", timeout: "TIMEOUT", cancelled: "CANCELLED", untrusted: "UNTRUSTED_REDIRECT", "invalid-json": "INVALID_RESPONSE", "server-error": "QR_REJECTED" };
    await assert.rejects(manager.login(options({
      force: true, timeoutMs: failure === "timeout" ? 60 : 5_000, signal: controller.signal,
      onEvent: (event) => {
        if (event.event === "qr") {
          qrPath = event.qrImagePath;
          if (failure === "cancelled") controller.abort();
        }
      },
    })), (error: Error & { code?: string }) => {
      assert.equal(error.code, codes[failure]);
      assert.doesNotMatch(error.message, /secret|private/);
      return true;
    });
    assert.deepEqual(credentials.value, oldCredentials);
    assert.equal(credentials.writes, 0);
    assert.equal(existsSync(qrPath), false);
  });
}

test("only trusted HTTPS redirects are allowed, including restricted larkoffice and passport paths", () => {
  for (const url of ["https://ask.feishu.cn/", "https://open.larkoffice.com/open-apis/authen/v1/authorize", "https://passport.feishu.cn/accounts/page/login"]) {
    assert.doesNotThrow(() => assertTrustedUrl(url));
  }
  for (const url of ["http://ask.feishu.cn/", "https://ask.feishu.cn.evil.com/", "https://evil.com/?secret", "https://user:pass@ask.feishu.cn/", "https://open.larkoffice.com/anything", "https://passport.feishu.cn/anything", "https://ask.feishu.cn:8443/"]) {
    assert.throws(() => assertTrustedUrl(url), /untrusted/);
  }
});

test("cookie jar respects domains, paths, security and expiry, and persists only Feishu cookies", async () => {
  const jar = new CookieJar();
  const origin = "https://accounts.feishu.cn/accounts/qrlogin/init";
  await jar.setCookie("host=one; Secure; Path=/accounts", origin);
  await jar.setCookie("shared=two; Domain=.feishu.cn; Path=/; Secure", origin);
  await jar.setCookie("expired=three; Max-Age=0; Path=/", origin);
  await jar.setCookie("other=four; Secure; Path=/", "https://open.larkoffice.com/");
  await assert.rejects(jar.setCookie("evil=no; Domain=evil.com", origin));
  const saved = sanitizeLarkCookies(jar.serializeSync()?.cookies);
  const restored = createLarkCookieJar([...saved, null, { key: "bad", value: "bad", domain: 12 }]);
  assert.equal(await restored.getCookieString("https://login.feishu.cn/"), "shared=two");
  assert.equal(await restored.getCookieString("https://accounts.feishu.cn/accountsevil"), "shared=two");
  assert.equal(await restored.getCookieString("http://accounts.feishu.cn/accounts"), "");
  assert.equal(await restored.getCookieString("https://open.larkoffice.com/"), "");
  assert.match(await restored.getCookieString(origin), /host=one/);
  assert.doesNotMatch(JSON.stringify(saved), /expired|other/);
});

test("Mina server failures do not silently initiate a QR login even with an auth-related message", async () => {
  const credentials = new MemoryStore(oldCredentials);
  let requests = 0;
  const manager = new LarkSessionManager({ credentials, fetchImplementation: async () => {
    requests += 1;
    return json({ code: 500, message: "session service failed with secret" }, {}, 500);
  } });
  await assert.rejects(manager.login(options()), /Could not validate Lark session/);
  assert.equal(requests, 1);
  assert.equal(credentials.writes, 0);
});
