#!/usr/bin/env node

import { parseArgs } from "node:util";
import { SmartCanteenClient, hasUsableSmartCanteenSession } from "./client.ts";
import { FileCredentialStore } from "./credentials.ts";
import { imageFormatForPath, renderMenuToFile } from "./render.ts";
import { LarkLoginError, LarkSessionManager, type LoginEvent, type LoginOptions, type LoginResult } from "./lark-session.ts";
import type { Building, CredentialStore, MealTime, MenuData } from "./types.ts";

interface TextWriter {
  write(chunk: string): unknown;
}

interface CanteenQueries {
  getMenu(buildingCode: string, timeCode: MealTime, menuDate: string): Promise<MenuData>;
  searchBuildings(keyword: string, page: number, size: number): Promise<Building[]>;
}

export interface CliRuntime {
  client: CanteenQueries;
  credentials: CredentialStore;
  renderMenu: (menu: MenuData, menuDate: string, outputPath: string) => Promise<void>;
  stderr: TextWriter;
  stdout: TextWriter;
  larkLogin?: (options: LoginOptions) => Promise<LoginResult>;
  readSessionFromStdin?: () => Promise<string>;
}

export function createCliRuntime(): CliRuntime {
  const credentials = new FileCredentialStore();
  return {
    client: new SmartCanteenClient({ credentials }),
    credentials,
    renderMenu: renderMenuToFile,
    stdout: process.stdout,
    stderr: process.stderr,
    larkLogin: (options) => new LarkSessionManager({ credentials }).login(options),
    readSessionFromStdin: async () => {
      if (process.stdin.isTTY) throw new Error("--stdin requires piped input; use auth login for interactive sign-in.");
      let input = "";
      for await (const chunk of process.stdin) {
        input += String(chunk);
        if (input.length > 16_384) throw new Error("Session input is too large");
      }
      return input.trim();
    },
  };
}

export async function runCli(
  argumentsList: string[],
  runtime: CliRuntime = createCliRuntime(),
): Promise<void> {
  try {
    await runCommand(argumentsList, runtime);
  } catch (error: unknown) {
    if (argumentsList[0] === "auth" && ["login", "refresh"].includes(argumentsList[1] ?? "") && argumentsList.includes("--json")) {
      writeJson(runtime.stdout, {
        event: "error",
        code: error instanceof LarkLoginError ? error.code : "LOGIN_FAILED",
        message: errorMessage(error),
      });
    } else {
      runtime.stderr.write(`${errorMessage(error)}\n`);
    }
    throw error;
  }
}

async function runCommand(argumentsList: string[], runtime: CliRuntime): Promise<void> {
  const [command, ...remainingArguments] = argumentsList;
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    runtime.stdout.write(`${HELP}\n`);
    return;
  }

  if (command === "menu") {
    await runMenu(remainingArguments, runtime);
    return;
  }
  if (command === "buildings") {
    await runBuildings(remainingArguments, runtime);
    return;
  }
  if (command === "auth") {
    await runAuth(remainingArguments, runtime);
    return;
  }
  throw new Error(`Unknown command: ${command}. Run bytecanteen --help for usage.`);
}

async function runMenu(argumentsList: string[], runtime: CliRuntime): Promise<void> {
  const parsed = parseArgs({
    args: argumentsList,
    allowPositionals: true,
    options: {
      date: { type: "string" },
      help: { short: "h", type: "boolean" },
      output: { short: "o", type: "string" },
    },
    strict: true,
  });
  if (parsed.values.help === true) {
    runtime.stdout.write(`${MENU_HELP}\n`);
    return;
  }
  if (parsed.positionals.length !== 2) {
    throw new Error("menu requires <building-code> and <breakfast|lunch|dinner>");
  }

  const [buildingCode, meal] = parsed.positionals;
  const validBuildingCode = requireNonEmpty(buildingCode, "Building code");
  const timeCode = parseMealTime(meal);
  const menuDate = parseMenuDate(parsed.values.date) ?? todayInShanghai();
  const outputPath = parsed.values.output;
  if (outputPath !== undefined) {
    imageFormatForPath(outputPath);
  }

  const menu = await runtime.client.getMenu(validBuildingCode, timeCode, menuDate);
  if (outputPath !== undefined) {
    await runtime.renderMenu(menu, menuDate, outputPath);
  }
  writeJson(runtime.stdout, menu);
}

async function runBuildings(argumentsList: string[], runtime: CliRuntime): Promise<void> {
  const parsed = parseArgs({
    args: argumentsList,
    allowPositionals: true,
    options: {
      help: { short: "h", type: "boolean" },
      page: { type: "string" },
      size: { type: "string" },
    },
    strict: true,
  });
  if (parsed.values.help === true) {
    runtime.stdout.write(`${BUILDINGS_HELP}\n`);
    return;
  }
  if (parsed.positionals.length !== 1) {
    throw new Error("buildings requires <keyword>");
  }

  const keyword = requireNonEmpty(parsed.positionals[0], "Keyword");
  const page = parsePositiveInteger(parsed.values.page, "page", 1);
  const size = parsePositiveInteger(parsed.values.size, "size", 10);
  const buildings = await runtime.client.searchBuildings(keyword, page, size);
  writeJson(runtime.stdout, buildings);
}

async function runAuth(argumentsList: string[], runtime: CliRuntime): Promise<void> {
  const [subcommand, ...remainingArguments] = argumentsList;
  if (subcommand === undefined || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    runtime.stdout.write(`${AUTH_HELP}\n`);
    return;
  }

  if (subcommand === "set-lark-session") {
    if (remainingArguments.length !== 1) {
      throw new Error("auth set-lark-session requires <id> or --stdin");
    }
    const value = remainingArguments[0] === "--stdin"
      ? await requireStdinReader(runtime)()
      : remainingArguments[0];
    const larkSessionId = requireNonEmpty(value, "Lark session ID");
    // The next query must authenticate using the explicitly supplied Lark session.
    await runtime.credentials.write({ larkSessionId });
    writeJson(runtime.stdout, { larkSessionSaved: true });
    return;
  }

  if (subcommand === "login" || subcommand === "refresh") {
    await runLarkLogin(remainingArguments, runtime, subcommand === "refresh");
    return;
  }

  if (subcommand === "set-smartcanteen-session") {
    await runSetSmartCanteenSession(remainingArguments, runtime);
    return;
  }

  if (subcommand === "status") {
    if (remainingArguments.length !== 0) {
      throw new Error("auth status does not accept arguments");
    }
    const credentials = await runtime.credentials.read();
    writeJson(runtime.stdout, {
      larkSessionSaved: credentials.larkSessionId !== undefined,
      smartcanteenExpiresAt: credentials.smartcanteenExpiresAt ?? null,
      smartcanteenSessionSaved: credentials.smartcanteenSessionId !== undefined,
      smartcanteenSessionUsable: hasUsableSmartCanteenSession(credentials),
    });
    return;
  }

  throw new Error(`Unknown auth command: ${subcommand}`);
}

function requireStdinReader(runtime: CliRuntime): () => Promise<string> {
  if (!runtime.readSessionFromStdin) throw new Error("Session stdin reader is unavailable");
  return runtime.readSessionFromStdin;
}

async function runLarkLogin(argumentsList: string[], runtime: CliRuntime, force: boolean): Promise<void> {
  const parsed = parseArgs({
    args: argumentsList,
    options: {
      json: { type: "boolean" },
      "timeout-ms": { type: "string" },
      "poll-interval-ms": { type: "string" },
      help: { short: "h", type: "boolean" },
    },
    strict: true,
  });
  if (parsed.values.help) {
    runtime.stdout.write(`${LOGIN_HELP}\n`);
    return;
  }
  const timeoutMs = parsePositiveInteger(parsed.values["timeout-ms"], "timeout-ms", 120_000);
  const pollIntervalMs = parsePositiveInteger(parsed.values["poll-interval-ms"], "poll-interval-ms", 1_500);
  if (timeoutMs > 2_147_483_647 || pollIntervalMs > 2_147_483_647) {
    throw new Error("Login timeouts must not exceed 2147483647 ms");
  }
  if (!runtime.larkLogin) throw new Error("Lark login is unavailable in this runtime");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const json = parsed.values.json === true;
  try {
    const result = await runtime.larkLogin({
      force, timeoutMs, pollIntervalMs, signal: controller.signal,
      onEvent: (event) => {
        if (json) writeJson(runtime.stdout, event);
        else runtime.stderr.write(loginProgress(event));
      },
      ...(!json ? { showTerminalQr: (qr: string) => runtime.stderr.write(`Scan with Feishu and confirm on your phone:\n${qr}\n`) } : {}),
    });
    if (json) writeJson(runtime.stdout, result);
    else runtime.stdout.write(result.reused ? "Reused a valid Lark session.\n" : "Lark session saved. Canteen queries are ready.\n");
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
  }
}

function loginProgress(event: LoginEvent): string {
  switch (event.event) {
    case "qr": return `QR image: ${event.qrImagePath}\nWaiting for Feishu scan; the image is removed when login ends.\n`;
    case "waiting": return "Waiting for Feishu scan...\n";
    case "scanned": return "QR scanned; confirm on your phone...\n";
    case "approved": return "Approved; validating session_list with Mina...\n";
  }
}

async function runSetSmartCanteenSession(
  argumentsList: string[],
  runtime: CliRuntime,
): Promise<void> {
  const parsed = parseArgs({
    args: argumentsList,
    allowPositionals: true,
    options: {
      "expires-at": { type: "string" },
      help: { short: "h", type: "boolean" },
    },
    strict: true,
  });
  if (parsed.values.help === true) {
    runtime.stdout.write(`${SET_SMARTCANTEEN_SESSION_HELP}\n`);
    return;
  }
  if (parsed.positionals.length !== 1) {
    throw new Error("auth set-smartcanteen-session requires <id>");
  }

  const smartcanteenSessionId = requireNonEmpty(
    parsed.positionals[0],
    "SmartCanteen session ID",
  );
  const smartcanteenExpiresAt = parseExpiry(parsed.values["expires-at"]);
  const credentials = await runtime.credentials.read();
  const updatedCredentials = { ...credentials, smartcanteenSessionId };
  if (smartcanteenExpiresAt !== undefined) {
    updatedCredentials.smartcanteenExpiresAt = smartcanteenExpiresAt;
  } else {
    delete updatedCredentials.smartcanteenExpiresAt;
  }
  await runtime.credentials.write(updatedCredentials);
  writeJson(runtime.stdout, {
    smartcanteenExpiresAt: smartcanteenExpiresAt ?? null,
    smartcanteenSessionSaved: true,
  });
}

export function parseMealTime(value: string | undefined): MealTime {
  if (value === "breakfast" || value === "lunch" || value === "dinner") {
    return value;
  }
  throw new Error("Meal time must be one of: breakfast, lunch, dinner");
}

export function parseMenuDate(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error("Date must use YYYY-MM-DD");
  }
  const parsedDate = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== value) {
    throw new Error("Date must be a valid calendar date");
  }
  return value;
}

export function todayInShanghai(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const year = partValue(parts, "year");
  const month = partValue(parts, "month");
  const day = partValue(parts, "day");
  return `${year}-${month}-${day}`;
}

function partValue(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): string {
  const part = parts.find((candidate) => candidate.type === type);
  if (part === undefined) {
    throw new Error(`Date formatter did not return ${type}`);
  }
  return part.value;
}

function parsePositiveInteger(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (!/^\d+$/.test(value)) {
    throw new Error(`${name} must be a positive integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function parseExpiry(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isFinite(Date.parse(value))) {
    throw new Error("--expires-at must be an ISO-8601 date-time");
  }
  return new Date(value).toISOString();
}

function requireNonEmpty(value: string | undefined, label: string): string {
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  return value;
}

function writeJson(output: TextWriter, value: unknown): void {
  output.write(`${JSON.stringify(value)}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const HELP = `Usage:
  bytecanteen menu <building-code> <breakfast|lunch|dinner> [--date YYYY-MM-DD] [--output path]
  bytecanteen buildings <keyword> [--page N] [--size N]
  bytecanteen auth <login|refresh|set-lark-session|set-smartcanteen-session|status>`;

const MENU_HELP = "Usage: bytecanteen menu <building-code> <breakfast|lunch|dinner> [--date YYYY-MM-DD] [--output path]";
const BUILDINGS_HELP = "Usage: bytecanteen buildings <keyword> [--page N] [--size N]";
const AUTH_HELP = `Usage:
  bytecanteen auth login [--json] [--timeout-ms 120000] [--poll-interval-ms 1500]
  bytecanteen auth refresh [--json] [--timeout-ms 120000] [--poll-interval-ms 1500]
  bytecanteen auth set-lark-session <id> | --stdin
  bytecanteen auth set-smartcanteen-session <id> [--expires-at ISO-8601]
  bytecanteen auth status

Login reuses a Mina-validated session or asks you to scan a Feishu QR code.
Refresh always starts a new QR login. Both validate and save the full session_list cookie value.
Use --json for newline-delimited events (qr, waiting, scanned, approved, complete, error).
Status inspects local state only; it does not validate a session remotely.
Missing, expired, or rejected SmartCanteen sessions are refreshed automatically
using the saved Lark session.
Replacing a Lark session clears the cached SmartCanteen session.
Credentials are private files in $XDG_STATE_HOME/bytecanteen-bot or ~/.local/state/bytecanteen-bot.`;
const LOGIN_HELP = `Usage: bytecanteen auth <login|refresh> [--json] [--timeout-ms 120000] [--poll-interval-ms 1500]

login validates and reuses saved sessions; refresh always requests a new scan.
--json streams one JSON event per line to stdout without terminal QR art.
The qr event includes qrImagePath and expiresAt (local deadline). Display the PNG
while keeping this process alive; scan and approve in Feishu. complete means the
session_list cookie value was accepted by Mina and saved. Errors exit nonzero.
The QR image is deleted on success, failure, timeout, or cancellation.`;
const SET_SMARTCANTEEN_SESSION_HELP =
  "Usage: bytecanteen auth set-smartcanteen-session <id> [--expires-at ISO-8601]";

if (import.meta.main) {
  runCli(process.argv.slice(2)).catch(() => {
    process.exitCode = 1;
  });
}
