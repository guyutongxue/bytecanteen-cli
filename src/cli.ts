#!/usr/bin/env node

import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { SmartCanteenClient, hasUsableSmartCanteenSession } from "./client.ts";
import { FileCredentialStore } from "./credentials.ts";
import { imageFormatForPath, renderMenuToFile } from "./render.ts";
import type { Building, CredentialStore, MealTime, MenuData } from "./types.ts";

interface TextWriter {
  write(chunk: string): unknown;
}

interface CanteenQueries {
  getMenu(buildingCode: string, timeCode: MealTime, menuDate: string): Promise<MenuData>;
  login(): Promise<string>;
  searchBuildings(keyword: string, page: number, size: number): Promise<Building[]>;
}

export interface CliRuntime {
  client: CanteenQueries;
  credentials: CredentialStore;
  renderMenu: (menu: MenuData, menuDate: string, outputPath: string) => Promise<void>;
  stderr: TextWriter;
  stdout: TextWriter;
}

export function createCliRuntime(): CliRuntime {
  const credentials = new FileCredentialStore();
  return {
    client: new SmartCanteenClient({ credentials }),
    credentials,
    renderMenu: renderMenuToFile,
    stdout: process.stdout,
    stderr: process.stderr,
  };
}

export async function runCli(
  argumentsList: string[],
  runtime: CliRuntime = createCliRuntime(),
): Promise<void> {
  try {
    await runCommand(argumentsList, runtime);
  } catch (error: unknown) {
    runtime.stderr.write(`${errorMessage(error)}\n`);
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

  if (subcommand === "login") {
    if (remainingArguments.length !== 0) {
      throw new Error("auth login does not accept arguments");
    }
    await runtime.client.login();
    writeJson(runtime.stdout, { larkSessionSaved: true });
    return;
  }

  if (subcommand === "set-lark-session") {
    if (remainingArguments.length !== 1) {
      throw new Error("auth set-lark-session requires <id>");
    }
    const larkSessionId = requireNonEmpty(remainingArguments[0], "Lark session ID");
    const credentials = await runtime.credentials.read();
    await runtime.credentials.write({ ...credentials, larkSessionId });
    writeJson(runtime.stdout, { larkSessionSaved: true });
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
  bytecanteen auth <login|set-lark-session|set-smartcanteen-session|status>`;

const MENU_HELP = "Usage: bytecanteen menu <building-code> <breakfast|lunch|dinner> [--date YYYY-MM-DD] [--output path]";
const BUILDINGS_HELP = "Usage: bytecanteen buildings <keyword> [--page N] [--size N]";
const AUTH_HELP = `Usage:
  bytecanteen auth login
  bytecanteen auth set-lark-session <id>
  bytecanteen auth set-smartcanteen-session <id> [--expires-at ISO-8601]
  bytecanteen auth status`;
const SET_SMARTCANTEEN_SESSION_HELP =
  "Usage: bytecanteen auth set-smartcanteen-session <id> [--expires-at ISO-8601]";

const entrypoint = process.argv[1];
if (
  entrypoint !== undefined &&
  pathToFileURL(path.resolve(entrypoint)).href === import.meta.url
) {
  runCli(process.argv.slice(2)).catch(() => {
    process.exitCode = 1;
  });
}
