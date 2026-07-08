/**
 * deal_screener.js — 物件ディールフロー・スクリーナー
 *
 * 健美家・LIFULL等から毎日大量に届く物件紹介メールを、従来は
 * EXCLUDE_REAL_ESTATE で「見ないように」していた。本モジュールは逆に
 * それらを全件読み、投資基準と照合して有望物件だけをLINEに届ける。
 *
 * - 直近24時間の物件メールを取得（件名・抜粋に価格/利回り/立地が含まれる）
 * - Claudeで構造化抽出 + 基準照合 + 重複統合
 * - 上位N件 + 見送り件数のダイジェストを生成
 *
 * 実行:
 *   node src/deal_screener.js          … スクリーニングしてLINEにプッシュ
 *   node src/deal_screener.js --dry    … LINEに送らず標準出力のみ
 *
 * 環境変数:
 *   SCREENER_CRITERIA … 投資基準（自由記述。未設定時は既定基準）
 *   SCREENER_TOP_N    … 紹介する最大件数（既定3）
 */
require('dotenv').config();
const ai = require('./ai');
const { GmailClient } = require('./gmail');
const { LineClient } = require('./line');
const { REAL_ESTATE_ONLY } = require('./lib/real_estate_filter');
const logger = require('./lib/logger');

const gmailClient = new GmailClient();

const MAX_EMAILS = 100;
const TOP_N = Math.min(parseInt(process.env.SCREENER_TOP_N || '3', 10) || 3, 5);

const DEFAULT_CRITERIA = `- 種別: 一棟アパート・一棟マンション（区分マンションは対象外）
- エリア: 東京・神奈川・埼玉・千葉（首都圏）
- 価格: 3,000万円〜1.5億円
- 表面利回り: 7%以上（築10年以内の築浅・新築は6%以上で可）
- 駅徒歩15分以内を優先。バス便・徒歩20分超は減点
- 木造・S造を優先`;

const NUM_CHARS = ['①', '②', '③', '④', '⑤'];

const REPORT_TOOL = {
  name: 'report_screening',
  description: '物件スクリーニングの結果を構造化して報告する',
  input_schema: {
    type: 'object',
    properties: {
      top: {
        type: 'array',
        description: `基準に合う（または理由付きで注目に値する）物件。スコア順に最大${TOP_N}件。該当なしなら空配列`,
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '物件の短い要約（例: 中野区・一棟アパート）' },
            price: { type: 'string', description: '例: 9,300万円' },
            yield: { type: 'string', description: '例: 表面7.5%' },
            location: { type: 'string', description: '沿線・駅・徒歩分数' },
            built: { type: 'string', description: '築年・構造・戸数（わかる範囲で）' },
            reason: { type: 'string', description: '推す理由を1文で' },
          },
          required: ['title', 'price', 'yield', 'location', 'reason'],
        },
      },
      rejected_count: { type: 'integer', description: '見送った物件数（重複統合後）' },
      rejected_summary: { type: 'string', description: '見送り物件の傾向を1〜2文で（例: 大半が利回り6%未満または千葉の駅遠物件）' },
    },
    required: ['top', 'rejected_count', 'rejected_summary'],
  },
};

const SYSTEM_PROMPT = `あなたは不動産投資のアナリストです。物件紹介メールの一覧を投資基準と照合し、report_screening ツールで結果を報告してください。

ルール:
- 同一物件が複数メールに登場する場合（同じ住所・価格・駅）は1件に統合する
- 件名・抜粋から価格/利回り/立地/築年/構造を読み取る。情報が欠けていても件名から推定できる範囲で評価する
- 基準に完全合致しなくても、利回りが突出している・新築で基準にわずかに届かない等の「検討価値がある」物件は reason にその旨を書いて top に含めてよい
- top はスコア順（有望な順）
- 判断できないほど情報が乏しい物件は見送りに数える`;

// メール一覧をClaudeに渡すテキストへ整形
function buildListingsText(emails) {
  return emails.map((e, i) => {
    const from = (e.from || '').replace(/<.*>/, '').trim();
    return `[${i + 1}] 件名: ${e.subject}\n差出人: ${from}\n抜粋: ${(e.snippet || '').slice(0, 300)}`;
  }).join('\n\n');
}

function formatDigest(report, totalCount) {
  const lines = [`🏠 本日の物件スクリーニング（対象${totalCount}通）`, '━━━━━━━━━━'];

  if (!report.top || report.top.length === 0) {
    lines.push('本日は基準に合う物件はありませんでした。');
  } else {
    report.top.slice(0, TOP_N).forEach((p, i) => {
      lines.push(`${NUM_CHARS[i] || `${i + 1}.`} ${p.title}`);
      lines.push(`💰 ${p.price} / ${p.yield}`);
      lines.push(`📍 ${p.location}`);
      if (p.built) lines.push(`🏗 ${p.built}`);
      lines.push(`→ ${p.reason}`);
      lines.push('');
    });
    while (lines[lines.length - 1] === '') lines.pop();
  }

  lines.push('━━━━━━━━━━');
  lines.push(`見送り: ${report.rejected_count}件`);
  if (report.rejected_summary) lines.push(report.rejected_summary);
  lines.push('※詳細はGmailで元メールをご確認ください');
  return lines.join('\n');
}

/**
 * スクリーニング本体。ダイジェスト文字列を返す（LINE送信はしない）。
 * agent.js の run_deal_screener ツールからも呼ばれる。
 */
async function screen() {
  const emails = await gmailClient.listUnread(MAX_EMAILS, `newer_than:1d ${REAL_ESTATE_ONLY}`);
  logger.info('screener', `物件メール取得: ${emails.length}件`);

  if (emails.length === 0) {
    return '🏠 本日の物件スクリーニング\n直近24時間に物件紹介メールはありませんでした。';
  }

  const criteria = (process.env.SCREENER_CRITERIA || '').trim() || DEFAULT_CRITERIA;
  const response = await ai.createMessage({
    max_tokens: 3000,
    system: SYSTEM_PROMPT,
    tools: [REPORT_TOOL],
    tool_choice: { type: 'tool', name: 'report_screening' },
    messages: [{
      role: 'user',
      content: `## 投資基準\n${criteria}\n\n## 物件メール一覧（直近24時間・${emails.length}通）\n\n${buildListingsText(emails)}`,
    }],
  }, { timeoutMs: 120000, retries: 1 });

  const toolUse = (response.content || []).find(b => b.type === 'tool_use');
  if (!toolUse) throw new Error('スクリーニング結果の構造化出力が得られませんでした');

  return formatDigest(toolUse.input, emails.length);
}

// ── GitHub Actions / 単体実行エントリーポイント ──
async function run() {
  const digest = await screen();
  if (process.argv.includes('--dry')) {
    console.log(digest);
    return;
  }
  const lineClient = new LineClient();
  await lineClient.pushMessage(digest);
  console.log('[screener] 送信完了');
}

if (require.main === module) {
  run().catch(err => {
    console.error('[screener] 失敗:', err.message);
    process.exit(1);
  });
}

module.exports = { screen };
