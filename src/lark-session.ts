import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import QRCode from "qrcode";
import type { CookieJar } from "tough-cookie";
import { SmartCanteenClient } from "./client.ts";
import { createLarkCookieJar, sanitizeLarkCookies } from "./lark-cookies.ts";
import type { CredentialStore, Credentials } from "./types.ts";

const ACCOUNTS = "https://accounts.feishu.cn";
const RETURN_URL = "https://ask.feishu.cn/";
const COMMON_HEADERS = {
  "x-api-version": "1.0.28",
  "x-device-info": "device_id=0;device_name=Chrome;device_os=Mac;device_model=Chrome;lark_version=;channel=Release;package_name=feishu;tt_app_id=1658;is_dpop_support=true;is_iframe=false",
  "x-locale": "zh-CN",
  "x-terminal-type": "2",
  "x-app-id": "12",
};

export class LarkLoginError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "LarkLoginError";
    this.code = code;
  }
}

export type LoginEvent =
  | { event: "qr"; qrImagePath: string; expiresAt: string }
  | { event: "waiting" | "scanned" | "approved" };

export interface LoginOptions {
  force: boolean;
  timeoutMs: number;
  pollIntervalMs: number;
  signal?: AbortSignal;
  onEvent: (event: LoginEvent) => void;
  showTerminalQr?: (qr: string) => void;
}

export interface LoginResult {
  event: "complete";
  larkSessionSaved: true;
  reused: boolean;
}

interface SessionOptions {
  credentials: CredentialStore;
  fetchImplementation?: typeof fetch;
  validateSession?: (session: string, signal?: AbortSignal) => Promise<boolean>;
}

export class LarkSessionManager {
  private readonly credentials: CredentialStore;
  private readonly fetchImplementation: typeof fetch;
  private readonly validateSession: (session: string, signal?: AbortSignal) => Promise<boolean>;

  constructor(options: SessionOptions) {
    this.credentials = options.credentials;
    this.fetchImplementation = options.fetchImplementation ?? fetch;
    const client = new SmartCanteenClient({ fetchImplementation: this.fetchImplementation });
    this.validateSession = options.validateSession ?? ((session, signal) => client.validateLarkSession(session, signal));
  }

  async login(options: LoginOptions): Promise<LoginResult> {
    const saved = await this.credentials.read();
    const expiresAt = new Date(Date.now() + options.timeoutMs).toISOString();
    const jar = createLarkCookieJar(options.force ? [] : saved.larkCookies);
    const signal = AbortSignal.any([
      AbortSignal.timeout(options.timeoutMs),
      ...(options.signal ? [options.signal] : []),
    ]);
    let qrDirectory: string | undefined;
    try {
      signal.throwIfAborted();
      if (!options.force) {
        // Validate with Mina, even when a cached canteen token still works.
        if (saved.larkSessionId && await this.validateSession(saved.larkSessionId, signal)) {
          signal.throwIfAborted();
          return { event: "complete", larkSessionSaved: true, reused: true };
        }
        if (saved.larkCookies?.length) {
          await this.followRedirects(jar, RETURN_URL, signal, true);
          const session = await this.findSession(jar, signal);
          if (session) {
            signal.throwIfAborted();
            await this.save(jar, session);
            return { event: "complete", larkSessionSaved: true, reused: true };
          }
        }
      }

      const init = await this.request(jar, `${ACCOUNTS}/accounts/qrlogin/init`, signal, {
        method: "POST",
        headers: COMMON_HEADERS,
        body: JSON.stringify({ biz_type: null, redirect_uri: RETURN_URL }),
      });
      const envelope = await readEnvelope(init);
      const flowKey = init.headers.get("x-flow-key");
      const token = record(record(envelope.data).step_info).token;
      if (!flowKey || typeof token !== "string" || !token) {
        throw new LarkLoginError("INVALID_RESPONSE", "Feishu QR initialization did not return a flow key and token.");
      }
      const payload = JSON.stringify({ qrlogin: { token } });
      qrDirectory = await mkdtemp(path.join(os.tmpdir(), "bytecanteen-login-"));
      const qrImagePath = path.join(qrDirectory, "qr.png");
      await writeFile(qrImagePath, await QRCode.toBuffer(payload, { width: 420, margin: 2 }), { mode: 0o600, flag: "wx" });
      if (options.showTerminalQr) {
        options.showTerminalQr(await QRCode.toString(payload, { type: "terminal", small: true }));
      }
      options.onEvent({ event: "qr", qrImagePath, expiresAt });
      let previousStatus: unknown;
      while (true) {
        signal.throwIfAborted();
        const response = await this.request(jar, `${ACCOUNTS}/accounts/qrlogin/polling`, signal, {
          method: "POST",
          headers: { ...COMMON_HEADERS, "x-flow-key": flowKey },
          body: JSON.stringify({ biz_type: null }),
        });
        const data = record((await readEnvelope(response)).data);
        const step = record(data.step_info);
        if (data.next_step === "enter_app") {
          options.onEvent({ event: "approved" });
          if (typeof step.cross_login_uri === "string" && step.cross_login_uri) {
            await this.followRedirects(jar, step.cross_login_uri, signal);
          }
          await this.followRedirects(jar, RETURN_URL, signal);
          const session = await this.findSession(jar, signal);
          if (!session) {
            throw new LarkLoginError("NO_USABLE_SESSION", "Login approved, but the session_list cookie was missing or rejected by Mina. Run bytecanteen auth refresh to try again.");
          }
          signal.throwIfAborted();
          await this.save(jar, session);
          return { event: "complete", larkSessionSaved: true, reused: false };
        }
        if (step.status === 5) {
          throw new LarkLoginError("QR_EXPIRED", "Feishu QR code expired. Run bytecanteen auth login again.");
        }
        if (step.status !== previousStatus || previousStatus === undefined) {
          options.onEvent({ event: step.status === 2 ? "scanned" : "waiting" });
          previousStatus = step.status;
        }
        await delay(options.pollIntervalMs, undefined, { signal });
      }
    } catch (error: unknown) {
      if (options.signal?.aborted) {
        throw new LarkLoginError("CANCELLED", "Lark login cancelled.");
      }
      if (signal.aborted) {
        throw new LarkLoginError("TIMEOUT", "Timed out waiting for Lark login. Run bytecanteen auth login again.");
      }
      throw error;
    } finally {
      if (qrDirectory) await rm(qrDirectory, { recursive: true, force: true });
    }
  }

  private async findSession(jar: CookieJar, signal: AbortSignal): Promise<string | undefined> {
    const cookies = sanitizeLarkCookies(jar.serializeSync()?.cookies);
    for (const cookie of cookies) {
      if (cookie.key !== "session_list" || !cookie.value) continue;
      // Despite its name, session_list is one opaque token, e.g. XN0YXJ0-<uuid>-WVuZA.
      // Pass the entire cookie value to Mina without parsing, decoding, or splitting it.
      signal.throwIfAborted();
      if (await this.validateSession(cookie.value, signal)) return cookie.value;
    }
    return undefined;
  }

  private async save(jar: CookieJar, larkSessionId: string): Promise<void> {
    const credentials: Credentials = {
      larkSessionId,
      larkCookies: sanitizeLarkCookies(jar.serializeSync()?.cookies),
    };
    // Clear canteen credentials, which may belong to a different account.
    await this.credentials.write(credentials);
  }

  private async request(jar: CookieJar, url: string, signal: AbortSignal, init: RequestInit = {}): Promise<Response> {
    assertTrustedUrl(url);
    const headers = new Headers(init.headers);
    headers.set("user-agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36");
    if (init.body) headers.set("content-type", "application/json");
    const cookie = await jar.getCookieString(url);
    if (cookie) headers.set("cookie", cookie);
    let response: Response;
    try {
      response = await this.fetchImplementation(url, {
        ...init, headers, redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
    } catch {
      throw new LarkLoginError("NETWORK_ERROR", "Feishu login request failed; check connectivity and retry.");
    }
    for (const value of response.headers.getSetCookie()) {
      await jar.setCookie(value, url, { ignoreError: true });
    }
    return response;
  }

  private async followRedirects(jar: CookieJar, initialUrl: string, signal: AbortSignal, allowUnauthorized = false): Promise<void> {
    let url = initialUrl;
    let referer: string | undefined;
    for (let hop = 0; hop < 10; hop += 1) {
      const response = await this.request(jar, url, signal, {
        headers: { accept: "text/html,application/xhtml+xml", ...(referer ? { referer } : {}) },
      });
      await response.body?.cancel();
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) throw new LarkLoginError("INVALID_REDIRECT", "Feishu redirect did not contain a Location header.");
        referer = url;
        try { url = new URL(location, url).toString(); } catch {
          throw new LarkLoginError("INVALID_REDIRECT", "Feishu returned an invalid redirect URL.");
        }
        continue;
      }
      if (allowUnauthorized && (response.status === 401 || response.status === 403)) return;
      if (!response.ok) throw new LarkLoginError("HTTP_ERROR", `Feishu login navigation failed (HTTP ${response.status}).`);
      return;
    }
    throw new LarkLoginError("REDIRECT_LIMIT", "Too many redirects while completing Feishu login.");
  }
}

export function assertTrustedUrl(value: string): void {
  let url: URL;
  try { url = new URL(value); } catch {
    throw new LarkLoginError("UNTRUSTED_REDIRECT", "Feishu returned an invalid redirect URL.");
  }
  const allowed = [ACCOUNTS, "https://login.feishu.cn", "https://open.feishu.cn", "https://ask.feishu.cn"].includes(url.origin) ||
    (["https://open.larkoffice.com", "https://accounts.larkoffice.com"].includes(url.origin) && url.pathname === "/open-apis/authen/v1/authorize") ||
    (url.origin === "https://passport.feishu.cn" && url.pathname === "/accounts/page/login");
  if (!allowed || url.username || url.password) {
    throw new LarkLoginError("UNTRUSTED_REDIRECT", "Refusing an untrusted Feishu redirect.");
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function readEnvelope(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok) throw new LarkLoginError("HTTP_ERROR", `Feishu QR request failed (HTTP ${response.status}).`);
  let value: unknown;
  try { value = await response.json(); } catch {
    throw new LarkLoginError("INVALID_RESPONSE", "Feishu returned a non-JSON response.");
  }
  const envelope = record(value);
  if (envelope.code !== 0) {
    // Server messages may echo cookies or flow keys; expose only our own text.
    throw new LarkLoginError("QR_REJECTED", "Feishu rejected the QR login request. Run bytecanteen auth login again.");
  }
  return envelope;
}
