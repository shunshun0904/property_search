import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { WardTileset } from "../shared/types.ts";
import { WARDS } from "../shared/wards.ts";

const CATALOG = "https://api.plateauview.mlit.go.jp/datacatalog/plateau-datasets";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface Dataset {
  city_code: string | null;
  type_en: string;
  url: string;
  year: number;
  format: string;
  lod: string | null;
  texture: boolean | null;
}

/** 23区それぞれについて、テクスチャなしの建物モデルを1つ選ぶ。LOD2（屋根の形あり）を優先し、新しい年度を使う */
export function pickTilesets(datasets: Dataset[]): Array<Omit<WardTileset, "bounds">> {
  const score = (d: Dataset) => (d.lod === "2" ? 10_000 : 0) + d.year;
  const usable = datasets.filter(
    (d) => d.type_en === "bldg" && d.format === "3D Tiles" && (d.lod === "1" || (d.lod === "2" && !d.texture)),
  );
  return WARDS.flatMap(([code, ward]) => {
    const best = usable.filter((d) => d.city_code === code).sort((a, b) => score(b) - score(a))[0];
    return best ? [{ code, ward, url: best.url, year: best.year, lod: best.lod ?? "1" }] : [];
  });
}

async function withBounds(t: Omit<WardTileset, "bounds">): Promise<WardTileset> {
  const res = await fetch(t.url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${t.ward}の建物モデルがHTTP ${res.status}を返しました`);
  const { root } = (await res.json()) as { root: { boundingVolume: { region: number[] } } };
  const [w = 0, s = 0, e = 0, n = 0] = root.boundingVolume.region.map((r) => (r * 180) / Math.PI);
  return { ...t, bounds: [w, s, e, n] };
}

/** 配信URLは更新で変わるため、毎日カタログから取り直す。取れないときは前回の結果で続ける */
export async function loadTilesets(cacheDir: string): Promise<WardTileset[]> {
  const file = path.join(cacheDir, "tilesets.json");
  const cached = await readFile(file, "utf8").then((s) => JSON.parse(s) as WardTileset[]).catch(() => undefined);
  if (cached && Date.now() - (await stat(file)).mtimeMs < MAX_AGE_MS) return cached;
  try {
    const res = await fetch(CATALOG, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`PLATEAUのカタログがHTTP ${res.status}を返しました`);
    const { datasets } = (await res.json()) as { datasets: Dataset[] };
    const picked = await Promise.all(pickTilesets(datasets).map(withBounds));
    if (picked.length === 0) throw new Error("PLATEAUのカタログに23区の建物モデルが見つかりません");
    await mkdir(cacheDir, { recursive: true });
    await writeFile(file, JSON.stringify(picked));
    return picked;
  } catch (err) {
    if (cached) return cached;
    throw err;
  }
}
