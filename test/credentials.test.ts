import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CookieJar } from "tough-cookie";
import {
  FileCredentialStore,
  getCredentialFilePath,
  getStateDirectory,
  sanitizeCredentials,
} from "../src/credentials.ts";

test("uses XDG_STATE_HOME for persistent credential paths", () => {
  const environment = { XDG_STATE_HOME: "/tmp/state-home" } as NodeJS.ProcessEnv;
  assert.equal(getStateDirectory(environment, "/unused"), "/tmp/state-home/bytecanteen-bot");
  assert.equal(
    getCredentialFilePath(environment, "/unused"),
    "/tmp/state-home/bytecanteen-bot/credentials.json",
  );
});

test("sanitizes unknown credential file fields", () => {
  assert.deepEqual(
    sanitizeCredentials({
      larkSessionId: "lark",
      smartcanteenExpiresAt: "not-a-date",
      smartcanteenSessionId: "smart",
      unexpected: "ignored",
    }),
    { larkSessionId: "lark", smartcanteenSessionId: "smart" },
  );
});

test("writes and reads credentials with owner-only file permissions", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bytecanteen-credentials-"));
  const filePath = path.join(directory, "nested", "credentials.json");
  const store = new FileCredentialStore(filePath);

  await store.write({
    larkSessionId: "lark-session",
    smartcanteenExpiresAt: "2030-01-01T00:00:00.000Z",
    smartcanteenSessionId: "smart-token",
  });

  assert.deepEqual(await store.read(), {
    larkSessionId: "lark-session",
    smartcanteenExpiresAt: "2030-01-01T00:00:00.000Z",
    smartcanteenSessionId: "smart-token",
  });
  const fileStats = await stat(filePath);
  assert.equal(fileStats.mode & 0o777, 0o600);
});

test("persists a reusable cookie jar and removes it when manually replacing a session", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bytecanteen-cookies-"));
  const store = new FileCredentialStore(path.join(directory, "credentials.json"));
  const jar = new CookieJar();
  const session = "XN0YXJ0-123e4567-e89b-42d3-a456-426614174000-WVuZA";
  jar.setCookieSync(`session_list=${session}; Domain=.feishu.cn; Path=/; Secure`, "https://accounts.feishu.cn/");
  await store.write({ larkSessionId: session, larkCookies: jar.serializeSync()!.cookies });
  const saved = await store.read();
  assert.equal(saved.larkSessionId, session);
  assert.equal(saved.larkCookies?.[0]?.key, "session_list");
  assert.equal(saved.larkCookies?.[0]?.value, session);
  assert.equal(saved.larkCookies?.[0]?.domain, "feishu.cn");
  assert.equal(saved.larkCookies?.[0]?.hostOnly, false);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  await store.write({ larkSessionId: "replacement" });
  assert.deepEqual(await store.read(), { larkSessionId: "replacement" });
});
