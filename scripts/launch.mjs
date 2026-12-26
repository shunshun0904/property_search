// アプリを立ち上げ、専用の窓で開く。初回は必要な部品も入れる。
//   node scripts/launch.mjs "恵比寿で8000万円までの中古マンション"   その条件で探し始める
//   node scripts/launch.mjs                                          聞き取りから始める
//   node scripts/launch.mjs --stop                                   裏で動いているサーバーを止める
// npm install の前にも動かすので、Node.jsの標準機能だけで書く。
import { spawn, spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CACHE = path.join(ROOT, ".cache");
const LOG = path.join(CACHE, "server.log");
const ENV = path.join(ROOT, ".env");

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (Number(process.versions.node.split(".")[0]) < 22) {
  fail(`Node.js 22以上が必要です。今は ${process.versions.node} です。https://nodejs.org から新しい版を入れてください。`);
}
if (!existsSync(ENV)) copyFileSync(path.join(ROOT, ".env.example"), ENV);
process.loadEnvFile(ENV);

const PORT = Number(process.env.PORT ?? 5173);
const API = `http://127.0.0.1:${PORT}/api`;

/** このアプリのサーバーが動いていれば、その情報を返す。ポートを別のプログラムが使っていれば止まる */
async function health() {
  let res;
  try {
    res = await fetch(`${API}/health`, { signal: AbortSignal.timeout(3000) });
  } catch (err) {
    if (err?.name !== "TimeoutError") return undefined;
  }
  const body = await res?.json().catch(() => undefined);
  if (body?.app !== "property-search") {
    fail(`ポート${PORT}は別のプログラムが使っています。.env の PORT を別の番号に変えてください。`);
  }
  return body;
}

async function stop(server) {
  process.kill(server.pid);
  for (let i = 0; i < 50 && (await health()); i++) await sleep(100);
}

function run(what, command, args, options = {}) {
  console.log(`${what}…`);
  const { status, error } = spawnSync(command, args, { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"], ...options });
  if (status !== 0) fail(`${what}に失敗しました。${error?.message ?? ""}`);
}

function prepare() {
  const installed = path.join(ROOT, "node_modules", ".package-lock.json");
  const lock = path.join(ROOT, "package-lock.json");
  if (!existsSync(installed) || statSync(lock).mtimeMs > statSync(installed).mtimeMs) {
    // Windowsの npm は .cmd なので、シェルを通さないと起動できない
    run("必要な部品を入れています", "npm", ["install", "--no-audit", "--no-fund"], { shell: process.platform === "win32" });
  }
  run("画面を準備しています", process.execPath, [path.join("node_modules", "vite", "bin", "vite.js"), "build", "--logLevel", "warn"]);
}

async function startServer() {
  mkdirSync(CACHE, { recursive: true });
  const log = openSync(LOG, "w");
  const child = spawn(process.execPath, ["--import", "tsx", path.join("server", "index.ts")], {
    cwd: ROOT,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", log, log],
    env: { ...process.env, NODE_ENV: "production", PROPERTY_SEARCH_LAUNCHED: "1" },
  });
  closeSync(log);
  child.unref();
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) break;
    if (await health()) return;
    await sleep(200);
  }
  fail(`サーバーを起動できませんでした。\n${readFileSync(LOG, "utf8").slice(-2000)}`);
}

/** 音声認識が使えるブラウザを探す。Chromeを優先し、無ければEdgeを使う */
function findBrowser() {
  if (process.env.BROWSER_PATH) return process.env.BROWSER_PATH;
  const roots = {
    darwin: ["/Applications", path.join(homedir(), "Applications")],
    win32: [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA],
    linux: ["/usr/bin", "/opt/google/chrome", "/snap/bin"],
  }[process.platform] ?? [];
  const names = {
    darwin: ["Google Chrome.app", "Microsoft Edge.app"],
    win32: ["Google\\Chrome\\Application\\chrome.exe", "Microsoft\\Edge\\Application\\msedge.exe"],
    linux: ["google-chrome", "google-chrome-stable", "microsoft-edge"],
  }[process.platform] ?? [];
  return names.flatMap((n) => roots.filter(Boolean).map((r) => path.join(r, n))).find((p) => existsSync(p));
}

function openWindow(browser) {
  const args = [
    `--app=http://localhost:${PORT}/`,
    // 普段のブラウザと分けた専用の窓にする。マイクの許可もここに残り、2回目からは聞かれない
    `--user-data-dir=${path.join(CACHE, "browser")}`,
    "--no-first-run",
    "--no-default-browser-check",
    // クリックが無くても返事を読み上げられるようにする
    "--autoplay-policy=no-user-gesture-required",
    "--window-size=1440,900",
  ];
  // macOSでは、直接起動するとマイクの許可が呼び出し元のアプリに求められるため open を通す
  const [command, commandArgs] = browser.endsWith(".app") ? ["open", ["-na", browser, "--args", ...args]] : [browser, args];
  return new Promise((resolve) => {
    const child = spawn(command, commandArgs, { detached: true, stdio: "ignore" });
    child.once("error", (err) => fail(`ブラウザを開けませんでした。${err.message}`));
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

const args = process.argv.slice(2);
let server = await health();

if (args[0] === "--stop") {
  if (server?.launched) await stop(server);
  console.log(server?.launched ? "サーバーを止めました。" : "この方法で起動したサーバーは動いていません。");
  process.exit(0);
}

const browser = findBrowser();
if (!browser) fail("ChromeもEdgeも見つかりません。音声認識に必要なので、Chromeを入れてください。");

// 前回のサーバーは古いコードや .env のままなので入れ替える。自分で npm run dev したものには触らない
if (server?.launched) {
  await stop(server);
  server = undefined;
}
if (!server) {
  prepare();
  await startServer();
}

const text = args.join(" ");
const res = await fetch(`${API}/handoff`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ text }),
});
if (!res.ok) fail(`最初の一言を渡せませんでした（HTTP ${res.status}）。`);
await openWindow(browser);

console.log(text ? `アプリを開きました。「${text}」で探し始めます。` : "アプリを開きました。そのまま話しかけてください。");
if (!process.env.ANTHROPIC_API_KEY) {
  console.log(`注意: ANTHROPIC_API_KEY が空です。${ENV} に書いて、もう一度起動してください。`);
}
