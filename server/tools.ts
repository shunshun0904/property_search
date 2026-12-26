import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { AppEvent, Precision } from "../shared/types.ts";
import type { Board } from "./board.ts";

const CriteriaInput = z.object({
  ack: z.string().describe("すぐに読み上げる短い返事。20字前後の話し言葉。例: 恵比寿で8000万円までですね。探します。"),
  area: z.string().optional().describe("探す範囲。例: 恵比寿駅周辺"),
  area_address: z
    .string()
    .optional()
    .describe("探す範囲の中心にあたる町の住所。地図がすぐそこへ動く。例: 東京都渋谷区恵比寿"),
  property_type: z.string().optional().describe("例: 中古マンション、新築戸建て"),
  min_price_man: z.number().optional().describe("価格の下限（万円）"),
  max_price_man: z.number().optional().describe("価格の上限（万円）"),
  layout: z.string().optional().describe("例: 2LDK以上"),
  min_area_sqm: z.number().optional().describe("専有面積や建物面積の下限（平方メートル）"),
  max_walk_min: z.number().optional().describe("駅からの徒歩分数の上限"),
  max_age_years: z.number().optional().describe("築年数の上限"),
  others: z.array(z.string()).optional().describe("その他の条件。1件ずつ短く。例: ペット可"),
});

const ShowInput = z.object({
  listings: z
    .array(
      z.object({
        name: z.string().describe("掲載ページにある物件名。無ければ「恵比寿三丁目の戸建て」のように所在地と種別で書く"),
        address: z.string().describe("掲載ページにある所在地をそのまま。東京都と区名から書く。番地が無ければ補わない"),
        price_man: z.number().optional().describe("価格（万円）。1億2800万円なら12800"),
        layout: z.string().optional(),
        area_sqm: z.number().optional(),
        built: z.string().optional().describe("築年月。例: 2008年3月"),
        access: z.string().optional().describe("例: 恵比寿駅 徒歩8分"),
        reason: z.string().describe("条件に合う点と合わない点を1文で"),
        source_url: z.string().describe("この物件を確認したページのURL。検索結果または閲覧したページのURLをそのまま"),
      }),
    )
    .min(1)
    .max(8),
});

const EliminateInput = z.object({
  items: z.array(z.object({ id: z.string(), reason: z.string().describe("除外理由を短く。例: 徒歩14分") })).min(1),
});

const IdentifyInput = z.object({ id: z.string() });

function clientTool(name: string, description: string, schema: z.ZodType): Anthropic.Beta.BetaTool {
  const { $schema: _, ...input_schema } = z.toJSONSchema(schema);
  return {
    name,
    description,
    input_schema: input_schema as Anthropic.Beta.BetaTool.InputSchema,
    eager_input_streaming: true,
  };
}

/** 会話の途中で変えると過去の思考ブロックが無効になるので、固定の一覧にする */
export const TOOLS: Anthropic.Beta.BetaToolUnion[] = [
  {
    type: "web_search_20260318",
    name: "web_search",
    max_uses: 8,
    // 検索結果のURLをそのまま受け取り、出典の照合に使うため、コード実行を挟まず直接呼ばせる
    allowed_callers: ["direct"],
    user_location: { type: "approximate", city: "Tokyo", region: "Tokyo", country: "JP", timezone: "Asia/Tokyo" },
  },
  {
    type: "web_fetch_20260318",
    name: "web_fetch",
    max_uses: 6,
    max_content_tokens: 12000,
    allowed_callers: ["direct"],
  },
  clientTool(
    "update_criteria",
    "利用者の条件が増えた、または変わったときに、検索より先に呼ぶ。今の条件すべてを渡すと画面の条件欄が置き換わり、ackがすぐ読み上げられる。",
    CriteriaInput,
  ),
  clientTool(
    "show_candidates",
    "Webで見つけた実在の売り物件を、一覧と3D地図に追加する。結果で各物件のidが返る。出典が確認できない物件は表示されずrejectedで返る。",
    ShowInput,
  ),
  clientTool(
    "eliminate_candidates",
    "表示中の候補から、条件に合わなくなった物件を外す。画面では線で消される。",
    EliminateInput,
  ),
  clientTool(
    "identify_property",
    "候補を1件に絞ったとき、または利用者が1件を選んだときに呼ぶ。地図がその物件へ寄り、詳細が表示される。",
    IdentifyInput,
  ),
];

const PLACE_NOTE: Record<Precision | "unknown", string> = {
  building: "地図はその建物の位置へ寄っています。",
  block: "地図はその番地へ寄っています。建物までは特定できていません。",
  district: "住所が町丁目までなので、地図が示すのはおおよその範囲です。",
  ward: "住所が区までなので、地図では場所を示せていません。",
  unknown: "住所から位置を調べられず、地図には出ていません。",
};

export interface ToolOutcome {
  content: string;
  is_error?: boolean;
}

function invalid(error: z.ZodError): ToolOutcome {
  return { is_error: true, content: `入力が正しくありません: ${z.prettifyError(error)}` };
}

export async function runTool(
  name: string,
  input: unknown,
  board: Board,
  emit: (e: AppEvent) => void,
): Promise<ToolOutcome> {
  switch (name) {
    case "update_criteria": {
      const p = CriteriaInput.safeParse(input);
      if (!p.success) return invalid(p.error);
      const { ack, area_address, ...rest } = p.data;
      board.criteria = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
      emit({ type: "criteria", criteria: board.criteria });
      emit({ type: "ack", text: ack });
      const location = area_address ? await board.locate(area_address) : undefined;
      if (location) emit({ type: "area", location });
      return { content: "条件欄を更新し、ackを読み上げました。" };
    }
    case "show_candidates": {
      const p = ShowInput.safeParse(input);
      if (!p.success) return invalid(p.error);
      const result = await board.add(p.data.listings);
      emit({ type: "candidates", candidates: board.list() });
      return { content: JSON.stringify(result) };
    }
    case "eliminate_candidates": {
      const p = EliminateInput.safeParse(input);
      if (!p.success) return invalid(p.error);
      const result = board.eliminate(p.data.items);
      emit({ type: "candidates", candidates: board.list() });
      return { content: JSON.stringify(result), is_error: result.eliminated.length === 0 };
    }
    case "identify_property": {
      const p = IdentifyInput.safeParse(input);
      if (!p.success) return invalid(p.error);
      const found = board.identify(p.data.id);
      if (!found) return { is_error: true, content: `${p.data.id} という候補はありません。` };
      emit({ type: "candidates", candidates: board.list() });
      return { content: `詳細を表示しました。${PLACE_NOTE[found.location?.precision ?? "unknown"]}` };
    }
    default:
      return { is_error: true, content: `${name} というツールはありません。` };
  }
}
