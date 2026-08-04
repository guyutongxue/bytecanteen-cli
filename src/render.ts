import path from "node:path";
import { mkdir } from "node:fs/promises";
import puppeteer from "puppeteer";
import type { MenuData, MenuItem, MenuSite } from "./types.ts";

type ImageFormat = "jpeg" | "png" | "webp";
type SiteKind =
  | "other"
  | "self-service"
  | "self-service-muslim"
  | "set-meal"
  | "set-meal-muslim"
  | "flavor-stall"
  | "flavor-stall-muslim"
  | "lowcal-meal";

interface DisplaySite {
  items: MenuItem[];
  kind: SiteKind;
  name: string;
  note: string | null;
}

const MUSLIM_SITE_NAMES = new Set([
  "亚克西烤肉",
  "新疆拌面",
  "禧好牛肉面",
  "九碗三行子",
  "九碗十三花",
]);

const CATEGORY_DETAILS: Record<SiteKind, { color: string; title: string }> = {
  "set-meal": { title: "套餐", color: "#3c8cff" },
  "set-meal-muslim": { title: "清真套餐", color: "#1e9a63" },
  "self-service": { title: "自助", color: "#df503d" },
  "self-service-muslim": { title: "清真自助", color: "#6b62c9" },
  "flavor-stall": { title: "风味档口", color: "#f59e0b" },
  "flavor-stall-muslim": { title: "清真风味档口", color: "#6ca40b" },
  "lowcal-meal": { title: "轻食", color: "#fdb2e3" },
  other: { title: "其他", color: "#6b7280" },
};

const CATEGORY_ORDER: SiteKind[] = [
  "set-meal",
  "set-meal-muslim",
  "flavor-stall",
  "flavor-stall-muslim",
  "self-service",
  "self-service-muslim",
  "lowcal-meal",
  "other",
];

export function imageFormatForPath(outputPath: string): ImageFormat {
  const extension = path.extname(outputPath).toLowerCase();
  if (extension === ".png") {
    return "png";
  }
  if (extension === ".webp") {
    return "webp";
  }
  if (extension === ".jpg" || extension === ".jpeg") {
    return "jpeg";
  }
  throw new Error("Image output must end in .png, .webp, .jpg, or .jpeg");
}

export function menuHtml(menu: MenuData, menuDate: string): string {
  const content =
    menu.menuSites === null
      ? emptyMenuHtml(menu.hidingReason ?? "当前餐段暂无菜单")
      : categoriesHtml(menu.menuSites);
  const buildingName = menu.buildingName ?? menu.buildingCode;

  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<title>字节餐厅菜单</title>
<style>${MENU_CSS}</style>
<body>
  <main id="menu">
    <header class="top-title">
      <strong>字节跳动 · 食堂菜单</strong>
      <ul class="top-subtitle">
        <li>${escapeHtml(buildingName)}</li>
        <li>${escapeHtml(menuDate)}</li>
        <li>${escapeHtml(menu.mealTimeName)}</li>
        <li>${escapeHtml(`${menu.menuStartTime}–${menu.menuEndTime}`)}</li>
      </ul>
    </header>
    ${content}
  </main>
</body>
</html>`;
}

export async function renderMenuToFile(
  menu: MenuData,
  menuDate: string,
  outputPath: string,
): Promise<void> {
  const imageFormat = imageFormatForPath(outputPath);
  await mkdir(path.dirname(outputPath), { recursive: true });
  const browser = await puppeteer.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 2 });
    await page.setContent(menuHtml(menu, menuDate), { waitUntil: "load" });
    const root = await page.$("#menu");
    if (root === null) {
      throw new Error("Menu renderer did not create its root element");
    }

    const screenshotOptions: {
      path: string;
      quality?: number;
      type: ImageFormat;
    } = { path: outputPath, type: imageFormat };
    if (imageFormat !== "png") {
      screenshotOptions.quality = 100;
    }
    await root.screenshot(screenshotOptions);
  } finally {
    await browser.close();
  }
}

function emptyMenuHtml(reason: string): string {
  return `<section class="empty-menu">${escapeHtml(reason)}</section>`;
}

function categoriesHtml(menuSites: MenuSite[]): string {
  const sitesByCategory = new Map<SiteKind, DisplaySite[]>();
  for (const site of menuSites) {
    const displaySite = displaySiteFor(site);
    const sites = sitesByCategory.get(displaySite.kind) ?? [];
    sites.push(displaySite);
    sitesByCategory.set(displaySite.kind, sites);
  }

  return CATEGORY_ORDER.map((kind) => {
    const sites = sitesByCategory.get(kind);
    return sites === undefined || sites.length === 0
      ? ""
      : categoryHtml(kind, sites);
  }).join("");
}

function categoryHtml(kind: SiteKind, sites: DisplaySite[]): string {
  const hasItems = sites.some((site) => site.items.length > 0);
  if (!hasItems) {
    return "";
  }
  const details = CATEGORY_DETAILS[kind];
  return `<section class="category" style="--category-color: ${details.color}">
    <h2>${details.title}</h2>
    <div class="site-list ${kind}">
      ${sites.map(siteHtml).join("")}
    </div>
  </section>`;
}

function siteHtml(site: DisplaySite): string {
  const note =
    site.note === null
      ? ""
      : `<span class="site-tag">${escapeHtml(site.note)}</span>`;
  return `<section class="site">
    <h3>${escapeHtml(site.name)}${note}</h3>
    <ul>${site.items.map(itemHtml).join("")}</ul>
  </section>`;
}

function itemHtml(item: MenuItem): string {
  const prefix = firstUnicodeCharacter(item.typeName);
  const type =
    prefix.length > 0
      ? `<span class="food-type">${escapeHtml(prefix)}</span>`
      : "";
  return `<li>${type}${escapeHtml(item.foodName)}</li>`;
}

function displaySiteFor(site: MenuSite): DisplaySite {
  const items = [...site.boxMealItems, ...site.selfServiceItems];
  const { name, note } = splitSiteLabel(site.siteLabel);
  const primaryKindCode = items[0]?.kindCode;
  const isMuslim = MUSLIM_SITE_NAMES.has(name);
  let kind: SiteKind = "other";

  if (primaryKindCode === "KIND_SET_MEAL") {
    kind = isMuslim ? "set-meal-muslim" : "set-meal";
  } else if (
    primaryKindCode === "KIND_SELF_SERVICE" ||
    primaryKindCode === "KIND_BREAKFAST_SELF_SERVICE"
  ) {
    kind = isMuslim ? "self-service-muslim" : "self-service";
  } else if (primaryKindCode === "KIND_FLAVOR_STALL") {
    kind = isMuslim ? "flavor-stall-muslim" : "flavor-stall";
  } else if (primaryKindCode === "KIND_LOWCAL_MEAL") {
    kind = "lowcal-meal";
  }
  return { items, kind, name, note };
}

function splitSiteLabel(siteLabel: string): {
  name: string;
  note: string | null;
} {
  const withoutFloor = siteLabel.startsWith("B1 ")
    ? siteLabel.slice(3)
    : siteLabel;
  const match = /^(.*)【(.*)】$/.exec(withoutFloor);
  if (match === null) {
    return { name: withoutFloor, note: null };
  }
  return { name: match[1] ?? withoutFloor, note: match[2] ?? null };
}

function firstUnicodeCharacter(value: string): string {
  const iterator = value[Symbol.iterator]();
  return iterator.next().value ?? "";
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      "'": "&#39;",
      '"': "&quot;",
    };
    return entities[character] ?? character;
  });
}

const MENU_CSS = `
  * { box-sizing: border-box; }
  body {
    margin: 0;
    color: #171717;
    background: #fff;
    font-family: "Noto Sans CJK SC", "PingFang SC", "Segoe UI", sans-serif;
  }
  #menu { width: max-content; min-width: 760px; max-width: 1280px; }
  .top-title {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 24px;
    padding: 20px 32px;
    color: #fff;
    background: #3c8cff;
    font-size: 28px;
  }
  .top-subtitle {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px 18px;
    margin: 0;
    padding: 0;
    font-size: 15px;
    font-weight: 400;
    list-style: none;
  }
  .category { padding: 18px; background: color-mix(in srgb, var(--category-color), white 93%); }
  .category h2 {
    margin: 0 0 8px -8px;
    color: color-mix(in srgb, var(--category-color), white 15%);
    font-family: Georgia, "Noto Serif CJK SC", serif;
    font-size: 48px;
    font-style: italic;
    line-height: 1;
  }
  .site-list { display: grid; grid-template-columns: repeat(4, minmax(210px, 1fr)); gap: 10px; }
  .site-list.self-service, .site-list.self-service-muslim { grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
  .site {
    overflow: hidden;
    border: 2px solid var(--category-color);
    border-radius: 10px;
    background: color-mix(in srgb, var(--category-color), white 82%);
  }
  .site h3 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 7px 14px;
    color: #fff;
    background: var(--category-color);
    font-size: 17px;
  }
  .site-tag { font-size: 12px; font-weight: 400; }
  .site ul { margin: 0; padding: 10px 14px 12px; list-style: none; }
  .site li { padding: 2px 0; font-size: 15px; line-height: 1.35; }
  .food-type { display: inline-block; width: 1.5em; }
  .empty-menu { width: 760px; padding: 42px 32px; color: #6b7280; font-size: 22px; text-align: center; }
`;
