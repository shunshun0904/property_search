import Anthropic from "@anthropic-ai/sdk";
import type { AppEvent, Location, Source } from "../shared/types.ts";
import { Board } from "./board.ts";
import { Evidence } from "./evidence.ts";
import { systemPrompt } from "./prompt.ts";
import { runTool, TOOLS } from "./tools.ts";

type Message = Anthropic.Beta.BetaMessageParam;
type Effort = "low" | "medium" | "high" | "xhigh" | "max";

const MAX_STEPS = 16;

export interface ConversationOptions {
  client: Anthropic;
  model: string;
  effort: Effort;
  geocode: (address: string) => Promise<Location | undefined>;
  today: string;
}

/** 話が途中で終わった理由を、画面にそのまま出せる文で持つエラー */
export class TurnError extends Error {}

/** 1人分の会話。履歴は追記だけで、過去の内容は書き換えない */
export class Conversation {
  private readonly history: Message[] = [];
  private readonly evidence = new Evidence();
  private readonly board: Board;
  private readonly system: string;
  private busy: Promise<void> = Promise.resolve();

  constructor(private readonly opts: ConversationOptions) {
    this.board = new Board(this.evidence, opts.geocode);
    this.system = systemPrompt(opts.today);
  }

  /** 前の応答の後始末が終わってから、次の発言を処理する */
  say(text: string, emit: (e: AppEvent) => void, signal: AbortSignal): Promise<void> {
    const turn = this.busy.then(() => this.turn(text, emit, signal));
    this.busy = turn.catch(() => {});
    return turn;
  }

  private async turn(text: string, emit: (e: AppEvent) => void, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    this.history.push({ role: "user", content: text });

    // 完結していない応答はここに置き、区切りがついてから履歴へ移す。
    // 割り込みで止めたときに、中途半端なツール呼び出しを履歴に残さないため。
    let pending: Message[] = [];
    let retries = 0;

    for (let step = 0; step < MAX_STEPS; step++) {
      const stream = this.opts.client.beta.messages.stream(
        {
          model: this.opts.model,
          max_tokens: 32000,
          system: this.system,
          tools: TOOLS,
          messages: [...this.history, ...pending],
          output_config: { effort: this.opts.effort },
          cache_control: { type: "ephemeral" },
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        },
        { signal },
      );
      stream.on("text", (delta) => emit({ type: "speech", text: delta }));
      stream.on("contentBlock", (block) => this.onBlock(block, emit));

      let message: Anthropic.Beta.BetaMessage;
      try {
        message = await stream.finalMessage();
        retries = 0;
      } catch (err) {
        if (signal.aborted) return;
        // APIのエラーは再送しても直らないか、SDKが再試行済み。それ以外は通信の途切れか壊れたJSON
        if (err instanceof Anthropic.APIError || !(err instanceof Error) || retries++ >= 1) throw err;
        continue;
      }

      const reply: Message = { role: "assistant", content: message.content };
      switch (message.stop_reason) {
        case "end_turn":
        case "stop_sequence":
          this.history.push(...pending, reply);
          return;
        case "pause_turn":
          pending.push(reply);
          continue;
        case "tool_use": {
          const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
          for (const block of message.content) {
            if (block.type !== "tool_use") continue;
            const outcome = await runTool(block.name, block.input, this.board, emit);
            results.push({ type: "tool_result", tool_use_id: block.id, ...outcome });
          }
          this.history.push(...pending, reply, { role: "user", content: results });
          pending = [];
          if (signal.aborted) return;
          continue;
        }
        case "refusal":
          throw new TurnError("この内容には答えられませんでした。言い方を変えて話しかけてください。");
        case "max_tokens":
        case "model_context_window_exceeded":
          throw new TurnError("会話が長くなりすぎました。ページを開き直して、新しく始めてください。");
        default:
          throw new TurnError(`応答が途中で終わりました（${message.stop_reason}）。もう一度話しかけてください。`);
      }
    }
    throw new TurnError("探す作業が長くなったため、ここで止めました。条件を絞って話しかけてください。");
  }

  private onBlock(block: Anthropic.Beta.BetaContentBlock, emit: (e: AppEvent) => void): void {
    this.evidence.record(block);
    if (block.type === "server_tool_use") {
      const input = block.input as { query?: unknown; url?: unknown };
      if (block.name === "web_search" && typeof input.query === "string") {
        emit({ type: "searching", query: input.query });
      }
      if (block.name === "web_fetch" && typeof input.url === "string") {
        emit({ type: "reading", url: input.url });
      }
    } else if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
      emit({ type: "search_result", count: block.content.length });
    } else if (block.type === "text" && block.citations) {
      const sources = new Map<string, Source>();
      for (const c of block.citations) {
        if (c.type === "web_search_result_location") sources.set(c.url, { url: c.url, title: c.title ?? c.url });
      }
      if (sources.size > 0) emit({ type: "sources", sources: [...sources.values()] });
    }
  }
}
