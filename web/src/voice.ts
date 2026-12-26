/** ブラウザの音声認識と読み上げ。Web Speech APIの型はDOMの型定義に無い部分だけ補う */
interface RecognitionResultEvent {
  resultIndex: number;
  results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
}
interface Recognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onstart: (() => void) | null;
  onresult: ((e: RecognitionResultEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionClass = new () => Recognition;

const RecognitionImpl = (window as unknown as Record<string, RecognitionClass | undefined>)[
  "SpeechRecognition" in window ? "SpeechRecognition" : "webkitSpeechRecognition"
];

export const canListen = RecognitionImpl !== undefined;

const LISTEN_ERRORS: Record<string, string> = {
  "not-allowed": "マイクが許可されていません。ブラウザの設定で、このページのマイクを許可してください。",
  "service-not-allowed": "このブラウザでは音声認識が使えません。Chromeで開くか、文字で入力してください。",
  "audio-capture": "マイクが見つかりません。接続を確かめてください。",
  network: "音声認識のサーバーにつながりません。ネットワークを確かめてください。",
};

export interface ListenHandlers {
  /** マイクが許可され、聞き取りが始まった */
  onStart(): void;
  onInterim(text: string): void;
  /** 聞き取りが終わった。何も聞こえなければ空文字 */
  onFinal(text: string): void;
  onError(message: string): void;
}

export class Listener {
  private current: Recognition | undefined;

  get listening(): boolean {
    return this.current !== undefined;
  }

  start(h: ListenHandlers): void {
    if (!RecognitionImpl || this.current) return;
    const rec = new RecognitionImpl();
    rec.lang = "ja-JP";
    rec.interimResults = true;
    rec.continuous = false;
    let heard = "";
    let failed = false;
    rec.onstart = () => h.onStart();
    rec.onresult = (e) => {
      heard = Array.from(e.results, (r) => r[0]?.transcript ?? "").join("");
      h.onInterim(heard);
    };
    rec.onerror = (e) => {
      const message = LISTEN_ERRORS[e.error];
      if (message) {
        failed = true;
        h.onError(message);
      }
    };
    rec.onend = () => {
      if (this.current !== rec) return;
      this.current = undefined;
      if (!failed) h.onFinal(heard.trim());
    };
    this.current = rec;
    rec.start();
  }

  /** 話し終わりとして、ここまで聞いた内容を確定する */
  finish(): void {
    this.current?.stop();
  }

  cancel(): void {
    const rec = this.current;
    this.current = undefined;
    rec?.abort();
  }
}

/** 流れてくる文章を文ごとに区切り、届いた順に読み上げる */
export class Speaker {
  private buffer = "";
  private queued = 0;
  private closed = true;
  private generation = 0;
  private silentText = "";
  private voice: SpeechSynthesisVoice | undefined;
  muted = false;
  onSentence: (text: string) => void = () => {};
  onIdle: () => void = () => {};

  constructor() {
    if (!("speechSynthesis" in window)) return;
    const pick = () => {
      const ja = speechSynthesis.getVoices().filter((v) => v.lang.replace("_", "-").startsWith("ja"));
      this.voice = ja.find((v) => /Natural|Google|Premium|Enhanced/.test(v.name)) ?? ja[0];
    };
    pick();
    speechSynthesis.addEventListener("voiceschanged", pick);
  }

  begin(): void {
    this.stop();
    this.closed = false;
  }

  push(delta: string): void {
    this.buffer += delta;
    const parts = this.buffer.split(/(?<=[。！？!?\n])/);
    this.buffer = /[。！？!?\n]$/.test(this.buffer) ? "" : (parts.pop() ?? "");
    for (const p of parts) this.speak(p);
  }

  /** 文章がこれ以上来ないことを伝える。残りを読み終えると onIdle が呼ばれる */
  end(): void {
    if (this.buffer) this.speak(this.buffer);
    this.buffer = "";
    this.closed = true;
    this.checkIdle();
  }

  stop(): void {
    this.generation++;
    this.buffer = "";
    this.silentText = "";
    this.queued = 0;
    this.closed = true;
    if ("speechSynthesis" in window) speechSynthesis.cancel();
  }

  private speak(raw: string): void {
    const text = raw.replace(/https?:\/\/\S+/g, "").replace(/[*_#`>|]/g, "").trim();
    if (!text) return;
    // 声が1つも無い環境では読み上げの終わりが通知されず、会話が止まるので字幕だけにする
    if (this.muted || !("speechSynthesis" in window) || speechSynthesis.getVoices().length === 0) {
      // 読み上げない場合は、返事の全文を字幕に残す
      this.silentText += text;
      this.onSentence(this.silentText);
      return;
    }
    const generation = this.generation;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "ja-JP";
    u.rate = 1.1;
    if (this.voice) u.voice = this.voice;
    let shown = false;
    const show = () => {
      if (generation === this.generation && !shown) this.onSentence(text);
      shown = true;
    };
    u.onstart = show;
    const finished = () => {
      if (generation !== this.generation) return;
      this.queued--;
      this.checkIdle();
    };
    u.onend = finished;
    // 声を出せなかった文も、字幕では伝える
    u.onerror = () => {
      show();
      finished();
    };
    this.queued++;
    speechSynthesis.speak(u);
  }

  private checkIdle(): void {
    if (this.closed && this.queued === 0) this.onIdle();
  }
}
