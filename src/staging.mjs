import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from './store.mjs';
import { emitEvent } from './events.mjs';
import { DATA_DIR } from './paths.mjs';

/**
 * 数据中台：三个页面背后的三张表与一条流水线。
 *
 * 导入 → 机器产一版（auto_*）→ 人审（human_* 与 auto_* 并存）→ 带条件导出。
 *
 * 为什么 auto_* 与 human_* 必须并存：机器那一版是「机器当时怎么判断」的证据，
 * 人改过之后如果覆盖掉，就再也算不出「人改了多少」，也没法拿人工版反哺模型。
 * 所以人工审核只写 human_* 列，auto_* 一列都不动。
 */

function nowIso() {
  return new Date().toISOString();
}

function fail(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.body = { error: { code, message } };
  return error;
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
}

export const TAGS = ['sales', 'course', 'objection', 'deal', 'followup', 'qa', 'knowledge'];
export const TAG_LABEL = {
  sales: '销售话术',
  course: '课程咨询',
  objection: '异议处理',
  deal: '成交转化',
  followup: '客户跟进',
  qa: '问答',
  knowledge: '知识分享',
};

const CATEGORY_KEYWORDS = [
  ['objection', ['贵', '便宜', '考虑', '再说', '没时间', '太远', '退款', '不放心', '靠谱吗']],
  ['deal', ['报名', '下单', '付款', '定金', '优惠', '活动价', '名额', '抢']],
  ['course', ['课程', '基础班', '进阶', '课时', '上课', '老师', '教材']],
  ['followup', ['上次', '回访', '跟进', '最近', '还记得', '聊聊']],
  ['knowledge', ['原理', '为什么', '区别', '方法', '流程', '怎么理解']],
  ['qa', ['吗', '?', '？', '怎么', '什么', '多少']],
  ['sales', ['推荐', '适合', '效果', '案例', '学员']],
];

const ROLE_LABEL = { customer: '客户', sales: '销售', agent: '客服', system: '系统' };

init();

function init() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS staging_conversations (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL,
      source_message_ids_json TEXT NOT NULL DEFAULT '[]',
      start_time TEXT NOT NULL DEFAULT '',
      end_time TEXT NOT NULL DEFAULT '',
      original_text TEXT NOT NULL DEFAULT '',
      cleaned_text TEXT NOT NULL DEFAULT '',
      conversation_json TEXT NOT NULL DEFAULT '[]',
      auto_question TEXT NOT NULL DEFAULT '',
      auto_answer TEXT NOT NULL DEFAULT '',
      auto_category TEXT NOT NULL DEFAULT '',
      auto_quality_score REAL,
      auto_flags_json TEXT NOT NULL DEFAULT '{}',
      human_question TEXT NOT NULL DEFAULT '',
      human_answer TEXT NOT NULL DEFAULT '',
      human_category TEXT NOT NULL DEFAULT '',
      human_quality_score REAL,
      human_flags_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending',
      tags_json TEXT NOT NULL DEFAULT '[]',
      reviewer_id TEXT NOT NULL DEFAULT '',
      reviewed_at TEXT NOT NULL DEFAULT '',
      reject_reason TEXT NOT NULL DEFAULT '',
      export_batch_id TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_staging_status ON staging_conversations(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_staging_batch ON staging_conversations(source, created_at);

    CREATE TABLE IF NOT EXISTS import_batches (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      file_name TEXT NOT NULL DEFAULT '',
      row_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'done',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      finished_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS export_batches (
      id TEXT PRIMARY KEY,
      format TEXT NOT NULL,
      min_quality TEXT NOT NULL,
      categories_json TEXT NOT NULL DEFAULT '[]',
      source_scope TEXT NOT NULL,
      item_count INTEGER NOT NULL DEFAULT 0,
      checksum TEXT NOT NULL DEFAULT '',
      file_name TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);
}

/* ---------- 清洗与机器抽取（本地规则，不调模型，页面上照实写「机器」而不是「大模型」） ---------- */

function cleanText(text) {
  return String(text)
    .replace(/\d+(\.\d+)?\s*(元|块|万|千)/g, '¥***')
    .replace(/1[3-9]\d{9}/g, '1**********')
    .replace(/wxid_[A-Za-z0-9_-]+/g, 'wxid_***')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function transcript(messages) {
  return messages
    .map((message) => `${ROLE_LABEL[message.role] ?? message.role}：${message.content}`)
    .join('\n');
}

function autoExtract(messages) {
  const customers = messages.filter((message) => message.role === 'customer');
  const replies = messages.filter((message) => message.role === 'sales' || message.role === 'agent');
  const question = customers.map((message) => message.content).join(' ').trim().slice(0, 200);
  const answer = replies.slice(0, 2).map((message) => message.content).join(' ').trim().slice(0, 400);
  const blob = `${question} ${answer}`;
  let category = 'qa';
  let best = 0;
  for (const [key, words] of CATEGORY_KEYWORDS) {
    const hits = words.filter((word) => blob.includes(word)).length;
    if (hits > best) {
      best = hits;
      category = key;
    }
  }
  const turns = messages.length;
  const length = blob.length;
  const raw = (turns >= 4 ? 3 : turns * 0.6)
    + (answer ? 2.5 : 0)
    + Math.min(3, length / 120)
    + (best > 0 ? 1 : 0)
    + 0.5;
  const score = Math.max(1, Math.min(10, Math.round(raw * 10) / 10));
  const flags = {};
  if (!answer) flags.no_answer = true;
  if (turns < 3) flags.short_dialog = true;
  if (length < 20) flags.too_short = true;
  return { question, answer, category, score, flags };
}

const DIFF_LABEL = {
  human_question: '问题',
  human_answer: '答案',
  human_category: '分类',
  human_quality_score: '评分',
  human_flags: '标记',
};

/** 人改了几处：只比 human 与 auto，human 空的行按「没改」算（未采纳不等于改动）。 */
export function diffOf(row) {
  const pairs = [
    ['human_question', 'auto_question', (row.human_question || '').trim(), (row.auto_question || '').trim()],
    ['human_answer', 'auto_answer', (row.human_answer || '').trim(), (row.auto_answer || '').trim()],
    ['human_category', 'auto_category', (row.human_category || '').trim(), (row.auto_category || '').trim()],
    ['human_quality_score', 'auto_quality_score', row.human_quality_score, row.auto_quality_score],
  ];
  const fields = [];
  for (const [humanKey, , humanValue, autoValue] of pairs) {
    if (humanValue === '' || humanValue === null || humanValue === undefined) continue;
    if (humanValue !== autoValue) fields.push(DIFF_LABEL[humanKey]);
  }
  return fields;
}

/* ---------- 概览 ---------- */

export function overview(person) {
  const row = getDb().prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'pending' AND auto_quality_score IS NULL THEN 1 ELSE 0 END) AS unprocessed,
      SUM(CASE WHEN status = 'pending' AND auto_quality_score IS NOT NULL THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status = 'submitted' THEN 1 ELSE 0 END) AS accepted,
      SUM(CASE WHEN status = 'discarded' THEN 1 ELSE 0 END) AS rejected
    FROM staging_conversations
  `).get();
  const total = Number(row?.total ?? 0);
  const accepted = Number(row?.accepted ?? 0);
  const rejected = Number(row?.rejected ?? 0);
  const lastImport = getDb().prepare('SELECT * FROM import_batches ORDER BY created_at DESC LIMIT 1').get();
  // 人工采纳率：通过的会话里，human 与 auto 完全一致的比例。人全在改，说明机器的活白干了。
  const submitted = getDb().prepare("SELECT * FROM staging_conversations WHERE status = 'submitted'").all();
  const untouched = submitted.filter((row) => {
    const sameText = (row.human_question || '') === (row.auto_question || '')
      && (row.human_answer || '') === (row.auto_answer || '')
      && (row.human_category || '') === (row.auto_category || '');
    const humanScore = row.human_quality_score ?? row.auto_quality_score;
    return sameText && Number(humanScore) === Number(row.auto_quality_score ?? 0);
  }).length;
  const adoption = submitted.length === 0 ? null : Math.round((untouched / submitted.length) * 1000) / 10;
  return {
    total,
    unprocessed: Number(row?.unprocessed ?? 0),
    pending: Number(row?.pending ?? 0),
    accepted,
    rejected,
    reviewed: accepted + rejected,
    progress: total === 0 ? 0 : Math.round(((accepted + rejected) / total) * 1000) / 10,
    adoption_rate: adoption,
    adoption_note: submitted.length === 0
      ? '还没有通过的会话，算不出采纳率'
      : `${untouched} / ${submitted.length} 条通过的会话里，人的版本与机器版本完全一致`,
    last_import: lastImport ? {
      id: lastImport.id,
      source: lastImport.source,
      file_name: lastImport.file_name,
      row_count: lastImport.row_count,
      created_at: lastImport.created_at,
      created_by: lastImport.created_by,
    } : null,
    caller: person?.id ?? '',
  };
}

/* ---------- 队列 ---------- */

function shapeStaging(row) {
  return {
    id: row.id,
    source: row.source,
    session_id: row.session_id,
    source_message_ids: (() => { try { return JSON.parse(row.source_message_ids_json); } catch { return []; } })(),
    start_time: row.start_time,
    end_time: row.end_time,
    original_text: row.original_text,
    cleaned_text: row.cleaned_text,
    messages: (() => { try { return JSON.parse(row.conversation_json); } catch { return []; } })(),
    auto_question: row.auto_question,
    auto_answer: row.auto_answer,
    auto_category: row.auto_category,
    auto_quality_score: row.auto_quality_score,
    auto_flags: (() => { try { return JSON.parse(row.auto_flags_json); } catch { return {}; } })(),
    human_question: row.human_question,
    human_answer: row.human_answer,
    human_category: row.human_category,
    human_quality_score: row.human_quality_score,
    human_flags: (() => { try { return JSON.parse(row.human_flags_json); } catch { return {}; } })(),
    status: row.status,
    tags: (() => { try { return JSON.parse(row.tags_json); } catch { return []; } })(),
    reviewer_id: row.reviewer_id,
    reviewed_at: row.reviewed_at,
    reject_reason: row.reject_reason,
    export_batch_id: row.export_batch_id,
    created_at: row.created_at,
    edited: Boolean(row.human_question || row.human_answer || row.human_category || row.human_quality_score !== null),
    diff_fields: diffOf(row),
  };
}

export function listStaging(person, { status = 'pending', limit = 30 } = {}) {
  const rows = status === 'all'
    ? getDb().prepare('SELECT * FROM staging_conversations ORDER BY created_at DESC LIMIT ?').all(Math.min(Number(limit) || 30, 200))
    : getDb().prepare('SELECT * FROM staging_conversations WHERE status = ? ORDER BY created_at DESC LIMIT ?')
      .all(String(status), Math.min(Number(limit) || 30, 200));
  return { items: rows.map(shapeStaging), status, caller: person?.id ?? '' };
}

/** 处理下一批 / 一键处理全部：只对「还没跑过机器抽取」的行补 auto_*。 */
export function processBatch(person, { all = false } = {}) {
  const rows = getDb().prepare(
    "SELECT * FROM staging_conversations WHERE status = 'pending' AND auto_quality_score IS NULL ORDER BY created_at ASC LIMIT ?",
  ).all(all ? 200 : 10);
  if (rows.length === 0) return { processed: 0, remaining: 0 };
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const update = db.prepare(`
      UPDATE staging_conversations SET
        auto_question = ?, auto_answer = ?, auto_category = ?, auto_quality_score = ?, auto_flags_json = ?, cleaned_text = ?
      WHERE id = ?
    `);
    for (const row of rows) {
      const messages = (() => { try { return JSON.parse(row.conversation_json); } catch { return []; } })();
      const auto = autoExtract(messages);
      update.run(auto.question, auto.answer, auto.category, auto.score, JSON.stringify(auto.flags), cleanText(row.original_text), row.id);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const remaining = Number(getDb().prepare(
    "SELECT COUNT(*) AS c FROM staging_conversations WHERE status = 'pending' AND auto_quality_score IS NULL",
  ).get()?.c ?? 0);
  return { processed: rows.length, remaining };
}

function stagingRow(id) {
  return getDb().prepare('SELECT * FROM staging_conversations WHERE id = ?').get(id) ?? null;
}

export function decide(person, id, input) {
  const row = stagingRow(id);
  if (!row) throw fail(404, 'STAGING_NOT_FOUND', '这条会话不在暂存区');
  if (row.status !== 'pending') throw fail(409, 'STAGING_DECIDED', `这条已经${row.status === 'submitted' ? '通过' : '拒绝'}过，不能重复处理`);
  const decision = String(input.decision ?? '');
  if (!['accept', 'reject'].includes(decision)) throw fail(400, 'DECISION_INVALID', 'decision 只能是 accept 或 reject');
  const tags = Array.isArray(input.tags) ? input.tags.filter((tag) => TAGS.includes(tag)) : [];
  const reason = decision === 'reject'
    ? String(input.reason ?? '').trim().slice(0, 500)
    : '';
  if (decision === 'reject' && !reason) throw fail(400, 'REASON_REQUIRED', '拒绝要写理由');

  const now = nowIso();
  // 通过 = 保留 human 版；人没改过的地方用机器版兜底，但 auto_* 一列不动。
  const humanQuestion = row.human_question || row.auto_question;
  const humanAnswer = row.human_answer || row.auto_answer;
  const humanCategory = row.human_category || row.auto_category;
  const humanScore = row.human_quality_score ?? row.auto_quality_score;
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      UPDATE staging_conversations SET
        status = ?, tags_json = ?, reviewer_id = ?, reviewed_at = ?,
        reject_reason = ?,
        human_question = ?, human_answer = ?, human_category = ?, human_quality_score = ?
      WHERE id = ?
    `).run(
      decision === 'accept' ? 'submitted' : 'discarded',
      JSON.stringify(tags),
      person.id,
      now,
      reason,
      decision === 'accept' ? humanQuestion : row.human_question,
      decision === 'accept' ? humanAnswer : row.human_answer,
      decision === 'accept' ? humanCategory : row.human_category,
      decision === 'accept' ? humanScore : row.human_quality_score,
      id,
    );
    emitEvent({
      eventType: decision === 'accept' ? 'staging.accepted' : 'staging.rejected',
      workspaceId: '',
      recipient: { type: 'staging', id },
      correlationId: id,
      sender: { type: 'user', id: person.id, name: person.name ?? person.id },
      payload: {
        staging_id: id,
        session_id: row.session_id,
        decision,
        tags,
        reason,
        auto_category: row.auto_category,
        auto_quality_score: row.auto_quality_score,
        actor: person.id,
        actor_name: person.name ?? person.id,
        before: { status: 'pending' },
        after: { status: decision === 'accept' ? 'submitted' : 'discarded' },
      },
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return shapeStaging(stagingRow(id));
}

export function edit(person, id, input) {
  const row = stagingRow(id);
  if (!row) throw fail(404, 'STAGING_NOT_FOUND', '这条会话不在暂存区');
  if (row.status !== 'pending') throw fail(409, 'STAGING_DECIDED', '已处理的会话不能再编辑');
  const patch = {};
  if (input.human_question !== undefined) patch.human_question = String(input.human_question).slice(0, 500);
  if (input.human_answer !== undefined) patch.human_answer = String(input.human_answer).slice(0, 2000);
  if (input.human_category !== undefined) {
    const category = String(input.human_category);
    if (category && !TAGS.includes(category)) throw fail(400, 'CATEGORY_INVALID', '分类不在允许范围');
    patch.human_category = category;
  }
  if (input.human_quality_score !== undefined) {
    const score = Number(input.human_quality_score);
    if (!Number.isFinite(score) || score < 0 || score > 10) throw fail(400, 'SCORE_INVALID', '评分要在 0–10 之间');
    patch.human_quality_score = Math.round(score * 10) / 10;
  }
  if (input.human_flags !== undefined) patch.human_flags_json = JSON.stringify(input.human_flags ?? {});
  if (Object.keys(patch).length === 0) return shapeStaging(row);

  const columns = Object.keys(patch);
  const now = nowIso();
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`UPDATE staging_conversations SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`)
      .run(...columns.map((column) => patch[column]), id);
    emitEvent({
      eventType: 'staging.edited',
      workspaceId: '',
      recipient: { type: 'staging', id },
      correlationId: id,
      sender: { type: 'user', id: person.id, name: person.name ?? person.id },
      payload: {
        staging_id: id,
        session_id: row.session_id,
        fields: columns,
        actor: person.id,
        actor_name: person.name ?? person.id,
        before: Object.fromEntries(columns.map((column) => [column, row[column]])),
        after: patch,
        at: now,
      },
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return shapeStaging(stagingRow(id));
}

/* ---------- 导入 ---------- */

const DEMO_ROWS = [
  {
    session_id: 'wxid_zhang123',
    start_time: '2026-12-10T10:00:00+08:00',
    end_time: '2026-12-10T10:05:00+08:00',
    messages: [
      { role: 'customer', content: '基础班多少钱？', at: '2026-12-10T10:00:12+08:00' },
      { role: 'sales', content: '基础班现在活动价 1980 元，报名还送资料包。', at: '2026-12-10T10:01:40+08:00' },
      { role: 'customer', content: '有点贵，能便宜点吗？', at: '2026-12-10T10:02:30+08:00' },
      { role: 'sales', content: '这个价格已经含 12 节课和一次作业批改，可以先试听一节再定。', at: '2026-12-10T10:03:50+08:00' },
    ],
  },
  {
    session_id: 'wxid_zhaolei06',
    start_time: '2026-12-11T18:44:00+08:00',
    end_time: '2026-12-11T18:55:00+08:00',
    messages: [
      { role: 'customer', content: '我上次问的进阶班还有名额吗？', at: '2026-12-11T18:44:20+08:00' },
      { role: 'sales', content: '还有 3 个名额，这周报名可以按老学员价 2680 元。', at: '2026-12-11T18:46:10+08:00' },
      { role: 'customer', content: '课程是线上还是线下？上课时间怎么安排？', at: '2026-12-11T18:48:02+08:00' },
      { role: 'sales', content: '线上直播加回放，每周二四晚 8 点，一次 90 分钟。', at: '2026-12-11T18:50:31+08:00' },
      { role: 'customer', content: '我再考虑一下。', at: '2026-12-11T18:53:44+08:00' },
    ],
  },
  {
    session_id: 'wxid_li_work',
    start_time: '2026-12-12T09:20:00+08:00',
    end_time: '2026-12-12T09:26:00+08:00',
    messages: [
      { role: 'customer', content: '你们这个 AI 训练营和别的课有什么区别？', at: '2026-12-12T09:20:11+08:00' },
      { role: 'sales', content: '我们按项目做，一个营带 3 个真实项目，结营有作品集。', at: '2026-12-12T09:22:05+08:00' },
    ],
  },
];

export function importRows(person, input) {
  const source = String(input.source ?? '').trim() || 'paste';
  const fileName = String(input.file_name ?? '').slice(0, 200);
  const rawRows = source === 'seed-demo' && (!Array.isArray(input.rows) || input.rows.length === 0) ? DEMO_ROWS : input.rows;
  if (!Array.isArray(rawRows) || rawRows.length === 0) throw fail(400, 'ROWS_REQUIRED', '没有可导入的会话');
  if (rawRows.length > 500) throw fail(400, 'TOO_MANY_ROWS', '一次最多导入 500 条会话');

  const now = nowIso();
  const batchId = newId('imp');
  const db = getDb();
  let inserted = 0;
  let skipped = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO import_batches(id, source, file_name, row_count, status, created_by, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(batchId, source, fileName, rawRows.length, 'done', person.id, now, now);
    const insert = db.prepare(`
      INSERT INTO staging_conversations(
        id, source, session_id, source_message_ids_json, start_time, end_time, original_text, cleaned_text,
        conversation_json, auto_question, auto_answer, auto_category, auto_quality_score, auto_flags_json,
        human_question, human_answer, human_category, human_quality_score, human_flags_json,
        status, tags_json, reviewer_id, reviewed_at, reject_reason, export_batch_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', '', NULL, '{}', '', '', '', NULL, '{}', 'pending', '[]', '', '', '', '', ?)
    `);
    for (const row of rawRows) {
      const messages = Array.isArray(row.messages) ? row.messages : [];
      if (messages.length === 0) continue;
      const normalized = messages.map((message) => ({
        role: ['customer', 'sales', 'agent', 'system'].includes(message.role) ? message.role : 'customer',
        content: String(message.content ?? '').slice(0, 4000),
        at: message.at ?? '',
      }));
      const originalText = transcript(normalized);
      const sessionId = String(row.session_id ?? '').slice(0, 120) || `session_${inserted + skipped + 1}`;
      // 同一个 session_id + 同样的原文已经在暂存区里，就不再进第二遍：
      // 否则反复导同一批会把重复会话灌进训练集（导出不去重）。
      const duplicate = db.prepare('SELECT 1 FROM staging_conversations WHERE session_id = ? AND original_text = ? LIMIT 1').get(sessionId, originalText);
      if (duplicate) {
        skipped += 1;
        continue;
      }
      insert.run(
        newId('stg'),
        source,
        sessionId,
        JSON.stringify(Array.isArray(row.source_message_ids) ? row.source_message_ids : []),
        String(row.start_time ?? ''),
        String(row.end_time ?? ''),
        originalText,
        cleanText(originalText),
        JSON.stringify(normalized),
        now,
      );
      inserted += 1;
    }
    db.prepare('UPDATE import_batches SET row_count = ? WHERE id = ?').run(inserted, batchId);
    emitEvent({
      eventType: 'data.imported',
      workspaceId: '',
      recipient: { type: 'import_batch', id: batchId },
      correlationId: batchId,
      sender: { type: 'user', id: person.id, name: person.name ?? person.id },
      payload: {
        import_batch_id: batchId,
        source,
        file_name: fileName,
        row_count: inserted,
        skipped,
        actor: person.id,
        actor_name: person.name ?? person.id,
      },
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return {
    batch: getDb().prepare('SELECT * FROM import_batches WHERE id = ?').get(batchId),
    inserted,
    skipped,
    demo: source === 'seed-demo',
  };
}

export function listImports(person, { limit = 20 } = {}) {
  return {
    items: getDb().prepare('SELECT * FROM import_batches ORDER BY created_at DESC LIMIT ?').all(Math.min(Number(limit) || 20, 100))
      .map((row) => ({ ...row, created_by_name: row.created_by })),
    caller: person?.id ?? '',
  };
}

/* ---------- 导出（带条件的取数） ---------- */

const MIN_QUALITY = { high: 8, medium: 6, low: 0 };
const FORMAT_META = {
  sharegpt: { ext: 'json', mime: 'application/json' },
  alpaca: { ext: 'json', mime: 'application/json' },
  openai: { ext: 'jsonl', mime: 'application/x-ndjson' },
  jsonl: { ext: 'jsonl', mime: 'application/x-ndjson' },
  rag: { ext: 'csv', mime: 'text/csv' },
};

function selectExportRows({ min_quality = 'medium', categories = [], source_scope = 'all' }) {
  const threshold = MIN_QUALITY[min_quality] ?? 6;
  const rows = getDb().prepare(
    "SELECT * FROM staging_conversations WHERE status = 'submitted' ORDER BY reviewed_at ASC",
  ).all();
  return rows.filter((row) => {
    const score = row.human_quality_score ?? row.auto_quality_score ?? 0;
    if (score < threshold) return false;
    if (categories.length > 0) {
      const category = row.human_category || row.auto_category;
      if (!categories.includes(category)) return false;
    }
    // 「仅 AI 生成」= 人没动过（human_* 全空）；「全部」= 人工版优先
    const edited = Boolean(row.human_question || row.human_answer || row.human_category || row.human_quality_score !== null);
    if (source_scope === 'ai_only' && edited) return false;
    return true;
  });
}

function pairsOf(row) {
  return {
    question: row.human_question || row.auto_question,
    answer: row.human_answer || row.auto_answer,
    category: row.human_category || row.auto_category,
    score: row.human_quality_score ?? row.auto_quality_score ?? 0,
    session_id: row.session_id,
    tags: (() => { try { return JSON.parse(row.tags_json); } catch { return []; } })(),
  };
}

function renderExport(rows, format) {
  const pairs = rows.map(pairsOf);
  if (format === 'sharegpt') {
    return JSON.stringify(pairs.map((pair) => ({
      conversations: [
        { from: 'human', value: pair.question },
        { from: 'gpt', value: pair.answer },
      ],
    })), null, 2);
  }
  if (format === 'alpaca') {
    return JSON.stringify(pairs.map((pair) => ({
      instruction: pair.question,
      input: '',
      output: pair.answer,
      category: pair.category,
    })), null, 2);
  }
  if (format === 'openai' || format === 'jsonl') {
    return pairs.map((pair) => JSON.stringify(format === 'openai'
      ? { messages: [{ role: 'user', content: pair.question }, { role: 'assistant', content: pair.answer }] }
      : { question: pair.question, answer: pair.answer, category: pair.category, score: pair.score, session_id: pair.session_id }))
      .join('\n');
  }
  // rag：问答对 CSV，给知识库用
  const escape = (value) => `"${String(value).replace(/"/g, '""')}"`;
  return ['question,answer,category,score,session_id']
    .concat(pairs.map((pair) => [pair.question, pair.answer, pair.category, String(pair.score), pair.session_id].map(escape).join(',')))
    .join('\n');
}

export function exportPreview(person, query) {
  const format = FORMAT_META[query.format] ? query.format : 'sharegpt';
  const minQuality = MIN_QUALITY[query.min_quality] ? query.min_quality : 'medium';
  const categories = String(query.categories ?? '').split(',').map((item) => item.trim()).filter((item) => TAGS.includes(item));
  const sourceScope = query.source_scope === 'ai_only' ? 'ai_only' : 'all';
  const rows = selectExportRows({ min_quality: minQuality, categories, source_scope: sourceScope });
  const content = renderExport(rows.slice(0, 3), format);
  return {
    count: rows.length,
    format,
    min_quality: minQuality,
    categories,
    source_scope: sourceScope,
    sample: content.slice(0, 1200),
    sample_rows: rows.slice(0, 3).map(pairsOf),
    caller: person?.id ?? '',
  };
}

export function exportData(person, body) {
  const format = FORMAT_META[body.format] ? body.format : 'sharegpt';
  const minQuality = MIN_QUALITY[body.min_quality] ? body.min_quality : 'medium';
  const categories = Array.isArray(body.categories) ? body.categories.filter((item) => TAGS.includes(item)) : [];
  const sourceScope = body.source_scope === 'ai_only' ? 'ai_only' : 'all';
  const rows = selectExportRows({ min_quality: minQuality, categories, source_scope: sourceScope });
  const content = renderExport(rows, format);
  const checksum = sha256(content);
  const id = newId('exp');
  const fileName = `export_${id}.${FORMAT_META[format].ext}`;
  const dir = path.join(DATA_DIR, 'exports');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, fileName), content, 'utf8');

  const now = nowIso();
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      INSERT INTO export_batches(id, format, min_quality, categories_json, source_scope, item_count, checksum, file_name, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, format, minQuality, JSON.stringify(categories), sourceScope, rows.length, checksum, fileName, person.id, now);
    const mark = db.prepare('UPDATE staging_conversations SET export_batch_id = ? WHERE id = ?');
    for (const row of rows) mark.run(id, row.id);
    emitEvent({
      eventType: 'data.exported',
      workspaceId: '',
      recipient: { type: 'export_batch', id },
      correlationId: id,
      sender: { type: 'user', id: person.id, name: person.name ?? person.id },
      payload: {
        export_batch_id: id,
        format,
        min_quality: minQuality,
        categories,
        source_scope: sourceScope,
        item_count: rows.length,
        checksum,
        actor: person.id,
        actor_name: person.name ?? person.id,
      },
    });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return {
    id,
    format,
    min_quality: minQuality,
    categories,
    source_scope: sourceScope,
    item_count: rows.length,
    checksum,
    file_name: fileName,
    created_at: now,
    preview: content.slice(0, 400),
  };
}

export function listExports(person, { limit = 10 } = {}) {
  return {
    items: getDb().prepare('SELECT * FROM export_batches ORDER BY created_at DESC LIMIT ?').all(Math.min(Number(limit) || 10, 50))
      .map((row) => ({ ...row, categories: (() => { try { return JSON.parse(row.categories_json); } catch { return []; } })() })),
    caller: person?.id ?? '',
  };
}

export function exportFile(person, id) {
  const row = getDb().prepare('SELECT * FROM export_batches WHERE id = ?').get(id);
  if (!row) throw fail(404, 'EXPORT_NOT_FOUND', '没有这条导出批次');
  const file = path.join(DATA_DIR, 'exports', row.file_name);
  if (!fs.existsSync(file)) throw fail(410, 'EXPORT_FILE_MISSING', '导出文件已不在磁盘上');
  return { row, content: fs.readFileSync(file, 'utf8'), mime: FORMAT_META[row.format]?.mime ?? 'application/octet-stream' };
}