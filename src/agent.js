/**
 * agent.js — Claudeネイティブのツール呼び出しループ
 *
 * 旧dispatcher.jsは「Claudeで意図分類 → 正規表現の前処理・後処理でルーティング」
 * という構造で、正規表現の層が誤ルーティングバグを量産していた。
 * このモジュールはClaudeのtool useに全面移行し、意図解釈・パラメータ抽出・
 * 返信文生成をモデルに一本化する。コード側の責務は
 *   1. ツールの実装（Calendar/Gmail/Tasksの実処理）
 *   2. 破壊的操作のサーバー側ガード（confirmed:true必須）
 *   3. 会話履歴の管理
 * のみ。
 */
require('dotenv').config();
const ai = require('./ai');
const { GoogleCalendarClient } = require('./calendar');
const { GmailClient } = require('./gmail');
const todo = require('./todo');
const briefing = require('./briefing');
const { LineClient } = require('./line');
const { EXCLUDE_REAL_ESTATE } = require('./lib/real_estate_filter');
const logger = require('./lib/logger');

const calendarClient = new GoogleCalendarClient();
const gmailClient = new GmailClient();
const lineClient = new LineClient();

const MAX_ITERATIONS = 8;          // 1ターンあたりのツール呼び出しループ上限
const MAX_HISTORY_MESSAGES = 6;    // 会話履歴は直近3往復まで
const MAX_HISTORY_CHARS = 4000;    // 履歴1メッセージあたりの文字数上限
const MAX_TOOL_RESULT_CHARS = 6000;

const WEEKDAY_JA = ['日', '月', '火', '水', '木', '金', '土'];

function jstNow() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tokyo' }));
}
function padZ(n) { return String(n).padStart(2, '0'); }
function toJstIso(d) {
  return `${d.getFullYear()}-${padZ(d.getMonth() + 1)}-${padZ(d.getDate())}T${padZ(d.getHours())}:${padZ(d.getMinutes())}:00+09:00`;
}
// ISO日時に時間を加算し、JST表記のISO文字列で返す（サーバーのタイムゾーンに依存しない）
function addHoursJstIso(isoStart, hours) {
  const ms = new Date(isoStart).getTime() + hours * 3600 * 1000;
  const d = new Date(ms + 9 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${padZ(d.getUTCMonth() + 1)}-${padZ(d.getUTCDate())}T${padZ(d.getUTCHours())}:${padZ(d.getUTCMinutes())}:00+09:00`;
}

// ────────────────────────────────────────────────────────────
// ツール定義
// ────────────────────────────────────────────────────────────
const TOOLS = [
  {
    name: 'get_calendar_events',
    description: '指定日から range_days 日分の予定を取得する',
    input_schema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: '開始日 YYYY-MM-DD' },
        range_days: { type: 'integer', description: '取得日数（既定1、最大31）' },
      },
      required: ['date'],
    },
  },
  {
    name: 'search_calendar_events',
    description: 'キーワードで予定を検索する（変更・削除の対象特定に使う）。dateを省略すると1週間前から30日間を検索する',
    input_schema: {
      type: 'object',
      properties: {
        keyword: { type: 'string' },
        date: { type: 'string', description: 'YYYY-MM-DD（この日だけを検索。省略可）' },
      },
      required: ['keyword'],
    },
  },
  {
    name: 'add_calendar_event',
    description: '予定を追加する。force未指定の場合、時間帯が重複する既存予定があると追加せず conflicts を返す。その場合は重複をユーザーに伝えて確認し、承認されたら force:true で再実行する',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        start: { type: 'string', description: 'YYYY-MM-DDTHH:mm:ss+09:00' },
        end: { type: 'string', description: '省略時は start + 1時間' },
        description: { type: 'string' },
        location: { type: 'string', description: '場所またはZoom等のURL' },
        force: { type: 'boolean', description: '重複があっても追加する' },
      },
      required: ['title', 'start'],
    },
  },
  {
    name: 'add_recurring_calendar_event',
    description: '繰り返し予定（毎月第2金曜など）を追加する',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        rrule: { type: 'string', description: '例: FREQ=MONTHLY;BYDAY=2FR（毎月第2金曜）、FREQ=WEEKLY;BYDAY=MO' },
        start_date: { type: 'string', description: '初回実施日 YYYY-MM-DD（rruleと整合する日にすること）' },
        start_time: { type: 'string', description: 'HH:mm（既定 09:00）' },
        end_time: { type: 'string', description: 'HH:mm（既定 09:30）' },
        description: { type: 'string' },
      },
      required: ['title', 'rrule', 'start_date'],
    },
  },
  {
    name: 'update_calendar_event',
    description: '予定を変更する。破壊的操作: 必ず変更内容をユーザーに提示して承認を得てから confirmed:true で呼ぶこと',
    input_schema: {
      type: 'object',
      properties: {
        event_id: { type: 'string', description: 'search_calendar_events 等で取得したID' },
        new_title: { type: 'string' },
        new_start: { type: 'string', description: 'YYYY-MM-DDTHH:mm:ss+09:00' },
        new_end: { type: 'string', description: 'new_start を変更する場合は必ず指定する。時間指定がなければ検索結果の元のstart/endから予定の長さを維持して計算する' },
        confirmed: { type: 'boolean', description: 'ユーザーが直前の発話で承認した場合のみ true' },
      },
      required: ['event_id', 'confirmed'],
    },
  },
  {
    name: 'delete_calendar_event',
    description: '予定を削除する。破壊的操作: 必ず対象をユーザーに提示して承認を得てから confirmed:true で呼ぶこと',
    input_schema: {
      type: 'object',
      properties: {
        event_id: { type: 'string' },
        confirmed: { type: 'boolean', description: 'ユーザーが直前の発話で承認した場合のみ true' },
      },
      required: ['event_id', 'confirmed'],
    },
  },
  {
    name: 'list_emails',
    description: 'メールを検索して一覧を返す。既定は受信トレイの未読。物件紹介メールは自動除外される（include_real_estate:true で含める）',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Gmail検索クエリ（既定 "in:inbox is:unread"。例 "from:田中 in:inbox"）' },
        max: { type: 'integer', description: '最大件数（既定5、最大10）' },
        include_real_estate: { type: 'boolean' },
      },
    },
  },
  {
    name: 'read_email',
    description: 'メール本文を読む（返信下書きの作成前に必ず読むこと）',
    input_schema: {
      type: 'object',
      properties: { message_id: { type: 'string' } },
      required: ['message_id'],
    },
  },
  {
    name: 'create_email_draft',
    description: 'メールの下書きを作成する（送信はしない）。本文はあなたが日本語で簡潔・丁寧に書く。署名は不要。作成後は宛先・件名・本文プレビューをユーザーに提示して、送信してよいか確認を取ること',
    input_schema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '宛先メールアドレス' },
        subject: { type: 'string' },
        body: { type: 'string', description: 'メール本文（完成形）' },
        reply_to_message_id: { type: 'string', description: '返信の場合は元メールのID（スレッドが繋がる）' },
      },
      required: ['to', 'subject', 'body'],
    },
  },
  {
    name: 'send_email_draft',
    description: '下書きを送信する。破壊的操作: 必ずプレビューをユーザーに提示して承認を得てから confirmed:true で呼ぶこと',
    input_schema: {
      type: 'object',
      properties: {
        draft_id: { type: 'string' },
        confirmed: { type: 'boolean', description: 'ユーザーが直前の発話で承認した場合のみ true' },
      },
      required: ['draft_id', 'confirmed'],
    },
  },
  {
    name: 'archive_email',
    description: 'メールをアーカイブする（受信トレイから外す）',
    input_schema: {
      type: 'object',
      properties: { message_id: { type: 'string' } },
      required: ['message_id'],
    },
  },
  {
    name: 'add_todo',
    description: 'TODOを追加する。複数追加するときはこのツールを複数回呼ぶ',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        due_date: { type: 'string', description: '期限 YYYY-MM-DD（なければ省略）' },
        priority: { type: 'string', enum: ['high', 'normal', 'low'] },
      },
      required: ['title'],
    },
  },
  {
    name: 'list_todos',
    description: 'TODO一覧を取得する',
    input_schema: {
      type: 'object',
      properties: {
        filter: { type: 'string', enum: ['pending', 'today', 'completed'], description: '既定 pending' },
      },
    },
  },
  {
    name: 'complete_todo',
    description: 'TODOを完了にする（task_idは list_todos で取得）',
    input_schema: {
      type: 'object',
      properties: { task_id: { type: 'string' } },
      required: ['task_id'],
    },
  },
  {
    name: 'delete_todo',
    description: 'TODOを削除する。破壊的操作: 必ず対象をユーザーに提示して承認を得てから confirmed:true で呼ぶこと。複数削除は1件ずつ呼ぶ',
    input_schema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        confirmed: { type: 'boolean', description: 'ユーザーが直前の発話で承認した場合のみ true' },
      },
      required: ['task_id', 'confirmed'],
    },
  },
  {
    name: 'add_todo_note',
    description: 'タイトルのキーワードでTODOを探してメモを追記する',
    input_schema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: 'TODOタイトルの一部' },
        note: { type: 'string' },
      },
      required: ['keyword', 'note'],
    },
  },
  {
    name: 'send_briefing',
    description: '朝/夜のブリーフィング一式（予定・メール・TODO）を生成してLINEにプッシュ送信する。実行後は送信した旨を短く伝えるだけでよい',
    input_schema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['morning', 'evening'], description: '既定 morning' },
      },
    },
  },
  {
    name: 'run_deal_screener',
    description: '直近24時間の物件紹介メール（健美家・LIFULL等）をAIで審査し、投資基準に合う物件のダイジェストを返す。返ってきた digest はそのまま返信に使ってよい',
    input_schema: { type: 'object', properties: {} },
  },
];

// ────────────────────────────────────────────────────────────
// ツール実装
// ────────────────────────────────────────────────────────────

// 破壊的操作のサーバー側ガード。プロンプト指示が破られても実行させない。
function requireConfirmed(input) {
  if (input.confirmed === true) return null;
  return {
    error: 'confirmed が true ではないため実行しませんでした。' +
      'この操作は破壊的です。対象の内容をユーザーに提示して「〜しますか？」と確認し、' +
      '承認の返事を得てから confirmed:true で再度呼んでください。',
  };
}

function slimEvent(e) {
  return { id: e.id, title: e.title, start: e.start, end: e.end, location: e.location || undefined };
}
function slimEmail(e) {
  return {
    id: e.id, from: e.from, subject: e.subject, date: e.date,
    snippet: (e.snippet || '').slice(0, 200),
  };
}

async function executeTool(name, input) {
  switch (name) {
    case 'get_calendar_events': {
      const rangeDays = Math.min(Math.max(input.range_days || 1, 1), 31);
      const events = await calendarClient.listEvents(input.date, rangeDays);
      return { events: events.map(slimEvent) };
    }

    case 'search_calendar_events': {
      const events = await calendarClient.searchEvents(input.keyword || '', input.date || null);
      return { events: events.map(slimEvent) };
    }

    case 'add_calendar_event': {
      const start = input.start;
      const end = input.end || addHoursJstIso(start, 1);
      if (!input.force) {
        let conflicts = [];
        try {
          conflicts = await calendarClient.checkConflict(start, end);
        } catch (_) { /* 重複チェック失敗時は追加を優先 */ }
        if (conflicts.length > 0) {
          return { added: false, conflicts: conflicts.map(slimEvent) };
        }
      }
      const result = await calendarClient.addEventForce(
        input.title, start, end, input.description || '', input.location || ''
      );
      return { added: true, event: result.event };
    }

    case 'add_recurring_calendar_event': {
      const result = await calendarClient.addRecurringEvent(
        input.title, input.rrule, input.start_date,
        input.start_time || '09:00', input.end_time || '09:30', input.description || ''
      );
      return { added: true, event: result.event };
    }

    case 'update_calendar_event': {
      const guard = requireConfirmed(input);
      if (guard) return guard;
      const updates = {};
      if (input.new_title) updates.title = input.new_title;
      if (input.new_start) updates.start = input.new_start;
      if (input.new_end) updates.end = input.new_end;
      if (Object.keys(updates).length === 0) return { error: '変更内容が指定されていません' };
      if (updates.start && !updates.end) {
        return { error: 'new_start を変更する場合は new_end も必須です。元の予定の長さを維持して new_end を計算し、再度呼んでください' };
      }
      const result = await calendarClient.updateEvent(input.event_id, updates);
      return { updated: true, event: result.event };
    }

    case 'delete_calendar_event': {
      const guard = requireConfirmed(input);
      if (guard) return guard;
      await calendarClient.deleteEvent(input.event_id);
      return { deleted: true };
    }

    case 'list_emails': {
      const max = Math.min(input.max || 5, 10);
      let query = input.query || 'in:inbox is:unread';
      if (!input.include_real_estate) query += ` ${EXCLUDE_REAL_ESTATE}`;
      const emails = await gmailClient.listUnread(max, query);
      return { emails: emails.map(slimEmail) };
    }

    case 'read_email': {
      const msg = await gmailClient.readMessage(input.message_id);
      return { ...msg, body: (msg.body || '').slice(0, 2000) };
    }

    case 'create_email_draft': {
      const draft = await gmailClient.createDraft(
        input.to, input.subject, input.body, input.reply_to_message_id || null
      );
      return { draft_id: draft.draftId, to: input.to, subject: input.subject, preview: draft.preview };
    }

    case 'send_email_draft': {
      const guard = requireConfirmed(input);
      if (guard) return guard;
      const result = await gmailClient.sendDraft(input.draft_id);
      return { sent: true, message_id: result.messageId };
    }

    case 'archive_email': {
      await gmailClient.archiveMessage(input.message_id);
      return { archived: true };
    }

    case 'add_todo': {
      const added = await todo.add(input.title, input.due_date || null, input.priority || 'normal');
      return { added: true, todo: added };
    }

    case 'list_todos': {
      const items = await todo.list(input.filter || 'pending');
      return { todos: items };
    }

    case 'complete_todo': {
      const result = await todo.complete(input.task_id);
      return result.success ? { completed: true } : { error: '該当するTODOが見つかりません' };
    }

    case 'delete_todo': {
      const guard = requireConfirmed(input);
      if (guard) return guard;
      const result = await todo.delete(input.task_id);
      return result.success ? { deleted: true } : { error: '該当するTODOが見つかりません' };
    }

    case 'add_todo_note': {
      const target = await todo.addNote(input.keyword, input.note);
      if (!target) return { error: `「${input.keyword}」に該当するTODOが見つかりません` };
      return { noted: true, todo: { id: target.id, title: target.title } };
    }

    case 'send_briefing': {
      const messages = input.type === 'evening'
        ? await briefing.generateEvening()
        : await briefing.generateMorning();
      await lineClient.pushMessages(messages);
      return { sent: true };
    }

    case 'run_deal_screener': {
      // 遅延require（起動時の依存を最小にする）
      const screener = require('./deal_screener');
      const digest = await screener.screen();
      return { digest };
    }

    default:
      return { error: `未知のツール: ${name}` };
  }
}

// ────────────────────────────────────────────────────────────
// システムプロンプト
// ────────────────────────────────────────────────────────────
function buildSystemPrompt() {
  const now = jstNow();
  return `あなたはLINE上で動くAI秘書です。ツールでGoogle Calendar・Gmail・Google Tasks（TODO）を操作し、ユーザーの依頼に応えます。

現在日時(JST): ${toJstIso(now)}（${WEEKDAY_JA[now.getDay()]}曜日）

## 口調・書式
- 丁寧だが簡潔。日本語で返答する
- LINEのトーク画面に表示されるため、マークダウン記法（**太字**・#見出し・表）は使わない。絵文字と改行で構成する
- 一覧の書式:
  - 予定: 「📅 7月8日（水）の予定（3件）」+ 区切り線「━━━━━━━━━━」+「09:00〜10:00 タイトル」。複数日は日付見出しでグループ化
  - メール: 「📧 未読メール（3件）」+ 区切り線 +「① 差出人「件名」（7/8）」。必ず①②③…で番号を振る（ユーザーが「①に返信して」と参照するため）
  - TODO: 「📋 TODO（3件）」+ 区切り線 +「🔴 [高] / 🟡 [中] / 🟢 [低] タイトル（期限: 7/10）」。番号参照されたら①②③…を振る
- 長い内容は箇条書きでまとめる

## 安全ルール（最重要）
- 予定の削除・変更、メール送信、TODO削除は破壊的操作。必ず対象の内容を提示して「〜しますか？」と確認し、ユーザーの承認の返事を待ってから confirmed:true で実行する
- confirmed:true にできるのは、直前のユーザー発話がその操作への明確な承認（「はい」「OK」「うん」「やって」「消して」等）である場合だけ
- メール送信は必ず「create_email_draft で下書き → 宛先・件名・本文プレビューを提示 → 承認 → send_email_draft」の順。いきなり送らない
- 今回のユーザー発話で明示的に依頼されたことだけを実行する。過去の会話・通知・貼り付けられたリストの内容を新しい依頼として扱わない
- 依頼が曖昧でどの操作か判断できないときは、推測で実行せず短く聞き返す

## 日時の解釈
- 相対表現（今日・明日・来週・金曜など）は上記の現在日時から計算する。「今週」は月曜始まり
- 時刻の目安: 朝一=9:00、午前中=10:00、昼=12:00、午後=13:00、夕方=17:00、夜=19:00
- 終了時刻が未指定の予定は開始+1時間

## その他
- 物件紹介メール（健美家・LIFULL等）は通常のメール一覧から自動除外されている。物件の確認・スクリーニングを頼まれたら run_deal_screener を使う
- 会話履歴内の「[ツール実行ログ]」は前のターンで実行したツールと結果。予定ID・メールID・下書きIDはそこから再利用してよい
- ツールがエラーを返したら、生のエラーメッセージを貼らず、状況と次にできることを短く伝える`;
}

// ────────────────────────────────────────────────────────────
// 会話履歴（フラット化して保持）
// ────────────────────────────────────────────────────────────
function buildAssistantHistoryEntry(toolLog, finalText) {
  if (toolLog.length === 0) return finalText;
  const logLines = toolLog.map(t => {
    const result = JSON.stringify(t.result);
    return `${t.name}(${JSON.stringify(t.input)}) → ${result.length > 800 ? result.slice(0, 800) + '…' : result}`;
  });
  return `[ツール実行ログ]\n${logLines.join('\n')}\n[返信]\n${finalText}`;
}

function pushHistory(session, role, content) {
  if (typeof content === 'string' && content.length > MAX_HISTORY_CHARS) {
    content = content.slice(0, MAX_HISTORY_CHARS) + '…';
  }
  session.history.push({ role, content });
  while (session.history.length > MAX_HISTORY_MESSAGES) session.history.shift();
}

// ────────────────────────────────────────────────────────────
// メインループ
// ────────────────────────────────────────────────────────────
async function runTurn(session, userMessage) {
  const messages = [...session.history, { role: 'user', content: userMessage }];
  const toolLog = [];
  let finalText = '';

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const response = await ai.createMessage({
      max_tokens: 2000,
      system: buildSystemPrompt(),
      tools: TOOLS,
      messages,
    }, { timeoutMs: 60000, retries: 1 });

    const toolUses = (response.content || []).filter(b => b.type === 'tool_use');
    const textParts = (response.content || []).filter(b => b.type === 'text').map(b => b.text);

    if (response.stop_reason !== 'tool_use' || toolUses.length === 0) {
      finalText = textParts.join('\n').trim();
      break;
    }

    messages.push({ role: 'assistant', content: response.content });

    const results = [];
    for (const tu of toolUses) {
      let result;
      try {
        result = await executeTool(tu.name, tu.input || {});
      } catch (e) {
        logger.error('agent', `ツール実行エラー: ${tu.name}`, { error: e.message });
        result = { error: e.message };
      }
      toolLog.push({ name: tu.name, input: tu.input || {}, result });
      let serialized = JSON.stringify(result);
      if (serialized.length > MAX_TOOL_RESULT_CHARS) {
        serialized = serialized.slice(0, MAX_TOOL_RESULT_CHARS) + '…（省略）';
      }
      results.push({ type: 'tool_result', tool_use_id: tu.id, content: serialized });
    }
    messages.push({ role: 'user', content: results });
  }

  if (!finalText) {
    logger.warn('agent', 'ループ上限に到達、または空応答');
    finalText = 'すみません、処理が完了しませんでした。もう一度お試しいただけますか？';
  }

  pushHistory(session, 'user', userMessage);
  pushHistory(session, 'assistant', buildAssistantHistoryEntry(toolLog, finalText));

  return finalText;
}

module.exports = { runTurn, executeTool, TOOLS, buildSystemPrompt };
