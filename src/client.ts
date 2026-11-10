import { FileCredentialStore } from "./credentials.ts";
import type {
  Building,
  CredentialStore,
  Credentials,
  MealTime,
  MenuData,
  MenuItem,
  MenuSite,
} from "./types.ts";

const MINA_LOGIN_URL = "https://open.feishu.cn/open-apis/mina/v2/login";
const SMARTCANTEEN_BASE_URL = "https://aplus.bytedance.com/smartcanteen/app/mini-program";
const SMARTCANTEEN_LOGIN_URL = `${SMARTCANTEEN_BASE_URL}/login/v3`;
const MENU_URL = `${SMARTCANTEEN_BASE_URL}/menu/detail/v3`;
const BUILDING_SEARCH_URL = `${SMARTCANTEEN_BASE_URL}/building/search`;
const TOKEN_EXPIRY_SKEW_MS = 30_000;

type FetchImplementation = typeof fetch;

interface ApiReply {
  body: unknown;
  status: number;
}

interface ClientOptions {
  credentials?: CredentialStore;
  fetchImplementation?: FetchImplementation;
  now?: () => number;
}

export class RemoteRequestError extends Error {
  readonly body: unknown;
  readonly status: number;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = "RemoteRequestError";
    this.status = status;
    this.body = body;
  }
}

export class SmartCanteenClient {
  private readonly credentials: CredentialStore;
  private readonly fetchImplementation: FetchImplementation;
  private readonly now: () => number;

  constructor(options: ClientOptions = {}) {
    this.credentials = options.credentials ?? new FileCredentialStore();
    this.fetchImplementation = options.fetchImplementation ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async validateLarkSession(larkSessionId: string, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.requestMinaCode(larkSessionId, signal);
      return true;
    } catch (error: unknown) {
      if (!(error instanceof RemoteRequestError && error.status >= 500) && isAuthenticationError(error)) return false;
      // Do not expose response bodies, which can contain session identifiers.
      throw new Error("Could not validate Lark session with Mina; check connectivity and retry.");
    }
  }

  async getMenu(
    buildingCode: string,
    timeCode: MealTime,
    menuDate: string,
  ): Promise<MenuData> {
    const reply = await this.requestWithAuthentication((smartcanteenSessionId) =>
      this.fetchImplementation(MENU_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "lark-miniapp-token": smartcanteenSessionId,
        },
        body: JSON.stringify({ buildingCode, timeCode, menuDate }),
      }),
    );

    return parseMenuResponse(reply);
  }

  async searchBuildings(
    keyword: string,
    page: number,
    size: number,
  ): Promise<Building[]> {
    const url = new URL(BUILDING_SEARCH_URL);
    url.searchParams.set("keyword", keyword);
    url.searchParams.set("page", String(page));
    url.searchParams.set("size", String(size));

    const reply = await this.requestWithAuthentication((smartcanteenSessionId) =>
      this.fetchImplementation(url, {
        method: "GET",
        headers: {
          "lark-miniapp-token": smartcanteenSessionId,
        },
      }),
    );
    return parseBuildingsResponse(reply);
  }

  private async requestWithAuthentication(
    request: (smartcanteenSessionId: string) => Promise<Response>,
  ): Promise<ApiReply> {
    let smartcanteenSessionId = await this.getSmartCanteenSessionId(false);
    let reply = await this.authenticatedRequest(request, smartcanteenSessionId);

    if (!isAuthenticationFailure(reply)) {
      return reply;
    }

    smartcanteenSessionId = await this.getSmartCanteenSessionId(true);
    reply = await this.authenticatedRequest(request, smartcanteenSessionId);
    return reply;
  }

  private async authenticatedRequest(
    request: (smartcanteenSessionId: string) => Promise<Response>,
    smartcanteenSessionId: string,
  ): Promise<ApiReply> {
    const response = await request(smartcanteenSessionId);
    return readApiReply(response);
  }

  private async getSmartCanteenSessionId(forceRefresh: boolean): Promise<string> {
    const credentials = await this.credentials.read();
    if (!forceRefresh && hasUsableSmartCanteenSession(credentials, this.now())) {
      return credentials.smartcanteenSessionId;
    }

    const larkSessionId = credentials.larkSessionId;
    if (larkSessionId === undefined || larkSessionId.trim().length === 0) {
      throw new Error(
        "Lark session is required. Run bytecanteen auth login, or bytecanteen auth set-lark-session <id>",
      );
    }

    let login: { expiresIn: unknown; token: string };
    try {
      const minaCode = await this.requestMinaCode(larkSessionId);
      login = await this.exchangeMinaCode(minaCode);
    } catch (error: unknown) {
      if (!isAuthenticationError(error)) {
        throw error;
      }
      throw new Error(
        "Authentication failed using the configured Lark session. Run bytecanteen auth refresh, or bytecanteen auth set-lark-session <id>",
        { cause: error },
      );
    }
    const smartcanteenExpiresAt = expiryFromServer(login.expiresIn, this.now());
    const latestCredentials = await this.credentials.read();
    const freshCredentials: Credentials = {
      ...latestCredentials,
      smartcanteenSessionId: login.token,
    };
    if (smartcanteenExpiresAt !== undefined) {
      freshCredentials.smartcanteenExpiresAt = smartcanteenExpiresAt;
    } else {
      delete freshCredentials.smartcanteenExpiresAt;
    }
    await this.credentials.write(freshCredentials);
    return login.token;
  }

  private async requestMinaCode(larkSessionId: string, signal?: AbortSignal): Promise<string> {
    const reply = await readApiReply(
      await this.fetchImplementation(MINA_LOGIN_URL, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessionid: larkSessionId,
          appid: "cli_9f847db13cead00d",
        }),
      }),
    );
    return parseMinaLoginResponse(reply);
  }

  private async exchangeMinaCode(
    minaCode: string,
  ): Promise<{ expiresIn: unknown; token: string }> {
    const loginReply = await readApiReply(
      await this.fetchImplementation(
        new URL(`${SMARTCANTEEN_LOGIN_URL}?code=${encodeURIComponent(minaCode)}`),
        { method: "GET" },
      ),
    );
    return parseSmartCanteenLoginResponse(loginReply);
  }
}

export function hasUsableSmartCanteenSession(
  credentials: Credentials,
  now = Date.now(),
): credentials is Credentials & { smartcanteenSessionId: string } {
  if (credentials.smartcanteenSessionId === undefined) {
    return false;
  }
  if (credentials.smartcanteenExpiresAt === undefined) {
    return true;
  }
  return Date.parse(credentials.smartcanteenExpiresAt) > now + TOKEN_EXPIRY_SKEW_MS;
}

export function expiryFromServer(expiresIn: unknown, now = Date.now()): string | undefined {
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    return undefined;
  }

  const candidate = expiresIn * 1000;
  const expiry = candidate > now - TOKEN_EXPIRY_SKEW_MS ? candidate : now + candidate;
  return new Date(expiry).toISOString();
}

async function readApiReply(response: Response): Promise<ApiReply> {
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    throw new RemoteRequestError(
      `Expected a JSON response but received HTTP ${response.status}`,
      response.status,
      text,
    );
  }
  return { status: response.status, body };
}

function parseMinaLoginResponse(reply: ApiReply): string {
  const record = requireRecord(reply.body, "Invalid response from Lark Mina login", reply);
  if (record.code !== undefined && record.code !== 0) {
    throw remoteError("Lark Mina login failed", reply);
  }
  const data = requireRecord(record.data, "Lark Mina login did not return data", reply);
  const code = requireString(data.code, "Lark Mina login did not return a code", reply);
  if (code.length === 0) throw remoteError("Lark Mina login returned an empty code", reply);
  if (!isSuccessStatus(reply.status)) {
    throw remoteError("Lark Mina login failed", reply);
  }
  return code;
}

function parseSmartCanteenLoginResponse(reply: ApiReply): {
  expiresIn: unknown;
  token: string;
} {
  const record = requireRecord(reply.body, "Invalid response from SmartCanteen login", reply);
  const data = requireRecord(record.data, "SmartCanteen login did not return data", reply);
  const token = requireString(data.token, "SmartCanteen login did not return a token", reply);
  if (!isSuccessStatus(reply.status)) {
    throw remoteError("SmartCanteen login failed", reply);
  }
  return { token, expiresIn: data.expiresIn };
}

function parseMenuResponse(reply: ApiReply): MenuData {
  const record = requireRecord(reply.body, "Invalid menu response", reply);
  requireSuccessCode(record, reply, "Menu request failed");
  const data = requireRecord(record.data, "Menu response did not return data", reply);
  return parseMenuData(data, reply);
}

function parseBuildingsResponse(reply: ApiReply): Building[] {
  const record = requireRecord(reply.body, "Invalid building search response", reply);
  requireSuccessCode(record, reply, "Building search failed");
  if (!Array.isArray(record.data)) {
    throw remoteError("Building search did not return a list", reply);
  }
  return record.data.map((building) => parseBuilding(building, reply));
}

function parseMenuData(value: Record<string, unknown>, reply: ApiReply): MenuData {
  const menuSites = value.menuSites;
  if (menuSites !== null && !Array.isArray(menuSites)) {
    throw remoteError("Menu response has an invalid menuSites field", reply);
  }
  if (Array.isArray(menuSites)) {
    menuSites.forEach((site) => parseMenuSite(site, reply));
  }

  requireString(value.buildingCode, "Menu response has no buildingCode", reply);
  requireNullableString(value.buildingName, "Menu response has an invalid buildingName", reply);
  requireString(value.cityCode, "Menu response has no cityCode", reply);
  requireString(value.cityName, "Menu response has no cityName", reply);
  requireNullableString(value.hidingReason, "Menu response has an invalid hidingReason", reply);
  requireBoolean(value.isShowTimeLabel, "Menu response has an invalid isShowTimeLabel", reply);
  requireString(value.mealTimeCode, "Menu response has no mealTimeCode", reply);
  requireString(value.mealTimeName, "Menu response has no mealTimeName", reply);
  requireString(value.menuEndTime, "Menu response has no menuEndTime", reply);
  requireString(value.menuStartTime, "Menu response has no menuStartTime", reply);
  return value as MenuData;
}

function parseMenuSite(value: unknown, reply: ApiReply): MenuSite {
  const site = requireRecord(value, "Menu response has an invalid site", reply);
  requireNumber(site.siteId, "Menu site has an invalid siteId", reply);
  requireString(site.siteLabel, "Menu site has an invalid siteLabel", reply);
  if (!Array.isArray(site.boxMealItems) || !Array.isArray(site.selfServiceItems)) {
    throw remoteError("Menu site has invalid item lists", reply);
  }
  site.boxMealItems.forEach((item) => parseMenuItem(item, reply));
  site.selfServiceItems.forEach((item) => parseMenuItem(item, reply));
  return site as unknown as MenuSite;
}

function parseMenuItem(value: unknown, reply: ApiReply): MenuItem {
  const item = requireRecord(value, "Menu response has an invalid menu item", reply);
  requireNullableString(item.description, "Menu item has an invalid description", reply);
  requireString(item.foodName, "Menu item has no foodName", reply);
  requireString(item.kindCode, "Menu item has no kindCode", reply);
  requireString(item.kindName, "Menu item has no kindName", reply);
  requireString(item.typeName, "Menu item has no typeName", reply);
  return item as unknown as MenuItem;
}

function parseBuilding(value: unknown, reply: ApiReply): Building {
  const building = requireRecord(value, "Building search returned an invalid item", reply);
  requireString(building.address, "Building has no address", reply);
  requireString(building.cityName, "Building has no cityName", reply);
  requireString(building.mdmCode, "Building has no mdmCode", reply);
  requireString(building.regionName, "Building has no regionName", reply);
  return building as Building;
}

function requireSuccessCode(
  response: Record<string, unknown>,
  reply: ApiReply,
  message: string,
): void {
  if (!isSuccessStatus(reply.status) || response.code !== 200) {
    throw remoteError(message, reply);
  }
}

function requireRecord(
  value: unknown,
  message: string,
  reply: ApiReply,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw remoteError(message, reply);
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, message: string, reply: ApiReply): string {
  if (typeof value !== "string") {
    throw remoteError(message, reply);
  }
  return value;
}

function requireNullableString(
  value: unknown,
  message: string,
  reply: ApiReply,
): string | null {
  if (value !== null && typeof value !== "string") {
    throw remoteError(message, reply);
  }
  return value;
}

function requireNumber(value: unknown, message: string, reply: ApiReply): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw remoteError(message, reply);
  }
  return value;
}

function requireBoolean(value: unknown, message: string, reply: ApiReply): boolean {
  if (typeof value !== "boolean") {
    throw remoteError(message, reply);
  }
  return value;
}

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

function remoteError(prefix: string, reply: ApiReply): RemoteRequestError {
  const message = messageFromResponse(reply.body);
  return new RemoteRequestError(
    message === undefined ? prefix : `${prefix}: ${message}`,
    reply.status,
    reply.body,
  );
}

function messageFromResponse(body: unknown): string | undefined {
  if (!isRecord(body)) {
    return undefined;
  }
  const message = body.message;
  return typeof message === "string" && message.length > 0 ? message : undefined;
}

function isAuthenticationFailure(reply: ApiReply): boolean {
  return reply.status === 401 || reply.status === 403 || hasAuthenticationMessage(reply.body);
}

function isAuthenticationError(error: unknown): boolean {
  return error instanceof RemoteRequestError &&
    (error.status === 401 || error.status === 403 || hasAuthenticationMessage(error.body));
}

function hasAuthenticationMessage(body: unknown): boolean {
  if (!isRecord(body)) {
    return false;
  }
  const code = body.code;
  if (code === 401 || code === 403) {
    return true;
  }
  const message = messageFromResponse(body);
  return message !== undefined && /session|token|login|auth|登录|认证|会话/i.test(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
