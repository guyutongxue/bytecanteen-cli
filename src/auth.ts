import puppeteer from "puppeteer";
import { getBrowserDataDirectory } from "./credentials.ts";
import type { LarkSessionAcquirer } from "./types.ts";

export const LARK_URL = "https://bytedance.larkoffice.com/";
const SESSION_COOKIE_NAME = "session";
const POLL_INTERVAL_MS = 500;

export class PuppeteerLarkSessionAcquirer implements LarkSessionAcquirer {
  private readonly browserDataDirectory: string;

  constructor(browserDataDirectory = getBrowserDataDirectory()) {
    this.browserDataDirectory = browserDataDirectory;
  }

  async acquire(): Promise<string> {
    const browser = await puppeteer.launch({
      headless: false,
      userDataDir: this.browserDataDirectory,
      args: ["--window-size=600,800"],
    });

    try {
      const page = (await browser.pages())[0] ?? (await browser.newPage());
      await page.goto(LARK_URL, { waitUntil: "domcontentloaded" });

      while (true) {
        const sessionCookie = (await page.cookies(LARK_URL)).find(
          (cookie) => cookie.name === SESSION_COOKIE_NAME,
        );
        const isPageEnvironmentReady = await page.evaluate(() =>
          Boolean(Reflect.get(globalThis, "_env")),
        );
        if (sessionCookie?.value && isPageEnvironmentReady) {
          return sessionCookie.value;
        }
        await sleep(POLL_INTERVAL_MS);
      }
    } finally {
      await browser.close();
    }
  }
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}
