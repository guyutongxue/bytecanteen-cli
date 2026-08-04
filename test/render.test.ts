import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { imageFormatForPath, menuHtml, renderMenuToFile } from "../src/render.ts";
import type { MenuData } from "../src/types.ts";

const MENU: MenuData = {
  buildingCode: "MDBD00000302",
  buildingName: "<二号楼>",
  cityCode: "MDCY00000001",
  cityName: "北京市",
  hidingReason: null,
  isShowTimeLabel: true,
  mealTimeCode: "LUNCH",
  mealTimeName: "午餐",
  menuEndTime: "14:00:00",
  menuSites: [
    {
      siteId: 1,
      siteLabel: "B1 麻辣香锅【微辣】",
      boxMealItems: [
        {
          additionalInfo: null,
          description: null,
          foodName: "鱼香肉丝 <特供>",
          kindCode: "KIND_SET_MEAL",
          kindName: "套餐",
          sku: null,
          tags: null,
          typeName: "🍛荤菜",
        },
      ],
      selfServiceItems: [],
    },
    {
      siteId: 2,
      siteLabel: "新疆拌面",
      boxMealItems: [],
      selfServiceItems: [
        {
          additionalInfo: null,
          description: null,
          foodName: "牛肉拌面",
          kindCode: "KIND_SELF_SERVICE",
          kindName: "自助",
          sku: null,
          tags: null,
          typeName: "🍜主食",
        },
      ],
    },
  ],
  menuStartTime: "12:00:00",
};

test("builds escaped HTML using menu categories from the legacy renderer", () => {
  const html = menuHtml(MENU, "2026-08-04");

  assert.match(html, /套餐/);
  assert.match(html, /清真自助/);
  assert.match(html, /麻辣香锅/);
  assert.match(html, /微辣/);
  assert.match(html, /&lt;二号楼&gt;/);
  assert.match(html, /鱼香肉丝 &lt;特供&gt;/);
});

test("validates image extensions", () => {
  assert.equal(imageFormatForPath("menu.png"), "png");
  assert.equal(imageFormatForPath("menu.webp"), "webp");
  assert.equal(imageFormatForPath("menu.jpg"), "jpeg");
  assert.throws(() => imageFormatForPath("menu.gif"), /must end in/);
});

test("renders a non-empty PNG file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bytecanteen-render-"));
  const outputPath = path.join(directory, "nested", "menu.png");

  await renderMenuToFile(MENU, "2026-08-04", outputPath);

  const fileStats = await stat(outputPath);
  assert.ok(fileStats.size > 0);
});
