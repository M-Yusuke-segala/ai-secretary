/**
 * dispatcher.js — LINEメッセージの受け口
 *
 * 意図解釈・ルーティング・返信文生成はすべて agent.js（Claudeのtool use）に
 * 委譲する。ここの責務はセッション管理・連打防止・LINEへの返信のみ。
 *
 * 旧実装（正規表現ルーティング約1,300行）は誤ルーティングバグの温床だったため
 * 全面的に置き換えた。旧コードはgit履歴を参照。
 */
require('dotenv').config();
const agent = require('./agent');
const { LineClient } = require('./line');
const logger = require('./lib/logger');

const lineClient = new LineClient();

const sessions = new Map();                 // userId -> { history: [], updatedAt }
const processingUsers = new Map();          // userId -> timestamp（連打防止）
const DEBOUNCE_MS = 3000;
const SESSION_TTL_MS = 30 * 60 * 1000;      // 30分無操作で会話文脈をリセット

function getSession(userId) {
  const now = Date.now();
  let session = sessions.get(userId);
  if (!session || now - session.updatedAt > SESSION_TTL_MS) {
    session = { history: [], updatedAt: now };
    sessions.set(userId, session);
  }
  session.updatedAt = now;
  return session;
}

async function dispatch(userId, userMessage, replyToken) {
  // 連打防止（3秒デバウンス）
  const lastProcess = processingUsers.get(userId);
  if (lastProcess && Date.now() - lastProcess < DEBOUNCE_MS) {
    await lineClient.replyMessage(replyToken, '処理中です、少々お待ちください ⏳');
    return;
  }
  processingUsers.set(userId, Date.now());

  const session = getSession(userId);

  try {
    const replyText = await agent.runTurn(session, userMessage);
    await lineClient.replyMessage(replyToken, replyText);
  } catch (e) {
    logger.error('dispatcher', 'agent実行エラー', { error: e.message });
    const friendly = String(e.message).includes('タイムアウト')
      ? '応答に時間がかかっています。少し待ってからもう一度お試しください。'
      : 'すみません、エラーが発生しました。少し時間をおいてお試しください。';
    await lineClient.replyMessage(replyToken, friendly).catch(() => {});
  }
}

module.exports = { dispatch };
