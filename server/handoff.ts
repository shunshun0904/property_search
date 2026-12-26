/** 起動時に受け取った最初の一言を、開いた画面へ1度だけ渡す */
export class Handoff {
  private waiting: { text: string; at: number } | undefined;
  private readonly maxAgeMs: number;

  /** 画面が開かなかったときの一言が、後で開いた画面から勝手に送られないように期限を設ける */
  constructor(maxAgeMs = 2 * 60 * 1000) {
    this.maxAgeMs = maxAgeMs;
  }

  leave(text: string, now = Date.now()): void {
    this.waiting = { text: text.trim(), at: now };
  }

  /** 起動スクリプトから開かれていなければ null。条件なしで起動されたときは空文字 */
  take(now = Date.now()): string | null {
    const waiting = this.waiting;
    this.waiting = undefined;
    return waiting && now - waiting.at <= this.maxAgeMs ? waiting.text : null;
  }
}
