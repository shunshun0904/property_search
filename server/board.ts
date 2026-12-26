import type { Candidate, Criteria, Location } from "../shared/types.ts";
import { findWard } from "../shared/wards.ts";
import type { Evidence } from "./evidence.ts";

export interface ListingInput {
  name: string;
  address: string;
  price_man?: number | undefined;
  layout?: string | undefined;
  area_sqm?: number | undefined;
  built?: string | undefined;
  access?: string | undefined;
  reason: string;
  source_url: string;
}

export interface AddResult {
  accepted: Array<{ id: string; name: string; location_precision: string; price_confirmed_on_page: boolean }>;
  rejected: Array<{ name: string; reason: string }>;
}

/** 会話中の条件と物件候補。画面に出ているものと同じ状態を持つ */
export class Board {
  criteria: Criteria = {};
  private candidates: Candidate[] = [];
  private nextId = 1;

  constructor(
    private readonly evidence: Evidence,
    private readonly geocode: (address: string) => Promise<Location | undefined>,
  ) {}

  list(): Candidate[] {
    return this.candidates.map((c) => ({ ...c }));
  }

  /** 位置が分からなくても会話は続けられるので、失敗は「不明」として扱う */
  async locate(address: string): Promise<Location | undefined> {
    try {
      return await this.geocode(address);
    } catch (err) {
      console.warn("住所検索に失敗:", err);
      return undefined;
    }
  }

  async add(listings: ListingInput[]): Promise<AddResult> {
    const result: AddResult = { accepted: [], rejected: [] };
    for (const l of listings) {
      if (!this.evidence.has(l.source_url)) {
        result.rejected.push({
          name: l.name,
          reason: "source_url が検索結果にも閲覧したページにもありません。実際に見つけたページのURLだけを使ってください。",
        });
        continue;
      }
      if (!findWard(l.address)) {
        result.rejected.push({ name: l.name, reason: "住所に東京23区の区名がありません。" });
        continue;
      }
      if (this.candidates.some((c) => c.source_url === l.source_url && c.name === l.name)) {
        result.rejected.push({ name: l.name, reason: "すでに表示しています。" });
        continue;
      }
      const location = await this.locate(l.address);
      const onPage = l.price_man === undefined ? undefined : this.evidence.priceOnPage(l.source_url, l.price_man);
      const title = this.evidence.title(l.source_url);
      const candidate: Candidate = {
        id: `P${this.nextId++}`,
        name: l.name,
        address: l.address,
        reason: l.reason,
        source_url: l.source_url,
        checked: onPage ? "page" : "search",
        status: "active",
        ...(l.price_man !== undefined && { price_man: l.price_man }),
        ...(l.layout !== undefined && { layout: l.layout }),
        ...(l.area_sqm !== undefined && { area_sqm: l.area_sqm }),
        ...(l.built !== undefined && { built: l.built }),
        ...(l.access !== undefined && { access: l.access }),
        ...(title !== undefined && { source_title: title }),
        ...(location !== undefined && { location }),
      };
      this.candidates.push(candidate);
      result.accepted.push({
        id: candidate.id,
        name: candidate.name,
        location_precision: location?.precision ?? "unknown",
        price_confirmed_on_page: onPage === true,
      });
    }
    return result;
  }

  eliminate(items: Array<{ id: string; reason: string }>): { eliminated: string[]; unknown: string[] } {
    const out = { eliminated: [] as string[], unknown: [] as string[] };
    for (const { id, reason } of items) {
      const c = this.candidates.find((x) => x.id === id);
      if (!c) {
        out.unknown.push(id);
        continue;
      }
      c.status = "eliminated";
      c.eliminated_reason = reason;
      out.eliminated.push(id);
    }
    return out;
  }

  identify(id: string): Candidate | undefined {
    const target = this.candidates.find((c) => c.id === id);
    if (!target) return undefined;
    for (const c of this.candidates) if (c.status === "identified") c.status = "active";
    target.status = "identified";
    delete target.eliminated_reason;
    return target;
  }
}
