import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { CredentialStore, Credentials } from "./types.ts";
import { sanitizeLarkCookies } from "./lark-cookies.ts";

const STATE_DIRECTORY_NAME = "bytecanteen-bot";
const CREDENTIAL_FILE_NAME = "credentials.json";

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getStateDirectory(
  environment: NodeJS.ProcessEnv = process.env,
  homeDirectory = os.homedir(),
): string {
  const stateHome = environment.XDG_STATE_HOME;
  const baseDirectory =
    typeof stateHome === "string" && stateHome.length > 0
      ? stateHome
      : path.join(homeDirectory, ".local", "state");
  return path.join(baseDirectory, STATE_DIRECTORY_NAME);
}

export function getCredentialFilePath(
  environment: NodeJS.ProcessEnv = process.env,
  homeDirectory = os.homedir(),
): string {
  return path.join(getStateDirectory(environment, homeDirectory), CREDENTIAL_FILE_NAME);
}

export function sanitizeCredentials(value: unknown): Credentials {
  if (!isRecord(value)) {
    return {};
  }

  const larkSessionId = asString(value.larkSessionId);
  const smartcanteenSessionId = asString(value.smartcanteenSessionId);
  const possibleExpiry = asString(value.smartcanteenExpiresAt);
  const smartcanteenExpiresAt =
    possibleExpiry !== undefined && Number.isFinite(Date.parse(possibleExpiry))
      ? possibleExpiry
      : undefined;

  const credentials: Credentials = {};
  if (larkSessionId !== undefined) {
    credentials.larkSessionId = larkSessionId;
  }
  const larkCookies = sanitizeLarkCookies(value.larkCookies);
  if (larkCookies.length > 0) credentials.larkCookies = larkCookies;
  if (smartcanteenSessionId !== undefined) {
    credentials.smartcanteenSessionId = smartcanteenSessionId;
  }
  if (smartcanteenExpiresAt !== undefined) {
    credentials.smartcanteenExpiresAt = smartcanteenExpiresAt;
  }
  return credentials;
}

export class FileCredentialStore implements CredentialStore {
  private readonly filePath: string;

  constructor(filePath = getCredentialFilePath()) {
    this.filePath = filePath;
  }

  async read(): Promise<Credentials> {
    try {
      const contents = await readFile(this.filePath, "utf8");
      return sanitizeCredentials(JSON.parse(contents) as unknown);
    } catch (error: unknown) {
      if (isMissingFileError(error)) {
        return {};
      }
      if (error instanceof SyntaxError) {
        throw new Error(`Credentials file is not valid JSON: ${this.filePath}`);
      }
      throw error;
    }
  }

  async write(credentials: Credentials): Promise<void> {
    const directory = path.dirname(this.filePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);

    const temporaryFile = `${this.filePath}.${randomUUID()}.tmp`;
    const body = `${JSON.stringify(sanitizeCredentials(credentials), null, 2)}\n`;
    try {
      await writeFile(temporaryFile, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await rename(temporaryFile, this.filePath);
    } finally {
      await rm(temporaryFile, { force: true });
    }
  }
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}
