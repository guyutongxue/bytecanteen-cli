import { Cookie, CookieJar, type SerializedCookie } from "tough-cookie";

// Persist only Feishu cookies; the two larkoffice authorization hops are transient.
export function sanitizeLarkCookies(value: unknown): SerializedCookie[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    const cookie = Cookie.fromJSON(item);
    const domain = cookie?.domain;
    if (!cookie || typeof domain !== "string" || !cookie.key || !cookie.value ||
        !(domain === "feishu.cn" || domain.endsWith(".feishu.cn")) ||
        (cookie.expiryTime() ?? 0) <= Date.now()) return [];
    return [cookie.toJSON()];
  });
}

export function createLarkCookieJar(cookies: unknown): CookieJar {
  const jar = new CookieJar();
  const serialized = jar.serializeSync()!;
  serialized.cookies = sanitizeLarkCookies(cookies);
  return CookieJar.fromJSON(serialized);
}
