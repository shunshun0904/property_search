# 東京住まい探し

声で「恵比寿で8000万円までの中古マンション、2LDK以上」のように話すと、Claudeがその場でWebを検索し、実在の売り物件を3Dの東京に示すWebアプリです。条件を足すと候補が外れていき、1件に決まるとカメラがその場所へ寄って、建物に明かりが灯ります。

対象は、東京23区で購入する住居です。

## 使い方

Node.js 22以上と、マイクが使えるChromeを用意してください。

```bash
npm install
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
npm run dev
```

APIキーを使う場合は、`.env.example` を `.env` という名前でコピーし、`ANTHROPIC_API_KEY` に書きます。起動したら、Chromeで http://localhost:5173 を開き、「話す」を押して条件を話してください。

- 返事を読み終えると、自動でまた聞き取りを始めます。
- 返事の途中でも、ボタンを押せば止めて話せます。
- マイクが使えないときは、文字でも伝えられます。

## 物件の情報の扱い

- 画面に出るのは、出典のURLが、その会話でClaudeが実際に検索または閲覧したページと一致した物件だけです。一致しない物件はサーバーが弾きます。
- 価格を掲載ページの本文で確認できたかどうかを、特定した物件の画面に表示します。間取りや面積などは、Claudeがページから読み取った値で、機械的な照合はしていません。
- 住所が号まで分かる物件だけ、最も近い建物を灯します。番地まで、または町丁目までの物件は、円でおおよその範囲を示します。
- 掲載が終わっていることもあります。必ず掲載ページで確かめてください。
- 掲載サイトの利用規約は、サイトごとに違います。個人の住まい探しを越えて使う場合は、各サイトの規約を確かめてください。

## 外部に送られるもの

- 音声: Chromeの音声認識は、音声をブラウザ提供元のサーバーへ送って文字にします。
- 話した内容: 文字になった発言をClaude APIへ送ります。標準のモデル Claude Opus 5.6 では、データが30日間保持されます。
- 住所: 国土地理院の住所検索へ送り、位置を調べます。

サーバーは、このPCからの接続だけを受け付けます。Claude APIとWeb検索の利用料がかかります。

## 構成

| 場所 | 役割 |
| --- | --- |
| `server/conversation.ts` | Claudeとの会話、割り込み、途中経過の送信 |
| `server/tools.ts`, `server/board.ts` | 条件と候補の更新、候補の検査 |
| `server/evidence.ts` | 検索・閲覧したページの記録と、出典の照合 |
| `server/geocode.ts` | 住所から位置を求め、どこまで特定できたかを判定 |
| `web/src/city.ts`, `buildings.ts`, `ground.ts` | 3Dの東京 |
| `web/src/voice.ts` | 音声認識と読み上げ |

`npm test` でテスト、`npm run typecheck` で型の検査、`npm run build` と `npm start` で本番用の起動ができます。

## データの出典

- 3D都市モデル: [国土交通省 PLATEAU](https://www.mlit.go.jp/plateau/)。配信は試験運用で、止まったりURLが変わったりすることがあります。
- 地図、標高、住所検索: [国土地理院](https://maps.gsi.go.jp/development/ichiran.html)
