import { describe, expect, it } from "vitest";
import { Evidence, normalizeUrl } from "../server/evidence.ts";
import { formatPrice } from "../shared/format.ts";

describe("Evidence", () => {
  it("計測用パラメータや末尾スラッシュが違っても同じページとみなす", () => {
    expect(normalizeUrl("https://www.example.com/a/?utm_source=x#top")).toBe(normalizeUrl("https://example.com/a"));
    expect(normalizeUrl("https://example.com/a?id=1")).not.toBe(normalizeUrl("https://example.com/a?id=2"));
    expect(normalizeUrl("javascript:alert(1)")).toBeUndefined();
    expect(normalizeUrl("なし")).toBeUndefined();
  });

  it("掲載ページの本文に価格があるかを、表記の違いを越えて調べる", () => {
    const e = new Evidence();
    e.addPage("https://example.com/a", "販売価格 7,980万円");
    e.addPage("https://example.com/b", "価格：１億2,800 万円（税込）");
    e.addPage("https://example.com/c", "価格 1億円");
    e.addSearchResult("https://example.com/d", "検索だけ");
    expect(e.priceOnPage("https://example.com/a", 7980)).toBe(true);
    expect(e.priceOnPage("https://example.com/a", 980)).toBe(false);
    expect(e.priceOnPage("https://example.com/b", 12800)).toBe(true);
    expect(e.priceOnPage("https://example.com/b", 2800)).toBe(false);
    expect(e.priceOnPage("https://example.com/c", 10000)).toBe(true);
    expect(e.priceOnPage("https://example.com/d", 7980)).toBeUndefined();
    expect(e.has("https://example.com/d")).toBe(true);
    expect(e.has("https://example.com/zzz")).toBe(false);
  });
});

it("価格を日本語の書き方にする", () => {
  expect([7980, 10000, 12800].map(formatPrice)).toEqual(["7,980万円", "1億円", "1億2,800万円"]);
});
