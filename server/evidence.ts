import type Anthropic from "@anthropic-ai/sdk";

/** 比較のためURLをそろえる。ハッシュと計測用パラメータ、末尾スラッシュの違いは無視する */
export function normalizeUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  for (const key of [...url.searchParams.keys()]) {
    if (/^(utm_|gclid|fbclid|yclid)/.test(key)) url.searchParams.delete(key);
  }
  return `${url.hostname.replace(/^www\./, "")}${url.pathname.replace(/\/+$/, "")}${url.search}`;
}

/**
 * Claudeが実際に検索・閲覧したページの記録。
 * ここに無いURLを出典にした物件は、実在を確かめられないので画面に出さない。
 */
export class Evidence {
  private readonly titles = new Map<string, string>();
  private readonly pages = new Map<string, string>();

  addSearchResult(url: string, title: string): void {
    const key = normalizeUrl(url);
    if (key) this.titles.set(key, title);
  }

  addPage(url: string, text: string, title?: string | null): void {
    const key = normalizeUrl(url);
    if (!key) return;
    this.pages.set(key, text.normalize("NFKC").replace(/[\s,]/g, ""));
    if (!this.titles.has(key)) this.titles.set(key, title || url);
  }

  record(block: Anthropic.Beta.BetaContentBlock): void {
    if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
      for (const r of block.content) this.addSearchResult(r.url, r.title);
    }
    if (block.type === "web_fetch_tool_result" && block.content.type === "web_fetch_result") {
      const { url, content } = block.content;
      this.addPage(url, content.source.type === "text" ? content.source.data : "", content.title);
    }
  }

  has(url: string): boolean {
    const key = normalizeUrl(url);
    return key !== undefined && this.titles.has(key);
  }

  title(url: string): string | undefined {
    const key = normalizeUrl(url);
    return key ? this.titles.get(key) : undefined;
  }

  /** 掲載ページの本文に、その価格が書かれているか。ページを開いていなければ undefined */
  priceOnPage(url: string, priceMan: number): boolean | undefined {
    const key = normalizeUrl(url);
    const page = key ? this.pages.get(key) : undefined;
    if (!page) return undefined;
    const oku = Math.floor(priceMan / 10000);
    const rest = priceMan - oku * 10000;
    const forms = [`${priceMan}万`];
    if (oku > 0) forms.push(rest === 0 ? `${oku}億円` : `${oku}億${rest}万`);
    // 直前が数字だと別の価格の一部（17980万の7980万など）なので除く
    return forms.some((f) => new RegExp(`(?<![\\d億.])${f}`).test(page));
  }
}
