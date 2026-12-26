import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** テスト用に、決めた応答を順に返すClaude APIの代役。物件はすべてテスト用の架空のもの */
export interface ScriptedReply {
  content: Array<Record<string, unknown>>;
  stop_reason: string;
  delayMs?: number;
}

function* sse(reply: ScriptedReply, model: string): Generator<[string, Record<string, unknown>]> {
  const usage = { input_tokens: 10, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  yield ["message_start", {
    message: { id: "msg_test", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage },
  }];
  for (const [index, block] of reply.content.entries()) {
    if (block.type === "text") {
      yield ["content_block_start", { index, content_block: { type: "text", text: "", citations: null } }];
      for (const text of String(block.text).match(/.{1,8}/gs) ?? []) {
        yield ["content_block_delta", { index, delta: { type: "text_delta", text } }];
      }
    } else if (block.type === "tool_use" || block.type === "server_tool_use") {
      yield ["content_block_start", { index, content_block: { ...block, input: {} } }];
      yield ["content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }];
    } else {
      yield ["content_block_start", { index, content_block: block }];
    }
    yield ["content_block_stop", { index }];
  }
  yield ["message_delta", { delta: { stop_reason: reply.stop_reason, stop_sequence: null }, usage }];
  yield ["message_stop", {}];
}

export interface FakeClaude {
  url: string;
  requests: Array<{ messages: Array<{ role: string; content: unknown }>; [key: string]: unknown }>;
  server: Server;
}

export async function startFakeClaude(script: ScriptedReply[], port = 0): Promise<FakeClaude> {
  const requests: FakeClaude["requests"] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    requests.push(parsed);
    const reply = script[requests.length - 1];
    if (!reply) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "script exhausted" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [event, data] of sse(reply, parsed.model)) {
      if (event !== "message_start" && reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
      if (res.destroyed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
    }
    res.end();
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, server };
}

export const searchBlocks = (id: string, query: string, results: Array<{ url: string; title: string }>) => [
  { type: "server_tool_use", id, name: "web_search", input: { query } },
  {
    type: "web_search_tool_result",
    tool_use_id: id,
    content: results.map((r) => ({ type: "web_search_result", ...r, encrypted_content: "x", page_age: null })),
  },
];

export const fetchBlocks = (id: string, url: string, title: string, data: string) => [
  { type: "server_tool_use", id, name: "web_fetch", input: { url } },
  {
    type: "web_fetch_tool_result",
    tool_use_id: id,
    content: {
      type: "web_fetch_result", url, retrieved_at: null,
      content: { type: "document", title, citations: null, source: { type: "text", media_type: "text/plain", data } },
    },
  },
];
