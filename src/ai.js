require('dotenv').config();
const Anthropic = require('@anthropic-ai/sdk');
const logger = require('./lib/logger');

if (!process.env.ANTHROPIC_API_KEY) {
  logger.warn('ai', 'ANTHROPIC_API_KEY が未設定です。AI機能は利用できません。');
}

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = 'claude-sonnet-4-6';

function withTimeout(promise, ms, errorMsg) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(errorMsg)), ms))
  ]);
}

/**
 * messages.create の共通ラッパー（タイムアウト + リトライ付き）
 * agent.js / deal_screener.js から利用する。
 * @param {object} params  messages.create に渡すパラメータ（model省略時は既定モデル）
 */
async function createMessage(params, { timeoutMs = 60000, retries = 1 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await withTimeout(
        client.messages.create({ model: MODEL, ...params }),
        timeoutMs,
        `Claude APIタイムアウト（${Math.round(timeoutMs / 1000)}秒）`
      );
    } catch (err) {
      lastErr = err;
      const retriable = err?.status === 429 || err?.status >= 500 ||
        String(err.message).includes('タイムアウト');
      if (attempt < retries && retriable) {
        const waitMs = err?.status === 429 ? 20000 : 3000;
        logger.warn('ai', `Claude API失敗、${waitMs / 1000}秒後にリトライ`, { error: err.message });
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

async function generateReply(systemPrompt, userMessage) {
  const response = await createMessage({
    max_tokens: 1000,
    system: systemPrompt,
    messages: [{ role: 'user', content: userMessage }],
  }, { timeoutMs: 30000 });
  return response?.content?.[0]?.text?.trim() || '';
}

module.exports = { createMessage, generateReply, MODEL };
