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

for (const cachedSession of [
  {},
  {
    smartcanteenExpiresAt: "2020-01-01T00:00:00.000Z",
    smartcanteenSessionId: "expired-token",
  },
]) {
  test(`refreshes a ${cachedSession.smartcanteenSessionId === undefined ? "missing" : "expired"} token through Mina and SmartCanteen login`, async () => {
    const credentials = new MemoryCredentialStore({
      larkSessionId: "saved-lark-session",
      ...cachedSession,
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
    assert.equal(credentials.value.larkSessionId, "saved-lark-session");
    assert.equal(credentials.writes, 1);

    await client.getMenu("MDBD00000302", "lunch", "2026-08-04");
    assert.equal(calls.length, 4);
    assert.equal(calls[3]?.token, "fresh-token");
    assert.equal(credentials.writes, 1);
  });
}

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

test("requires a manually configured Lark session when no usable token exists", async () => {
  const credentials = new MemoryCredentialStore();
  let fetchCalls = 0;
  const client = new SmartCanteenClient({
    credentials,
    fetchImplementation: async () => {
      fetchCalls += 1;
      throw new Error("Unexpected request without credentials");
    },
  });

  await assert.rejects(
    client.getMenu("MDBD00000302", "lunch", "2026-08-04"),
    /Lark session is required.*bytecanteen auth set-lark-session <id>/,
  );
  await assert.rejects(
    client.searchBuildings("二号楼", 1, 20),
    /Lark session is required.*bytecanteen auth set-lark-session <id>/,
  );
  assert.equal(fetchCalls, 0);
  assert.equal(credentials.writes, 0);
});

for (const status of [200, 401, 403]) {
  test(`requires a manual update when Lark rejects the supplied session (HTTP ${status})`, async () => {
    const credentials = new MemoryCredentialStore({ larkSessionId: "invalid-lark-session" });
    let fetchCalls = 0;
    const client = new SmartCanteenClient({
      credentials,
      fetchImplementation: async (input, init) => {
        fetchCalls += 1;
        assert.match(String(input), /mina\/v2\/login$/);
        assert.equal(JSON.parse(String(init?.body)).sessionid, "invalid-lark-session");
        return jsonResponse({ code: 401, message: "session invalid-lark-session expired" }, status);
      },
    });

    await assert.rejects(client.getMenu("MDBD00000302", "lunch", "2026-08-04"), (error: Error) => {
      assert.match(error.message, /bytecanteen auth set-lark-session <id>/);
      assert.doesNotMatch(error.message, /invalid-lark-session/);
      return true;
    });

    assert.equal(fetchCalls, 1);
    assert.equal(credentials.writes, 0);
    assert.deepEqual(credentials.value, { larkSessionId: "invalid-lark-session" });
  });
}

test("reports rejected Mina codes without reacquiring Lark or retrying login", async () => {
  const credentials = new MemoryCredentialStore({ larkSessionId: "saved-lark-session" });
  let fetchCalls = 0;
  const client = new SmartCanteenClient({
    credentials,
    fetchImplementation: async (input, init) => {
      fetchCalls += 1;
      const address = String(input);
      if (address.includes("mina/v2/login")) {
        assert.equal(JSON.parse(String(init?.body)).sessionid, "saved-lark-session");
        return jsonResponse({ data: { code: "stale-mina-code" } });
      }
      assert.match(address, /login\/v3\?code=stale-mina-code$/);
      return jsonResponse({ code: 401, message: "login session expired" });
    },
  });

  await assert.rejects(
    client.getMenu("MDBD00000302", "lunch", "2026-08-04"),
    /Authentication failed.*bytecanteen auth set-lark-session <id>/,
  );

  assert.equal(fetchCalls, 2);
  assert.equal(credentials.writes, 0);
  assert.deepEqual(credentials.value, { larkSessionId: "saved-lark-session" });
});

test("automatically obtains a missing token for building searches", async () => {
  const credentials = new MemoryCredentialStore({
    larkSessionId: "saved-lark-session",
    smartcanteenExpiresAt: "2020-01-01T00:00:00.000Z",
  });
  let fetchCalls = 0;
  const client = new SmartCanteenClient({
    credentials,
    fetchImplementation: async (input, init) => {
      fetchCalls += 1;
      const address = String(input);
      if (address.includes("mina/v2/login")) {
        assert.equal(JSON.parse(String(init?.body)).sessionid, "saved-lark-session");
        return jsonResponse({ data: { code: "mina-code" } });
      }
      if (address.includes("login/v3")) {
        return jsonResponse({ data: { token: "fresh-token" } });
      }
      assert.equal(new Headers(init?.headers).get("lark-miniapp-token"), "fresh-token");
      return jsonResponse({ code: 200, data: [BUILDING] });
    },
  });

  assert.deepEqual(await client.searchBuildings("二号楼", 1, 20), [BUILDING]);
  assert.equal(fetchCalls, 3);
  assert.deepEqual(credentials.value, {
    larkSessionId: "saved-lark-session",
    smartcanteenSessionId: "fresh-token",
  });
});

test("stops after one automatic refresh if the query still fails authentication", async () => {
  const credentials = new MemoryCredentialStore({
    larkSessionId: "saved-lark-session",
    smartcanteenSessionId: "rejected-token",
  });
  let fetchCalls = 0;
  const client = new SmartCanteenClient({
    credentials,
    fetchImplementation: async (input) => {
      fetchCalls += 1;
      const address = String(input);
      if (address.includes("mina/v2/login")) {
        return jsonResponse({ data: { code: "mina-code" } });
      }
      if (address.includes("login/v3")) {
        return jsonResponse({ data: { token: "fresh-token" } });
      }
      return jsonResponse({ code: 401, message: "token rejected" }, 401);
    },
  });

  await assert.rejects(client.getMenu("MDBD00000302", "lunch", "2026-08-04"), /token rejected/);
  assert.equal(fetchCalls, 4);
  assert.equal(credentials.writes, 1);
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
