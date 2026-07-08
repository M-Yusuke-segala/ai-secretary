/**
 * server.js — メインサーバー
 *
 * GET /health をUptimeRobotが5分おきに叩くことで
 * Render.com無料プランのスリープ（15分無通信でスリープ）を防止する。
 */
require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');

const { dispatch } = require('./dispatcher');
const { LineClient } = require('./line');
const logger = require('./lib/logger');

const app = express();
const startTime = Date.now();
const PORT = process.env.PORT || 3000;
const ENV = process.env.NODE_ENV || 'development';

const lineClient = new LineClient();

// LINE Webhookは生のbodyが必要なため先にraw bodyを保存
app.use('/webhook', express.raw({ type: 'application/json' }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ============================================================
// POST /webhook — LINE Webhook受信
// ============================================================
app.post('/webhook', async (req, res) => {
  const signature = req.headers['x-line-signature'];
  const body = req.body;

  // 署名検証
  if (!lineClient.verifySignature(body, signature)) {
    logger.warn('server', '署名検証失敗');
    return res.status(400).json({ error: 'invalid signature' });
  }

  // 即200を返す（LINE仕様: 処理を待たない）
  res.status(200).send('OK');

  // 非同期で処理
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    for (const event of parsed.events || []) {
      if (event.type === 'message' && event.message.type === 'text' && event.source.type === 'user') {
        const userId = event.source.userId;
        const userMessage = event.message.text;
        const replyToken = event.replyToken;
        dispatch(userId, userMessage, replyToken).catch(err => {
          logger.error('server', 'dispatch error', { error: err.message });
        });
      }
    }
  } catch (err) {
    logger.error('server', 'webhook parse error', { error: err.message });
  }
});

// ============================================================
// 死活監視（dead-man's switch）
//
// GitHub Actionsのブリーフィングは成功時に POST /heartbeat/briefing を叩く。
// ハートビートが26時間途絶えたら、LINEで警告をプッシュする。
// GitHubは60日間コミットがないリポジトリのscheduleを自動無効化するため、
// 「ブリーフィングが黙って止まる」事故をここで検知する。
//
// 有効化: Render側に HEARTBEAT_TOKEN、GitHub Secretsに
// HEARTBEAT_URL（https://<app>.onrender.com/heartbeat/briefing）と
// HEARTBEAT_TOKEN（同じ値）を設定する。
// HEARTBEAT_TOKEN 未設定時はこの監視は無効（誤警報防止）。
// ============================================================
const HEARTBEAT_STALE_MS = 26 * 60 * 60 * 1000; // 朝+夜の2回/日 → 26時間無音で異常
const HEARTBEAT_WARN_INTERVAL_MS = 24 * 60 * 60 * 1000; // 警告は1日1回まで
const heartbeat = {
  enabled: !!process.env.HEARTBEAT_TOKEN,
  lastSeenAt: Date.now(), // サーバー起動時点から計測開始（再起動直後の誤警報防止）
  lastWarnedAt: 0,
};

app.post('/heartbeat/briefing', (req, res) => {
  if (!heartbeat.enabled) {
    return res.status(503).json({ error: 'HEARTBEAT_TOKEN未設定のため無効です' });
  }
  if (req.headers.authorization !== `Bearer ${process.env.HEARTBEAT_TOKEN}`) {
    logger.warn('server', 'heartbeat: 認証失敗');
    return res.status(401).json({ error: 'unauthorized' });
  }
  heartbeat.lastSeenAt = Date.now();
  heartbeat.lastWarnedAt = 0;
  logger.info('server', 'ブリーフィングのハートビートを受信');
  res.status(200).json({ ok: true });
});

function checkHeartbeat() {
  if (!heartbeat.enabled) return;
  const silentMs = Date.now() - heartbeat.lastSeenAt;
  if (silentMs < HEARTBEAT_STALE_MS) return;
  if (Date.now() - heartbeat.lastWarnedAt < HEARTBEAT_WARN_INTERVAL_MS) return;
  heartbeat.lastWarnedAt = Date.now();

  const silentHours = Math.floor(silentMs / 3600000);
  logger.error('server', `ブリーフィングのハートビートが${silentHours}時間途絶えています`);
  lineClient.pushMessage(
    `🚨 死活監視アラート\n\n` +
    `ブリーフィングの成功報告が${silentHours}時間届いていません。\n` +
    `GitHub Actionsのスケジュールが停止している可能性があります。\n\n` +
    `確認手順:\n` +
    `1. GitHubリポジトリの Actions タブを開く\n` +
    `2. 無効化の警告バナーがあれば「Enable workflow」を押す\n` +
    `（60日間コミットがないとGitHubがscheduleを自動停止します）\n` +
    `3. 直近の実行ログに失敗があれば内容を確認`
  ).catch(err => logger.error('server', '死活監視アラートの送信に失敗', { error: err.message }));
}

// ============================================================
// GET /health — UptimeRobot用ヘルスチェック
// ※ このエンドポイントをUptimeRobotが5分おきに叩くことで、
//   Render無料プランのスリープを防止する仕組みになっている。
//   同時にブリーフィングの死活監視チェックもここで駆動する。
// ============================================================
app.get('/health', (req, res) => {
  checkHeartbeat();
  res.status(200).json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime_seconds: Math.floor((Date.now() - startTime) / 1000),
    briefing_heartbeat: heartbeat.enabled
      ? { last_seen: new Date(heartbeat.lastSeenAt).toISOString() }
      : 'disabled',
    message: 'AI秘書 稼働中',
  });
});

// ============================================================
// GET /oauth/callback — Google OAuthコールバック
// ============================================================
app.get('/oauth/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).send('code がありません');

  try {
    const { google } = require('googleapis');
    const oauth2 = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      process.env.GOOGLE_REDIRECT_URI || `http://localhost:${PORT}/oauth/callback`
    );
    const { tokens } = await oauth2.getToken(code);
    const tokenPath = path.join(__dirname, '../tokens/google_token.json');
    fs.writeFileSync(tokenPath, JSON.stringify(tokens, null, 2));
    logger.info('server', 'トークン保存', { path: tokenPath });
    res.send('Google認証完了。ブラウザを閉じてください。');
  } catch (err) {
    logger.error('server', 'oauth error', { error: err.message });
    res.status(500).send('認証に失敗しました: ' + err.message);
  }
});

// ============================================================
// 起動チェック
// ============================================================
async function startupCheck() {
  const results = [];
  const required = [
    'LINE_CHANNEL_ACCESS_TOKEN', 'LINE_CHANNEL_SECRET',
    'LINE_USER_ID', 'ANTHROPIC_API_KEY'
  ];
  const optional = [
    'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
    'RENDER_GOOGLE_TOKEN_JSON'
  ];

  for (const key of required) {
    results.push({ name: key, ok: !!process.env[key], fatal: true,
      message: process.env[key] ? '✅' : '❌ 未設定（必須）' });
  }
  for (const key of optional) {
    results.push({ name: key, ok: !!process.env[key], fatal: false,
      message: process.env[key] ? '✅' : '⚠️  未設定（この機能は無効）' });
  }

  // Google token check
  const hasGoogleToken = !!process.env.RENDER_GOOGLE_TOKEN_JSON ||
    fs.existsSync(path.join(__dirname, '../tokens/google_token.json'));
  results.push({ name: 'Google Token', ok: hasGoogleToken, fatal: false,
    message: hasGoogleToken ? '✅' : '⚠️  Googleトークンなし（Calendar/Gmail/Tasks無効）' });

  console.log('\n=== AI秘書 起動チェック ===');
  for (const r of results) console.log(`${r.message} ${r.name}`);

  const fatalErrors = results.filter(r => !r.ok && r.fatal);
  if (fatalErrors.length > 0) {
    console.error('\n❌ 必須設定が不足しています:');
    fatalErrors.forEach(f => console.error(`   - ${f.name}`));
  }

  const disabled = results.filter(r => !r.ok && !r.fatal);
  if (disabled.length > 0) {
    console.warn('\n⚠️  無効化された機能:');
    disabled.forEach(d => console.warn(`   - ${d.name}`));
  }

  console.log('\nサーバーを起動します...\n');
  return { fatalErrors, disabledFeatures: disabled };
}

// ============================================================
// 起動
// ============================================================
app.listen(PORT, async () => {
  await startupCheck();
  logger.info('server', `AI秘書 起動 PORT:${PORT} ENV:${ENV}`);
});

module.exports = app;
