import type { AppEvent, Candidate } from "../../shared/types.ts";
import { City } from "./city.ts";
import { Hud, type Phase } from "./hud.ts";
import { canListen, Listener, Speaker } from "./voice.ts";

const hud = new Hud();
const city = new City(document.querySelector<HTMLCanvasElement>("#city")!, document.querySelector<SVGSVGElement>("#leaders")!);
const listener = new Listener();
const speaker = new Speaker();
const sessionId = crypto.randomUUID();
let request: AbortController | undefined;
let permissionHint: ReturnType<typeof setTimeout> | undefined;

const setPhase = (phase: Phase) => hud.setPhase(phase);

function interrupt(): void {
  clearTimeout(permissionHint);
  request?.abort();
  request = undefined;
  speaker.stop();
  listener.cancel();
  hud.activity("");
}

function listen(): void {
  if (!canListen) {
    hud.caption("このブラウザは音声認識に対応していません。Chromeで開くか、文字で入力してください。", "alarm");
    hud.input.focus();
    return;
  }
  interrupt();
  hud.startConversation();
  hud.caption("", "mine");
  // すぐに始まらないのは、ブラウザがマイクの許可を尋ねているとき
  permissionHint = setTimeout(() => hud.caption("マイクの許可を求められたら、許可してください", "mine"), 800);
  setPhase("listening");
  listener.start({
    onStart: () => {
      clearTimeout(permissionHint);
      hud.caption("聞いています", "mine");
    },
    onInterim: (text) => hud.caption(text, "mine"),
    onFinal: (text) => {
      clearTimeout(permissionHint);
      if (text) void say(text);
      else {
        hud.caption("", "mine");
        setPhase("idle");
      }
    },
    onError: (message) => {
      clearTimeout(permissionHint);
      hud.caption(message, "alarm");
      setPhase("idle");
    },
  });
}

function handle(event: AppEvent): void {
  switch (event.type) {
    case "ack":
      speaker.push(/[。！？!?]$/.test(event.text) ? event.text : `${event.text}。`);
      break;
    case "speech":
      setPhase("speaking");
      speaker.push(event.text);
      break;
    case "criteria":
      hud.setCriteria(event.criteria);
      break;
    case "area":
      city.flyToArea(event.location);
      break;
    case "searching":
      hud.activity(`「${event.query}」を検索しています`);
      break;
    case "search_result":
      hud.activity(`${event.count}件のページが見つかりました。内容を確かめています`);
      break;
    case "reading":
      hud.activity(`${URL.canParse(event.url) ? new URL(event.url).hostname : "掲載ページ"} の掲載内容を読んでいます`);
      break;
    case "candidates":
      hud.setCandidates(event.candidates);
      city.setCandidates(event.candidates, hud.rows);
      break;
    case "sources":
      hud.setSources(event.sources);
      break;
    case "error":
      speaker.stop();
      hud.caption(event.message, "alarm");
      break;
    case "done":
      break;
  }
}

async function say(text: string): Promise<void> {
  interrupt();
  hud.startConversation();
  hud.caption(text, "mine");
  hud.setSources([]);
  hud.activity("考えています");
  setPhase("thinking");
  speaker.muted = !hud.voiceOption.checked;
  speaker.begin();

  const mine = new AbortController();
  request = mine;
  let failed = false;
  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, text }),
      signal: mine.signal,
    });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let rest = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const lines = (rest + value).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const event = JSON.parse(line) as AppEvent;
        if (event.type === "error") failed = true;
        handle(event);
      }
    }
  } catch {
    if (mine.signal.aborted) return;
    failed = true;
    handle({ type: "error", message: "サーバーとの通信が切れました。サーバーが動いているか確かめて、もう一度話しかけてください。" });
  }
  if (request !== mine) return;
  request = undefined;
  hud.activity("");
  if (failed) setPhase("idle");
  else speaker.end();
}

speaker.onSentence = (text) => hud.caption(text);
speaker.onIdle = () => {
  if (hud.continueOption.checked && hud.voiceOption.checked && canListen) listen();
  else setPhase("idle");
};

hud.mic.onclick = () => (listener.listening ? listener.finish() : listen());
hud.form.onsubmit = (e) => {
  e.preventDefault();
  const text = hud.input.value.trim();
  if (!text) return;
  hud.input.value = "";
  void say(text);
};
city.onBuilding = (c, facts) => hud.setBuilding(c, facts);
hud.onSelect = (c: Candidate) => city.flyToCandidate(c);
hud.setExamples(
  ["恵比寿で8000万円までの中古マンション、2LDK以上", "世田谷区の駅近で、1億円までの新築戸建て"],
  (text) => void say(text),
);
setPhase("idle");
void city.start().catch((err: unknown) => {
  console.error(err);
  hud.activity("3Dの建物を読み込めませんでした。物件探しはこのまま使えます。");
});

/** scripts/launch.mjs から開かれたときは、受け取った一言で探し始める。一言が無ければ聞き取りから始める */
async function beginFromLaunch(): Promise<void> {
  const res = await fetch("/api/handoff/take", { method: "POST" });
  if (!res.ok) return;
  const { text } = (await res.json()) as { text: string | null };
  if (text === null) return;
  windows.postMessage("opened");
  if (text) await say(text);
  else listen();
}

// 前に開いた窓が残っていると両方が同時に聞き取るので、新しく起動した窓だけに会話を任せる
const windows = new BroadcastChannel("property-search");
windows.onmessage = () => {
  interrupt();
  setPhase("idle");
  hud.caption("新しい窓で会話を始めました。この窓は閉じてかまいません。", "mine");
  window.close();
};
void beginFromLaunch().catch((err: unknown) => console.error(err));
