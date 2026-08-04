import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
