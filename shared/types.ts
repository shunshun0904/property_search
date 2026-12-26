/** 位置がどこまで分かっているか。building=号まで, block=番(地)まで, district=町丁目まで, ward=区まで */
export type Precision = "building" | "block" | "district" | "ward";

export interface Location {
  lat: number;
  lon: number;
  precision: Precision;
  /** 住所検索が実際に一致した住所。入力と粒度が違うことがある */
  matched: string;
}

export interface Criteria {
  area?: string;
  property_type?: string;
  min_price_man?: number;
  max_price_man?: number;
  layout?: string;
  min_area_sqm?: number;
  max_walk_min?: number;
  max_age_years?: number;
  others?: string[];
}

export type CandidateStatus = "active" | "eliminated" | "identified";

export interface Candidate {
  id: string;
  name: string;
  address: string;
  price_man?: number;
  layout?: string;
  area_sqm?: number;
  built?: string;
  access?: string;
  reason: string;
  source_url: string;
  source_title?: string;
  /** page=掲載ページ本文で価格を確認, search=検索結果だけで確認 */
  checked: "page" | "search";
  location?: Location;
  status: CandidateStatus;
  eliminated_reason?: string;
}

export interface Source {
  url: string;
  title: string;
}

/** サーバーから画面へ1行1件のJSONで流すイベント */
export type AppEvent =
  | { type: "ack"; text: string }
  | { type: "criteria"; criteria: Criteria }
  | { type: "area"; location: Location }
  | { type: "searching"; query: string }
  | { type: "search_result"; count: number }
  | { type: "reading"; url: string }
  | { type: "candidates"; candidates: Candidate[] }
  | { type: "speech"; text: string }
  | { type: "sources"; sources: Source[] }
  | { type: "error"; message: string }
  | { type: "done" };

export interface WardTileset {
  code: string;
  ward: string;
  url: string;
  year: number;
  lod: string;
  /** 建物がある範囲（度）。西、南、東、北の順 */
  bounds: [west: number, south: number, east: number, north: number];
}

/** PLATEAUの建物データから、掲載内容と見比べるのに役立つ項目 */
export interface BuildingFacts {
  usage?: string;
  storeys?: number;
  height_m?: number;
}
