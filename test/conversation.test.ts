import Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { Conversation } from "../server/conversation.ts";
import type { AppEvent, Location } from "../shared/types.ts";
import { type FakeClaude, fetchBlocks, type ScriptedReply, searchBlocks, startFakeClaude } from "./fake-claude.ts";

const PLACE: Location = { lat: 35.64, lon: 139.71, precision: "block", matched: "東京都渋谷区恵比寿三丁目１番" };
const LISTING = {
  name: "テスト物件A", address: "東京都渋谷区恵比寿3-1", price_man: 7980, layout: "2LDK",
  reason: "条件に合います", source_url: "https://example.com/a",
};
const tool = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
const text = (t: string) => ({ type: "text", text: t });

let fake: FakeClaude | undefined;
afterEach(() => fake?.server.close());

async function setup(script: ScriptedReply[]) {
  fake = await startFakeClaude(script);
  const conversation = new Conversation({
    client: new Anthropic({ apiKey: "test", baseURL: fake.url, maxRetries: 0 }),
    model: "claude-opus-5-6",
    effort: "medium",
    geocode: async () => PLACE,
    today: "2026年12月26日",
  });
  const events: AppEvent[] = [];
  const say = (t: string, signal = new AbortController().signal) => conversation.say(t, (e) => events.push(e), signal);
  return { say, events, requests: fake.requests };
}
const of = <T extends AppEvent["type"]>(events: AppEvent[], type: T) =>
  events.filter((e): e is Extract<AppEvent, { type: T }> => e.type === type);

describe("Conversation", () => {
  it("条件の復唱、検索、候補の表示、返事までを順に画面へ流す", async () => {
    const { say, events, requests } = await setup([
      { stop_reason: "tool_use", content: [tool("t1", "update_criteria", { ack: "探します", area: "恵比寿", area_address: "東京都渋谷区恵比寿", max_price_man: 8000 })] },
      {
        stop_reason: "tool_use",
        content: [
          ...searchBlocks("s1", "恵比寿 中古マンション", [{ url: LISTING.source_url, title: "掲載A" }]),
          ...fetchBlocks("f1", LISTING.source_url, "掲載A", "価格 7,980万円 2LDK"),
          tool("t2", "show_candidates", { listings: [LISTING] }),
        ],
      },
      { stop_reason: "end_turn", content: [text("1件見つかりました。")] },
    ]);
    await say("恵比寿で8000万円まで");

    expect(events.map((e) => e.type).filter((t, i, a) => t !== a[i - 1])).toEqual([
      "criteria", "ack", "area", "searching", "search_result", "reading", "candidates", "speech",
    ]);
    expect(of(events, "criteria")[0]?.criteria).toEqual({ area: "恵比寿", max_price_man: 8000 });
    const [candidate] = of(events, "candidates")[0]!.candidates;
    expect(candidate).toMatchObject({ id: "P1", checked: "page", source_title: "掲載A", location: PLACE, status: "active" });
    expect(of(events, "speech").map((e) => e.text).join("")).toBe("1件見つかりました。");

    expect(requests).toHaveLength(3);
    expect(requests[0]).toMatchObject({ model: "claude-opus-5-6", fallbacks: "default", output_config: { effort: "medium" } });
    expect(requests[0]).not.toHaveProperty("tool_choice");
  });

  it("検索結果に無いURLの物件は表示せず、理由をClaudeに返す", async () => {
    const { say, events, requests } = await setup([
      {
        stop_reason: "tool_use",
        content: [
          ...searchBlocks("s1", "q", [{ url: "https://example.com/other", title: "別" }]),
          tool("t1", "show_candidates", { listings: [LISTING] }),
        ],
      },
      { stop_reason: "end_turn", content: [text("見つかりませんでした。")] },
    ]);
    await say("探して");
    expect(of(events, "candidates")[0]?.candidates).toEqual([]);
    const result = JSON.stringify(requests[1]?.messages.at(-1));
    expect(result).toContain("source_url が検索結果にも");
  });

  it("候補を外し、1件に特定する", async () => {
    const second = { ...LISTING, name: "テスト物件B", source_url: "https://example.com/b" };
    const { say, events } = await setup([
      {
        stop_reason: "tool_use",
        content: [
          ...searchBlocks("s1", "q", [{ url: LISTING.source_url, title: "A" }, { url: second.source_url, title: "B" }]),
          tool("t1", "show_candidates", { listings: [LISTING, second] }),
        ],
      },
      { stop_reason: "end_turn", content: [text("2件です。")] },
      { stop_reason: "tool_use", content: [tool("t2", "eliminate_candidates", { items: [{ id: "P2", reason: "徒歩14分" }] }), tool("t3", "identify_property", { id: "P1" })] },
      { stop_reason: "end_turn", content: [text("1件に決まりました。")] },
    ]);
    await say("探して");
    await say("徒歩10分以内で");
    expect(of(events, "candidates").at(-1)?.candidates.map((c) => [c.id, c.status, c.eliminated_reason])).toEqual([
      ["P1", "identified", undefined], ["P2", "eliminated", "徒歩14分"],
    ]);
  });

  it("入力の形が崩れたツール呼び出しは実行せず、エラーとして返す", async () => {
    const { say, events, requests } = await setup([
      { stop_reason: "tool_use", content: [tool("t1", "show_candidates", { listings: [{ name: "x" }] })] },
      { stop_reason: "end_turn", content: [text("すみません。")] },
    ]);
    await say("探して");
    expect(of(events, "candidates")).toHaveLength(0);
    expect(requests[1]?.messages.at(-1)?.content).toMatchObject([{ tool_use_id: "t1", is_error: true }]);
  });

  it("pause_turn は応答をそのまま送り返して続ける", async () => {
    const { say, events, requests } = await setup([
      { stop_reason: "pause_turn", content: searchBlocks("s1", "q", []) },
      { stop_reason: "end_turn", content: [text("続きです。")] },
    ]);
    await say("探して");
    expect(requests[1]?.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(of(events, "speech").map((e) => e.text).join("")).toBe("続きです。");
  });

  it("割り込みで止めた応答は履歴に残さず、次の発言を続けられる", async () => {
    const { say, requests } = await setup([
      { stop_reason: "end_turn", delayMs: 40, content: [text("とても長い返事をずっと話し続けています。まだまだ続きます。")] },
      { stop_reason: "end_turn", content: [text("はい。")] },
    ]);
    const abort = new AbortController();
    const first = say("最初の話", abort.signal);
    setTimeout(() => abort.abort(), 90);
    await Promise.all([first, say("やっぱり目黒で")]);
    expect(requests[1]?.messages).toMatchObject([{ role: "user", content: "最初の話" }, { role: "user", content: "やっぱり目黒で" }]);
  });

  it("応答を拒否されたら、画面に出せる文でエラーにする", async () => {
    const { say } = await setup([{ stop_reason: "refusal", content: [] }]);
    await expect(say("探して")).rejects.toThrow("言い方を変えて");
  });
});
