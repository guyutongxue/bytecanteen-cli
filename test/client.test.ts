import assert from "node:assert/strict";
import test from "node:test";
import {
  SmartCanteenClient,
  hasUsableSmartCanteenSession,
} from "../src/client.ts";
import type {
  Building,
  CredentialStore,
  Credentials,
  LarkSessionAcquirer,
  MenuData,
} from "../src/types.ts";

class MemoryCredentialStore implements CredentialStore {
  value: Credentials;
  writes = 0;

  constructor(value: Credentials = {}) {
    this.value = { ...value };
  }

  async read(): Promise<Credentials> {
    return { ...this.value };
  }

  async write(credentials: Credentials): Promise<void> {
    this.value = { ...credentials };
    this.writes += 1;
  }
}

class FixedLarkSessionAcquirer implements LarkSessionAcquirer {
  calls = 0;
  private readonly sessionId: string;

  constructor(sessionId = "fresh-lark-session") {
    this.sessionId = sessionId;
  }

  async acquire(): Promise<string> {
    this.calls += 1;
    return this.sessionId;
  }
}

const MENU: MenuData = {
  buildingCode: "MDBD00000302",
  buildingName: "北京二号楼",
  cityCode: "MDCY00000001",
  cityName: "北京市",
  hidingReason: null,
  isShowTimeLabel: true,
  mealTimeCode: "LUNCH",
  mealTimeName: "午餐",
  menuEndTime: "14:00:00",
  menuSites: [],
  menuStartTime: "12:00:00",
};

const BUILDING: Building = {
  address: "北京市海淀区",
  cityName: "北京市",
  mdmCode: "MDBD00000302",
  regionName: "海淀区",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("uses a valid cached SmartCanteen token for menu requests", async () => {
  const credentials = new MemoryCredentialStore({
    larkSessionId: "lark-session",
    smartcanteenExpiresAt: "2030-01-01T00:00:00.000Z",
    smartcanteenSessionId: "cached-token",
  });
  const calls: { input: string; init: RequestInit | undefined }[] = [];
  const client = new SmartCanteenClient({
    credentials,
    fetchImplementation: async (input, init) => {
      calls.push({ input: String(input), init });
      return jsonResponse({ code: 200, data: MENU, message: "success" });
    },
    now: () => Date.parse("2026-08-04T00:00:00.000Z"),
  });

  const result = await client.getMenu("MDBD00000302", "lunch", "2026-08-04");

  assert.deepEqual(result, MENU);
  assert.equal(calls.length, 1);
  assert.match(calls[0]?.input ?? "", /menu\/detail\/v3$/);
  assert.equal(new Headers(calls[0]?.init?.headers).get("lark-miniapp-token"), "cached-token");
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), {
    buildingCode: "MDBD00000302",
    menuDate: "2026-08-04",
    timeCode: "lunch",
  });
});

test("refreshes an expired token through Mina and SmartCanteen login", async () => {
  const credentials = new MemoryCredentialStore({
    larkSessionId: "saved-lark-session",
    smartcanteenExpiresAt: "2020-01-01T00:00:00.000Z",
    smartcanteenSessionId: "expired-token",
  });
  const calls: { body: unknown; input: string; token: string | null }[] = [];
  const client = new SmartCanteenClient({
    credentials,
    fetchImplementation: async (input, init) => {
      const address = String(input);
      calls.push({
        input: address,
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
        token: new Headers(init?.headers).get("lark-miniapp-token"),
      });
      if (address.includes("mina/v2/login")) {
        return jsonResponse({ code: 0, data: { code: "mina-code" } });
      }
      if (address.includes("login/v3")) {
        return jsonResponse({ code: 200, data: { expiresIn: 2_000_000_000, token: "fresh-token" } });
      }
      return jsonResponse({ code: 200, data: MENU, message: "success" });
    },
    now: () => Date.parse("2026-08-04T00:00:00.000Z"),
  });

  await client.getMenu("MDBD00000302", "lunch", "2026-08-04");

  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0]?.body, {
    appid: "cli_9f847db13cead00d",
    sessionid: "saved-lark-session",
  });
  assert.match(calls[1]?.input ?? "", /login\/v3\?code=mina-code$/);
  assert.equal(calls[2]?.token, "fresh-token");
  assert.equal(credentials.value.smartcanteenSessionId, "fresh-token");
  assert.equal(credentials.value.smartcanteenExpiresAt, "2033-05-18T03:33:20.000Z");
});

test("retries an authentication-failed menu request once with a refreshed token", async () => {
  const credentials = new MemoryCredentialStore({
    larkSessionId: "saved-lark-session",
    smartcanteenSessionId: "bad-token",
  });
  let menuCalls = 0;
  const client = new SmartCanteenClient({
    credentials,
    fetchImplementation: async (input, init) => {
      const address = String(input);
      if (address.includes("mina/v2/login")) {
        return jsonResponse({ data: { code: "mina-code" } });
      }
      if (address.includes("login/v3")) {
        return jsonResponse({ data: { expiresIn: 2_000_000_000, token: "good-token" } });
      }
      menuCalls += 1;
      const token = new Headers(init?.headers).get("lark-miniapp-token");
      if (token === "bad-token") {
        return jsonResponse({ code: 401, message: "token expired" });
      }
      return jsonResponse({ code: 200, data: MENU, message: "success" });
    },
    now: () => Date.parse("2026-08-04T00:00:00.000Z"),
  });

  const result = await client.getMenu("MDBD00000302", "lunch", "2026-08-04");

  assert.deepEqual(result, MENU);
  assert.equal(menuCalls, 2);
  assert.equal(credentials.value.smartcanteenSessionId, "good-token");
});

test("reacquires an invalid Lark session and preserves it with the refreshed token", async () => {
  const credentials = new MemoryCredentialStore({ larkSessionId: "invalid-lark-session" });
  const acquirer = new FixedLarkSessionAcquirer();
  let minaCalls = 0;
  const client = new SmartCanteenClient({
    credentials,
    larkSessionAcquirer: acquirer,
    fetchImplementation: async (input, init) => {
      const address = String(input);
      if (address.includes("mina/v2/login")) {
        minaCalls += 1;
        const sessionId = JSON.parse(String(init?.body)).sessionid;
        if (sessionId === "invalid-lark-session") {
          return jsonResponse({ code: 401, message: "session expired" }, 401);
        }
        return jsonResponse({ data: { code: "mina-code" } });
      }
      if (address.includes("login/v3")) {
        return jsonResponse({ data: { token: "good-token" } });
      }
      return jsonResponse({ code: 200, data: MENU, message: "success" });
    },
  });

  await client.getMenu("MDBD00000302", "lunch", "2026-08-04");

  assert.equal(minaCalls, 2);
  assert.equal(acquirer.calls, 1);
  assert.equal(credentials.value.larkSessionId, "fresh-lark-session");
  assert.equal(credentials.value.smartcanteenSessionId, "good-token");
});

test("reacquires Lark when SmartCanteen rejects a Mina code", async () => {
  const credentials = new MemoryCredentialStore({ larkSessionId: "saved-lark-session" });
  const acquirer = new FixedLarkSessionAcquirer();
  const client = new SmartCanteenClient({
    credentials,
    larkSessionAcquirer: acquirer,
    fetchImplementation: async (input, init) => {
      const address = String(input);
      if (address.includes("mina/v2/login")) {
        const sessionId = JSON.parse(String(init?.body)).sessionid;
        return jsonResponse({
          data: { code: sessionId === "saved-lark-session" ? "stale-mina-code" : "fresh-mina-code" },
        });
      }
      if (address.includes("login/v3?code=stale-mina-code")) {
        return jsonResponse({ code: 401, message: "login session expired" });
      }
      if (address.includes("login/v3?code=fresh-mina-code")) {
        return jsonResponse({ data: { token: "good-token" } });
      }
      return jsonResponse({ code: 200, data: MENU, message: "success" });
    },
  });

  await client.getMenu("MDBD00000302", "lunch", "2026-08-04");

  assert.equal(acquirer.calls, 1);
  assert.equal(credentials.value.larkSessionId, "fresh-lark-session");
  assert.equal(credentials.value.smartcanteenSessionId, "good-token");
});

test("searches buildings with the expected query and authentication header", async () => {
  const client = new SmartCanteenClient({
    credentials: new MemoryCredentialStore({ smartcanteenSessionId: "cached-token" }),
    fetchImplementation: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.searchParams.get("keyword"), "二号楼");
      assert.equal(url.searchParams.get("page"), "2");
      assert.equal(url.searchParams.get("size"), "20");
      assert.equal(new Headers(init?.headers).get("lark-miniapp-token"), "cached-token");
      return jsonResponse({ code: 200, data: [BUILDING], message: "success" });
    },
  });

  assert.deepEqual(await client.searchBuildings("二号楼", 2, 20), [BUILDING]);
});

test("determines cached token usability from expiry", () => {
  assert.equal(
    hasUsableSmartCanteenSession(
      { smartcanteenExpiresAt: "2026-08-04T00:01:00.000Z", smartcanteenSessionId: "token" },
      Date.parse("2026-08-04T00:00:00.000Z"),
    ),
    true,
  );
  assert.equal(
    hasUsableSmartCanteenSession(
      { smartcanteenExpiresAt: "2026-08-04T00:00:29.000Z", smartcanteenSessionId: "token" },
      Date.parse("2026-08-04T00:00:00.000Z"),
    ),
    false,
  );
});
