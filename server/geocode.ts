import type { Location, Precision } from "../shared/types.ts";
import { findWard } from "../shared/wards.ts";

const ENDPOINT = "https://msearch.gsi.go.jp/address-search/AddressSearch";

interface GsiFeature {
  geometry: { coordinates: [lon: number, lat: number] };
  properties: { title: string };
}

const KANJI_DIGITS = "〇一二三四五六七八九";

function kanjiToNumber(s: string): number {
  if (!s.includes("十")) return Number([...s].map((c) => KANJI_DIGITS.indexOf(c)).join(""));
  const [tens = "", ones = ""] = s.split("十");
  return (tens ? KANJI_DIGITS.indexOf(tens) : 1) * 10 + (ones ? KANJI_DIGITS.indexOf(ones) : 0);
}

/** 表記ゆれ（全角数字、漢数字の丁目、各種ハイフン、空白）をそろえる */
export function normalizeAddress(address: string): string {
  return address
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/[‐‑‒–—―−ー](?=\d)/g, "-")
    .replace(/([〇一二三四五六七八九十]+)丁目/g, (_, k: string) => `${kanjiToNumber(k)}丁目`);
}

/** 一致した住所の書き方から、位置がどこまで特定できているかを判定する */
export function precisionOf(matchedTitle: string): Precision {
  const afterWard = normalizeAddress(matchedTitle).replace(/^.*?区/, "");
  if (afterWard === "") return "ward";
  const tail = afterWard.replace(/^.*?丁目/, "");
  if (/\d+(番地?|-)\d+/.test(tail)) return "building";
  if (/\d+(番|$)/.test(tail)) return "block";
  return "district";
}

/** 町名以下（丁目を含む）が一致しているか。別の町を拾った結果を捨てるために使う */
export function sameTown(query: string, matched: string): boolean {
  const strip = (s: string) => normalizeAddress(s).replace(/^東京都/, "");
  const q = strip(query);
  const m = strip(matched);
  // 一致結果の「区+町名+丁目」までが、問い合わせ住所の先頭と一致していること
  const head = m.match(/^.*?区[^\d]*(\d+丁目)?/)?.[0] ?? m;
  return q.replace(/^(.*?区[^\d]*\d+)-/, "$1丁目").startsWith(head);
}

const cache = new Map<string, Location | undefined>();

export async function geocode(address: string, fetchFn: typeof fetch = fetch): Promise<Location | undefined> {
  const query = normalizeAddress(address);
  if (cache.has(query)) return cache.get(query);

  const res = await fetchFn(`${ENDPOINT}?q=${encodeURIComponent(query)}`, {
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`住所検索がエラーを返しました（HTTP ${res.status}）`);
  const features = (await res.json()) as GsiFeature[];

  const ward = findWard(query);
  const hit = features.find((f) => {
    const title = f.properties.title;
    return ward !== undefined && findWard(title) === ward && sameTown(query, title);
  });
  const location: Location | undefined = hit && {
    lon: hit.geometry.coordinates[0],
    lat: hit.geometry.coordinates[1],
    precision: precisionOf(hit.properties.title),
    matched: hit.properties.title,
  };
  cache.set(query, location);
  return location;
}
