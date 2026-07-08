# AI秘書システム
## 概要
LINEで話しかけるとGoogle Calendar・Gmail・TODOを操作するAI秘書。
毎朝8時に自動サマリーをLINEプッシュ通知。

## インフラ（完全無料）
- Render.com: Webhook受信・LINE返信サーバー（無料プラン）
- GitHub Actions: 朝8時の自動通知
- UptimeRobot: /health を5分おきに叩いてRenderスリープを防止

## アーキテクチャ
- src/server.js        : LINE WebhookのExpressサーバー。GET /health がUptimeRobot用、POST /heartbeat/briefing が死活監視用
- src/dispatcher.js    : セッション管理・連打防止のみの薄いレイヤー。処理はagent.jsへ委譲
- src/agent.js         : Claudeのtool useループ。意図解釈・ツール実行・返信生成を一手に担う
- src/calendar.js      : Google Calendar APIラッパー
- src/gmail.js         : Gmail APIラッパー
- src/todo.js          : Google Tasks APIラッパー
- src/line.js          : LINE Messaging APIラッパー
- src/briefing.js      : 朝のサマリー生成（node src/briefing.js で単体実行可能）
- src/deal_screener.js : 物件紹介メールのAI審査（node src/deal_screener.js --dry で単体実行可能）
- src/ai.js            : Claude APIクライアント（createMessage共通ラッパー）
- src/lib/real_estate_filter.js : 物件メール判定のGmailクエリを一元管理

## 設計ルール
- 意図解釈に正規表現ルーティングを追加しない（過去に誤ルーティングバグを量産した）。
  振る舞いを変えたいときは agent.js のシステムプロンプトかツール定義を変更する
- 破壊的操作（予定の削除・変更、メール送信、TODO削除）は executeTool 内の
  requireConfirmed ガード（confirmed:true 必須）を必ず通すこと

## Googleトークンの読み込み方法
ローカル: tokens/google_token.json から読む
Render上: 環境変数 RENDER_GOOGLE_TOKEN_JSON（JSON文字列）から読む
→ calendar.js と gmail.js の両方でこの切り替えを実装すること

## 秘書のキャラクター
- 口調: 丁寧だが簡潔
- 返信: 日本語。長い場合は箇条書き
- Gmailは下書き保存→確認→送信の順（勝手に送らない）
- 予定削除・メール送信は必ず確認を取る
