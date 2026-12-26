import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import type { AppEvent } from "../shared/types.ts";
import { Conversation, TurnError } from "./conversation.ts";
import { geocode } from "./geocode.ts";
import { Handoff } from "./handoff.ts";
import { loadTilesets } from "./tilesets.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist");
if (existsSync(path.join(ROOT, ".env"))) process.loadEnvFile(path.join(ROOT, ".env"));

const PORT = Number(process.env.PORT ?? 5173);
const PRODUCTION = process.env.NODE_ENV === "production";
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const effort = EFFORTS.find((e) => e === process.env.CLAUDE_EFFORT) ?? "medium";

const client = new Anthropic();
const conversations = new Map<string, Conversation>();
const MAX_CONVERSATIONS = 20;
const handoff = new Handoff();

function conversationFor(id: string): Conversation {
  const existing = conversations.get(id);
  if (existing) return existing;
  const created = new Conversation({
    client,
    model: process.env.CLAUDE_MODEL ?? "claude-opus-5-6",
    effort,
    geocode,
    today: new Intl.DateTimeFormat("ja-JP", { dateStyle: "long", timeZone: "Asia/Tokyo" }).format(new Date()),
  });
  conversations.set(id, created);
  const oldest = conversations.keys().next().value;
  if (conversations.size > MAX_CONVERSATIONS && oldest !== undefined) conversations.delete(oldest);
  return created;
}

async function readJson(req: IncomingMessage, limit = 20_000): Promise<unknown> {
  let body = "";
  for await (const chunk of req.setEncoding("utf8")) {
    body += chunk;
    if (body.length > limit) throw new Error("too large");
  }
  return JSON.parse(body);
}

function explain(err: unknown): string {
  if (err instanceof TurnError) return err.message;
  if (err instanceof Anthropic.AuthenticationError) {
    return "Claude APIの認証に失敗しました。.env の ANTHROPIC_API_KEY を確かめて、サーバーを起動し直してください。";
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    return "このAPIキーには、使うモデルかWeb検索の権限がありません。Claude Consoleの設定を確かめてください。";
  }
  if (err instanceof Anthropic.RateLimitError) return "Claude APIの利用上限に達しました。少し待ってから話しかけてください。";
  if (err instanceof Anthropic.APIConnectionError) return "Claude APIに接続できません。ネットワークを確かめてください。";
  if (err instanceof Anthropic.APIError) return `Claude APIがエラーを返しました（${err.status ?? "不明"}）。${err.message}`;
  if (!process.env.ANTHROPIC_API_KEY) {
    return "Claude APIキーが設定されていません。.env に ANTHROPIC_API_KEY を書いて、サーバーを起動し直してください。";
  }
  return "応答の途中で通信が切れました。もう一度話しかけてください。";
}

async function handleChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = (await readJson(req).catch(() => null)) as { sessionId?: unknown; text?: unknown } | null;
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
  if (!text || !/^[\w-]{8,64}$/.test(sessionId)) {
    res.writeHead(400).end();
    return;
  }

  res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
  const emit = (event: AppEvent) => {
    if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(event)}\n`);
  };
  // 利用者が話し始めたら画面が接続を切るので、Claudeの応答もそこで止める
  const abort = new AbortController();
  res.on("close", () => abort.abort());

  try {
    await conversationFor(sessionId).say(text, emit, abort.signal);
  } catch (err) {
    if (!abort.signal.aborted) {
      console.error(err);
      emit({ type: "error", message: explain(err) });
    }
  }
  emit({ type: "done" });
  res.end();
}

async function handleTilesets(res: ServerResponse): Promise<void> {
  try {
    const tilesets = await loadTilesets(path.join(ROOT, ".cache"));
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(tilesets));
  } catch (err) {
    console.error(err);
    res.writeHead(502).end();
  }
}

async function handleHandoff(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = (await readJson(req).catch(() => null)) as { text?: unknown } | null;
  if (typeof body?.text !== "string") {
    res.writeHead(400).end();
    return;
  }
  handoff.leave(body.text);
  res.writeHead(204).end();
}

function sendJson(res: ServerResponse, value: unknown): void {
  res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(value));
}

/** APIキーを使うサーバーなので、このPCで開いたページからの要求だけを受ける */
function isLocal(req: IncomingMessage): boolean {
  const allowed = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
  const origin = req.headers.origin;
  return allowed.includes(req.headers.host ?? "") && (!origin || allowed.some((h) => origin === `http://${h}`));
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".woff2": "font/woff2", ".woff": "font/woff", ".svg": "image/svg+xml", ".wasm": "application/wasm",
};

function serveStatic(req: IncomingMessage, res: ServerResponse): void {
  const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
  let file = path.join(DIST, pathname);
  if (!file.startsWith(DIST + path.sep) || !existsSync(file) || statSync(file).isDirectory()) file = path.join(DIST, "index.html");
  res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
}

const server = createServer();
let fallback = serveStatic;
if (!PRODUCTION) {
  const { createServer: createVite } = await import("vite");
  const vite = await createVite({
    configFile: path.join(ROOT, "vite.config.ts"),
    server: { middlewareMode: true, hmr: { server } },
  });
  fallback = (req, res) => vite.middlewares(req, res);
}

server.on("request", (req: IncomingMessage, res: ServerResponse) => {
  if (!isLocal(req)) {
    res.writeHead(403).end();
    return;
  }
  const pathname = (req.url ?? "/").split("?")[0];
  if (pathname === "/api/chat" && req.method === "POST") void handleChat(req, res);
  else if (pathname === "/api/tilesets" && req.method === "GET") void handleTilesets(res);
  // 以下は scripts/launch.mjs からの起動に使う
  else if (pathname === "/api/health" && req.method === "GET") {
    sendJson(res, { app: "property-search", pid: process.pid, launched: process.env.PROPERTY_SEARCH_LAUNCHED === "1" });
  } else if (pathname === "/api/handoff" && req.method === "POST") void handleHandoff(req, res);
  else if (pathname === "/api/handoff/take" && req.method === "POST") sendJson(res, { text: handoff.take() });
  else fallback(req, res);
});
server.listen(PORT, "127.0.0.1", () => console.log(`http://localhost:${PORT} をChromeで開いてください`));
