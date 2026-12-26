import { describe, expect, it } from "vitest";
import { geocode, normalizeAddress, precisionOf, sameTown } from "../server/geocode.ts";
import { pickTilesets } from "../server/tilesets.ts";

const gsi = (title: string) =>
  (async () => Response.json([{ geometry: { coordinates: [139.7, 35.6], type: "Point" }, properties: { title } }])) as unknown as typeof fetch;

describe("住所の扱い", () => {
  // 右側は国土地理院の住所検索が実際に返した表記
  it.each([
    ["東京都渋谷区恵比寿三丁目１番１号", "building"],
    ["東京都世田谷区成城六丁目５番３４号", "building"],
    ["東京都港区六本木六丁目１０番", "block"],
    ["東京都渋谷区恵比寿三丁目", "district"],
    ["東京都渋谷区恵比寿", "district"],
    ["東京都渋谷区", "ward"],
  ])("%s は %s まで特定できている", (title, precision) => {
    expect(precisionOf(title)).toBe(precision);
  });

  it("表記ゆれをそろえる", () => {
    expect(normalizeAddress("東京都 港区六本木十二丁目３−４")).toBe("東京都港区六本木12丁目3-4");
  });

  it("別の町や別の丁目の結果は採用しない", () => {
    expect(sameTown("東京都渋谷区恵比寿3-1-1", "東京都渋谷区恵比寿三丁目１番１号")).toBe(true);
    expect(sameTown("東京都渋谷区恵比寿3丁目", "東京都渋谷区恵比寿")).toBe(true);
    expect(sameTown("東京都渋谷区恵比寿3-1-1", "東京都渋谷区恵比寿四丁目１番")).toBe(false);
    expect(sameTown("東京都渋谷区恵比寿3-1-1", "東京都渋谷区恵比寿西一丁目")).toBe(false);
    expect(sameTown("東京都渋谷区代官山町10-1", "東京都渋谷区代官山町１０番")).toBe(true);
  });

  it("一致しない区の結果は位置不明として返す", async () => {
    expect(await geocode("東京都港区芝1-1", gsi("東京都千代田区丸の内一丁目９番"))).toBeUndefined();
    expect(await geocode("東京都千代田区丸の内1-9-1", gsi("東京都千代田区丸の内一丁目９番"))).toMatchObject({ lat: 35.6, precision: "block" });
  });
});

it("建物モデルは区ごとに、テクスチャなしのLOD2で最新のものを選ぶ", () => {
  const d = (city_code: string, lod: string, texture: boolean, year: number) =>
    ({ city_code, type_en: "bldg", url: `${city_code}-${lod}-${texture}-${year}`, year, format: "3D Tiles", lod, texture });
  const picked = pickTilesets([
    d("13101", "1", true, 2025), d("13101", "2", true, 2025), d("13101", "2", false, 2023), d("13101", "2", false, 2025),
    d("13102", "1", true, 2025), d("13201", "2", false, 2025),
  ]);
  expect(picked.map((p) => p.url)).toEqual(["13101-2-false-2025", "13102-1-true-2025"]);
});
