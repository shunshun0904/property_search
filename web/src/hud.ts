import { formatPrice } from "../../shared/format.ts";
import type { BuildingFacts, Candidate, Criteria, Source } from "../../shared/types.ts";

const $ = <T extends Element>(selector: string): T => {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`${selector} がありません`);
  return el;
};

function el(tag: string, className = "", text = ""): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export type Phase = "idle" | "listening" | "thinking" | "speaking";

const MIC_LABEL: Record<Phase, string> = {
  idle: "話す",
  listening: "話し終わる",
  thinking: "止めて話す",
  speaking: "止めて話す",
};

const POSITION_NOTE = {
  building: "地図では、この住所の代表点に最も近い建物を灯しています。",
  block: "住所が番地までなので、建物の位置は少しずれることがあります。",
  district: "掲載されている住所が町丁目までのため、地図の円はおおよその範囲です。",
  ward: "掲載されている住所が区までのため、地図では場所を示せません。",
  unknown: "住所から位置を調べられなかったため、地図には出ていません。",
} as const;

function criteriaLines(c: Criteria): string[] {
  const lines: string[] = [];
  if (c.area) lines.push(c.area);
  if (c.property_type) lines.push(c.property_type);
  if (c.min_price_man !== undefined && c.max_price_man !== undefined) {
    lines.push(`${formatPrice(c.min_price_man)}から${formatPrice(c.max_price_man)}`);
  } else if (c.max_price_man !== undefined) lines.push(`${formatPrice(c.max_price_man)}まで`);
  else if (c.min_price_man !== undefined) lines.push(`${formatPrice(c.min_price_man)}から`);
  if (c.layout) lines.push(c.layout);
  if (c.min_area_sqm !== undefined) lines.push(`${c.min_area_sqm}㎡以上`);
  if (c.max_walk_min !== undefined) lines.push(`駅徒歩${c.max_walk_min}分以内`);
  if (c.max_age_years !== undefined) lines.push(`築${c.max_age_years}年以内`);
  return lines.concat(c.others ?? []);
}

/** 出典リンクは http(s) だけを開けるようにする */
function safeLink(url: string, text: string, className = ""): HTMLAnchorElement {
  const a = document.createElement("a");
  if (/^https?:\/\//.test(url)) a.href = url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.textContent = text;
  a.className = className;
  return a;
}

export class Hud {
  readonly mic = $<HTMLButtonElement>("#mic");
  readonly form = $<HTMLFormElement>("#talk");
  readonly input = $<HTMLInputElement>("#text");
  readonly voiceOption = $<HTMLInputElement>("#opt-voice");
  readonly continueOption = $<HTMLInputElement>("#opt-continue");
  onSelect: (c: Candidate) => void = () => {};
  /** 候補の行。引き出し線の起点になる */
  readonly rows = new Map<string, HTMLElement>();
  private shownCriteria: string[] = [];

  setExamples(examples: string[], onPick: (text: string) => void): void {
    $("#examples").replaceChildren(
      ...examples.map((text) => {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = text;
        b.onclick = () => onPick(text);
        return b;
      }),
    );
  }

  setPhase(phase: Phase): void {
    document.body.dataset.phase = phase;
    this.mic.setAttribute("aria-pressed", String(phase === "listening"));
    $("#mic .label").textContent = MIC_LABEL[phase];
  }

  startConversation(): void {
    $<HTMLElement>("#opening").hidden = true;
  }

  caption(text: string, kind: "claude" | "mine" | "alarm" = "claude"): void {
    const p = $<HTMLElement>("#caption");
    p.className = kind === "claude" ? "" : kind;
    p.textContent = text;
  }

  activity(text: string): void {
    $("#activity").textContent = text;
  }

  setCriteria(criteria: Criteria): void {
    const lines = criteriaLines(criteria);
    $<HTMLElement>("#criteria").hidden = lines.length === 0;
    $("#criteria ul").replaceChildren(
      ...lines.map((line) => el("li", this.shownCriteria.includes(line) ? "" : "changed", line)),
    );
    this.shownCriteria = lines;
  }

  setSources(sources: Source[]): void {
    $("#sources").replaceChildren(...sources.slice(0, 3).map((s) => safeLink(s.url, s.title)));
  }

  setCandidates(candidates: Candidate[]): void {
    const rank = { identified: 0, active: 1, eliminated: 2 };
    const sorted = [...candidates].sort((a, b) => rank[a.status] - rank[b.status]);
    const remaining = candidates.filter((c) => c.status !== "eliminated").length;
    $<HTMLElement>("#candidates").hidden = candidates.length === 0;
    $("#candidates h2").textContent =
      remaining === candidates.length ? `候補 ${remaining}件` : `候補 ${candidates.length}件のうち ${remaining}件が残っています`;
    this.rows.clear();
    $("#candidates ol").replaceChildren(...sorted.map((c) => this.row(c)));
    this.showIdentified(candidates.find((c) => c.status === "identified"));
  }

  private row(c: Candidate): HTMLElement {
    const li = el("li", c.status === "identified" ? "lit" : c.status === "eliminated" ? "out" : "");
    const button = document.createElement("button");
    button.type = "button";
    button.append(el("span", "name", c.name), el("span", "price", c.price_man === undefined ? "" : formatPrice(c.price_man)));
    if (c.status === "eliminated") {
      button.append(el("span", "why", c.eliminated_reason ?? ""));
    } else {
      const facts = el("span", "facts");
      for (const f of [c.layout, c.area_sqm === undefined ? undefined : `${c.area_sqm}㎡`, c.access]) {
        if (f) facts.append(el("span", "", f));
      }
      button.append(facts);
      if (!c.location || c.location.precision === "ward") button.append(el("span", "why", "地図に出せない物件です"));
    }
    button.onclick = () => this.onSelect(c);
    li.append(button);
    this.rows.set(c.id, li);
    return li;
  }

  /** 地図で灯した建物の情報。掲載内容と見比べて、違う建物でないか確かめるために出す */
  setBuilding(c: Candidate, facts: BuildingFacts): void {
    const dl = document.querySelector<HTMLElement>("#identified dl");
    if (!dl || dl.dataset.id !== c.id || dl.querySelector(".building")) return;
    const text = [
      facts.usage,
      facts.storeys === undefined ? undefined : `地上${facts.storeys}階`,
      facts.height_m === undefined ? undefined : `高さ${facts.height_m}m`,
    ].filter(Boolean).join("、");
    if (text) dl.append(el("dt", "building", "灯した建物"), el("dd", "", `${text}（PLATEAUの調査データ）`));
  }

  private showIdentified(c: Candidate | undefined): void {
    const box = $<HTMLElement>("#identified");
    box.hidden = !c;
    document.body.toggleAttribute("data-identified", c !== undefined);
    if (!c) {
      box.replaceChildren();
      return;
    }
    const dl = el("dl");
    dl.dataset.id = c.id;
    const facts: Array<[string, string | undefined]> = [
      ["所在地", c.address],
      ["間取り", c.layout],
      ["面積", c.area_sqm === undefined ? undefined : `${c.area_sqm}㎡`],
      ["築年月", c.built],
      ["交通", c.access],
    ];
    for (const [k, v] of facts) if (v) dl.append(el("dt", "", k), el("dd", "", v));
    const checked =
      c.checked === "page"
        ? "価格は掲載ページの本文で確認しました。"
        : "価格は検索結果からの情報で、掲載ページの本文では確認できていません。";
    box.replaceChildren(
      el("h3", "", c.name),
      ...(c.price_man === undefined ? [] : [el("p", "price", formatPrice(c.price_man))]),
      dl,
      safeLink(c.source_url, "掲載ページを開く", "open"),
      el("p", "note", `${checked}${POSITION_NOTE[c.location?.precision ?? "unknown"]}最新の状況は掲載ページで確かめてください。`),
    );
  }
}
