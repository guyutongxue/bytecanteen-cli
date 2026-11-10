import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseMenuDate, runCli, todayInShanghai } from "../src/cli.ts";
import { LarkLoginError, type LoginOptions } from "../src/lark-session.ts";
import type {
  Building,
  CredentialStore,
  Credentials,
  MealTime,
  MenuData,
} from "../src/types.ts";

class TextBuffer {
  value = "";

  write(chunk: string): void {
    this.value += chunk;
  }
}

class MemoryCredentialStore implements CredentialStore {
  value: Credentials = {};

  async read(): Promise<Credentials> {
    return { ...this.value };
  }

  async write(credentials: Credentials): Promise<void> {
    this.value = { ...credentials };
  }
}

const MENU: MenuData = {
  buildingCode: "MDBD00000302",
  buildingName: null,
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

function runtimeFixture() {
  const stdout = new TextBuffer();
  const stderr = new TextBuffer();
  const credentials = new MemoryCredentialStore();
  const menuCalls: { buildingCode: string; date: string; meal: MealTime }[] = [];
  const imageCalls: { date: string; outputPath: string }[] = [];
  return {
    credentials,
    imageCalls,
    menuCalls,
    runtime: {
      client: {
        getMenu: async (buildingCode: string, meal: MealTime, date: string) => {
          menuCalls.push({ buildingCode, meal, date });
          return MENU;
        },
        searchBuildings: async () => [BUILDING],
      },
      credentials,
      renderMenu: async (_menu: MenuData, date: string, outputPath: string) => {
        imageCalls.push({ date, outputPath });
      },
      stderr,
      stdout,
    },
    stderr,
    stdout,
  };
}

test("menu prints JSON and renders only when output is specified", async () => {
  const fixture = runtimeFixture();

  await runCli(
    ["menu", "MDBD00000302", "lunch", "--date", "2026-08-04", "--output", "menu.webp"],
    fixture.runtime,
  );

  assert.deepEqual(fixture.menuCalls, [
    { buildingCode: "MDBD00000302", date: "2026-08-04", meal: "lunch" },
  ]);
  assert.deepEqual(fixture.imageCalls, [{ date: "2026-08-04", outputPath: "menu.webp" }]);
  assert.deepEqual(JSON.parse(fixture.stdout.value), MENU);
  assert.equal(fixture.stderr.value, "");
});

test("buildings outputs the raw building list", async () => {
  const fixture = runtimeFixture();

  await runCli(["buildings", "二号楼", "--page", "2", "--size", "20"], fixture.runtime);

  assert.deepEqual(JSON.parse(fixture.stdout.value), [BUILDING]);
});

test("auth commands persist manually supplied sessions without exposing them", async () => {
  const fixture = runtimeFixture();

  await runCli(["auth", "set-lark-session", "lark-secret"], fixture.runtime);
  await runCli(
    ["auth", "set-smartcanteen-session", "smart-secret", "--expires-at", "2030-01-01T00:00:00Z"],
    fixture.runtime,
  );
  await runCli(["auth", "status"], fixture.runtime);

  assert.deepEqual(fixture.credentials.value, {
    larkSessionId: "lark-secret",
    smartcanteenExpiresAt: "2030-01-01T00:00:00.000Z",
    smartcanteenSessionId: "smart-secret",
  });
  assert.match(fixture.stdout.value, /smartcanteenSessionSaved/);
  assert.doesNotMatch(fixture.stdout.value, /smart-secret|lark-secret/);
});

test("setting Lark clears the cached SmartCanteen session and expiry", async () => {
  const fixture = runtimeFixture();
  fixture.credentials.value = {
    larkSessionId: "old-lark-secret",
    smartcanteenSessionId: "old-smart-secret",
    smartcanteenExpiresAt: "2030-01-01T00:00:00.000Z",
  };

  await runCli(["auth", "set-lark-session", "new-lark-secret"], fixture.runtime);
  await runCli(["auth", "status"], fixture.runtime);

  assert.deepEqual(fixture.credentials.value, { larkSessionId: "new-lark-secret" });
  const output = fixture.stdout.value.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(output[1], {
    larkSessionSaved: true,
    smartcanteenExpiresAt: null,
    smartcanteenSessionSaved: false,
    smartcanteenSessionUsable: false,
  });
  assert.doesNotMatch(fixture.stdout.value + fixture.stderr.value, /secret/);
});

test("rejects empty manual Lark sessions without overwriting credentials", async () => {
  const fixture = runtimeFixture();
  fixture.credentials.value = { larkSessionId: "saved-lark-session" };

  await assert.rejects(
    runCli(["auth", "set-lark-session", "  "], fixture.runtime),
    /Lark session ID must not be empty/,
  );

  assert.deepEqual(fixture.credentials.value, { larkSessionId: "saved-lark-session" });
  assert.equal(fixture.stdout.value, "");
});

test("login help does not change credentials or start authentication", async () => {
  const fixture = runtimeFixture();

  await runCli(["auth", "login", "--help"], fixture.runtime);

  assert.deepEqual(fixture.credentials.value, {});
  assert.match(fixture.stdout.value, /session_list/);
});

for (const command of ["login", "refresh"]) {
  test(`${command} emits parseable JSON events without terminal QR art`, async () => {
    const fixture = runtimeFixture();
    await runCli(["auth", command, "--json", "--timeout-ms", "300000", "--poll-interval-ms", "2000"], {
      ...fixture.runtime,
      larkLogin: async (options: LoginOptions) => {
        assert.equal(options.force, command === "refresh");
        assert.equal(options.timeoutMs, 300_000);
        assert.equal(options.pollIntervalMs, 2_000);
        assert.equal(options.showTerminalQr, undefined);
        options.onEvent({ event: "qr", qrImagePath: "/tmp/qr.png", expiresAt: "2030-01-01T00:00:00Z" });
        options.onEvent({ event: "scanned" });
        return { event: "complete", larkSessionSaved: true, reused: false };
      },
    });
    const events = fixture.stdout.value.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(events.map((event) => event.event), ["qr", "scanned", "complete"]);
    assert.equal(fixture.stderr.value, "");
  });
}

test("interactive login displays QR and progress, then a readable result", async () => {
  const fixture = runtimeFixture();
  await runCli(["auth", "login"], {
    ...fixture.runtime,
    larkLogin: async (options) => {
      options.showTerminalQr?.("QR ART");
      options.onEvent({ event: "scanned" });
      return { event: "complete", larkSessionSaved: true, reused: false };
    },
  });
  assert.match(fixture.stderr.value, /QR ART/);
  assert.match(fixture.stderr.value, /confirm on your phone/);
  assert.match(fixture.stdout.value, /Lark session saved/);
});

test("JSON login failures include a stable error code and restore signal listeners", async () => {
  const fixture = runtimeFixture();
  const listenerCount = process.listenerCount("SIGINT");
  await assert.rejects(runCli(["auth", "refresh", "--json"], {
    ...fixture.runtime,
    larkLogin: async () => { throw new LarkLoginError("QR_EXPIRED", "QR expired"); },
  }), /QR expired/);
  assert.deepEqual(JSON.parse(fixture.stdout.value), { event: "error", code: "QR_EXPIRED", message: "QR expired" });
  assert.equal(fixture.stderr.value, "");
  assert.equal(process.listenerCount("SIGINT"), listenerCount);
});

test("invalid login timing arguments fail before invoking login", async () => {
  for (const value of ["0", "-1", "1.5", "2147483648", "Infinity"]) {
    const fixture = runtimeFixture();
    await assert.rejects(runCli(["auth", "login", `--timeout-ms=${value}`], {
      ...fixture.runtime,
      larkLogin: async () => { assert.fail("Login must not run"); },
    }), /positive integer|must not exceed/);
  }
});

test("manual session import supports stdin without exposing the value", async () => {
  const fixture = runtimeFixture();
  await runCli(["auth", "set-lark-session", "--stdin"], {
    ...fixture.runtime, readSessionFromStdin: async () => "stdin-secret",
  });
  assert.deepEqual(fixture.credentials.value, { larkSessionId: "stdin-secret" });
  assert.doesNotMatch(fixture.stdout.value + fixture.stderr.value, /stdin-secret/);
});

test("argument errors are sent to stderr without writing JSON", async () => {
  const fixture = runtimeFixture();

  await assert.rejects(
    runCli(["menu", "MDBD00000302", "brunch"], fixture.runtime),
    /Meal time must be one of/,
  );

  assert.equal(fixture.stdout.value, "");
  assert.match(fixture.stderr.value, /Meal time must be one of/);
});

test("validates exact calendar dates and uses Shanghai local dates", () => {
  assert.equal(parseMenuDate("2026-02-28"), "2026-02-28");
  assert.throws(() => parseMenuDate("2026-02-29"), /valid calendar date/);
  assert.equal(todayInShanghai(new Date("2026-08-03T16:30:00.000Z")), "2026-08-04");
});

test("runs the CLI entrypoint when launched through a package-manager symlink", async () => {
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "bytecanteen-cli-"));
  const linkedCli = path.join(temporaryDirectory, "bytecanteen");
  await symlink(new URL("../src/cli.ts", import.meta.url), linkedCli);

  try {
    const result = spawnSync(process.execPath, [linkedCli, "--help"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Usage:\n  bytecanteen menu/m);
  } finally {
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});
