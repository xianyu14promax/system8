import { getDb } from './store.mjs';
import { listEvents, consumerState, ackConsumer } from './events.mjs';

/**
 * 事件派发器（relay）与订阅登记。
 *
 * 分工必须记牢：
 * - workspace_events 是“发生了什么”的事实流（append-only，seq 单调）；
 * - audit 是“谁做了什么”的审计，不从这里生成；
 * - 这张表是投递位点，只回答“订阅者读到哪了”，不是审计、不是消息。
 *
 * 语义：
 * - 按 workspace 逐条读 seq > last_seq，按 event_type 派发给订阅者；
 * - 处理成功才推进位点（ack 单调，重复上报幂等，由 events.mjs 保证）；
 * - 处理失败不前进，错误落 event_consumer_errors 并继续处理别的工作；
 * - 纯非订阅事件只算“已越过”，同样可以推进位点，否则 lag 永远清不掉。
 */

const SUBSCRIBERS = new Map();

function nowIso() {
  return new Date().toISOString();
}

function jsonParse(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function init() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS event_subscriptions (
      consumer_id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      event_types_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS event_consumer_errors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      consumer_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_id TEXT NOT NULL DEFAULT '',
      event_type TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 1,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_event_consumer_errors_key
      ON event_consumer_errors(workspace_id, consumer_id, seq);
  `);
}

init();

export function registerSubscriber({ id, label, eventTypes, handle, reconcile }) {
  if (!id || typeof handle !== 'function') throw new Error('subscriber needs id and handle');
  const types = [...new Set((eventTypes ?? []).map(String))].filter(Boolean);
  const now = nowIso();
  getDb().prepare(`
    INSERT INTO event_subscriptions(consumer_id, label, event_types_json, status, created_at, updated_at)
    VALUES (?, ?, ?, 'active', ?, ?)
    ON CONFLICT(consumer_id) DO UPDATE SET
      label = excluded.label,
      event_types_json = excluded.event_types_json,
      status = 'active',
      updated_at = excluded.updated_at
  `).run(id, String(label ?? id), JSON.stringify(types), now, now);
  SUBSCRIBERS.set(id, { id, label: String(label ?? id), eventTypes: types, handle, reconcile });
  return { id, label, eventTypes: types };
}

export function listSubscriptions() {
  return getDb().prepare(
    'SELECT consumer_id, label, event_types_json, status, created_at, updated_at FROM event_subscriptions ORDER BY consumer_id',
  ).all().map((row) => ({
    consumer_id: row.consumer_id,
    label: row.label,
    event_types: jsonParse(row.event_types_json, []),
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }));
}

function recordError({ workspaceId, consumerId, event, error }) {
  const now = nowIso();
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  getDb().prepare(`
    INSERT INTO event_consumer_errors
      (workspace_id, consumer_id, seq, event_id, event_type, error, attempts, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT(workspace_id, consumer_id, seq) DO UPDATE SET
      error = excluded.error,
      attempts = event_consumer_errors.attempts + 1,
      last_seen_at = excluded.last_seen_at
  `).run(workspaceId, consumerId, Number(event?.seq ?? 0), String(event?.id ?? ''), String(event?.event_type ?? ''), message.slice(0, 2000), now, now);
  return message;
}

export function listConsumerErrors({ limit = 50 } = {}) {
  return getDb().prepare(
    'SELECT * FROM event_consumer_errors ORDER BY last_seen_at DESC LIMIT ?',
  ).all(Math.min(Math.max(Number(limit) || 50, 1), 500));
}

/** 单个订阅者在一个工作上的推进；返回本次处理结果，不吞异常。 */
function drainWorkspace(consumer, workspaceId, { limit }) {
  const state = consumerState(workspaceId, consumer.id);
  const before = Number(state?.last_seq ?? 0);
  let cursor = before;
  let scanned = 0;
  let handled = 0;
  let skipped = 0;
  let error = null;

  for (;;) {
    const events = listEvents(workspaceId, { afterSeq: cursor, limit });
    if (events.length === 0) break;
    let advanced = false;
    for (const event of events) {
      scanned += 1;
      const subscribed = consumer.eventTypes.includes(event.event_type);
      try {
        if (subscribed) {
          consumer.handle({ event, consumerId: consumer.id, workspaceId });
          handled += 1;
        } else {
          skipped += 1;
        }
        cursor = Number(event.seq);
        advanced = true;
      } catch (cause) {
        const message = recordError({ workspaceId, consumerId: consumer.id, event, error: cause });
        error = { seq: Number(event.seq), event_type: event.event_type, message };
        advanced = false;
        break;
      }
    }
    if (!advanced) break;
    if (events.length < limit) break;
  }

  let acked = before;
  if (cursor > before) {
    acked = Number(ackConsumer(workspaceId, consumer.id, cursor).last_seq);
  }
  return { workspace_id: workspaceId, before, acked_to: acked, scanned, handled, skipped, error };
}

/** 跑一遍：所有（或指定）订阅者 × 所有有事件的工作。 */
export function runOnce({ consumerIds = null, limit = 200 } = {}) {
  const targets = [...SUBSCRIBERS.values()].filter((item) => !consumerIds || consumerIds.includes(item.id));
  if (targets.length === 0) throw new Error('没有已登记的订阅者');
  const workspaces = getDb().prepare(
    'SELECT DISTINCT workspace_id FROM workspace_events ORDER BY workspace_id',
  ).all().map((row) => row.workspace_id);

  const startedAt = nowIso();
  const results = [];
  for (const consumer of targets) {
    const items = [];
    for (const workspaceId of workspaces) {
      items.push(drainWorkspace(consumer, workspaceId, { limit }));
    }
    results.push({
      consumer_id: consumer.id,
      label: consumer.label,
      workspaces: items,
      handled: items.reduce((sum, item) => sum + item.handled, 0),
      scanned: items.reduce((sum, item) => sum + item.scanned, 0),
      errors: items.filter((item) => item.error).length,
    });
  }
  return { started_at: startedAt, finished_at: nowIso(), consumers: results };
}

/** 手动补齐投影（只重算，不推进任何位点；用于尚未发事件的事实，比如结果决策）。 */
export function reconcile({ consumerIds = null } = {}) {
  const targets = [...SUBSCRIBERS.values()].filter((item) => (!consumerIds || consumerIds.includes(item.id)) && item.reconcile);
  if (targets.length === 0) return { consumers: [] };
  const out = [];
  for (const consumer of targets) {
    const workspaces = getDb().prepare(
      `SELECT w.id, COALESCE((SELECT MAX(seq) FROM workspace_events e WHERE e.workspace_id = w.id), 0) AS max_seq
         FROM workspaces w`,
    ).all();
    let rows = 0;
    for (const workspace of workspaces) {
      const result = consumer.reconcile(workspace.id, Number(workspace.max_seq));
      rows += Number(result?.rows ?? 0);
    }
    out.push({ consumer_id: consumer.id, workspaces: workspaces.length, rows, finished_at: nowIso() });
  }
  return { consumers: out };
}

/**
 * 事件健康：每个工作 lag = 最大 seq − 消费位点；另给最老未消费事件年龄与订阅清单。
 * personId 有值时只算这个人自己的工作和订阅位点。
 */
export function eventHealth({ personId = null } = {}) {
  const db = getDb();
  const subscriptions = listSubscriptions().filter((item) => item.status === 'active');
  const workspaceRows = personId
    ? db.prepare('SELECT id, title FROM workspaces WHERE person_id = ? ORDER BY updated_at DESC').all(personId)
    : db.prepare('SELECT id, title FROM workspaces ORDER BY updated_at DESC').all();
  const now = Date.now();
  const workspaces = [];
  let lagSum = 0;
  let oldestAge = 0;
  let eventTotal = 0;

  for (const workspace of workspaceRows) {
    const stat = db.prepare(
      'SELECT COUNT(*) AS count, MAX(seq) AS last_seq FROM workspace_events WHERE workspace_id = ?',
    ).get(workspace.id);
    const count = Number(stat?.count ?? 0);
    const lastSeq = Number(stat?.last_seq ?? 0);
    eventTotal += count;
    const consumers = [];
    let maxLag = 0;
    let oldestAt = null;
    for (const subscription of subscriptions) {
      const state = consumerState(workspace.id, subscription.consumer_id);
      const last = Number(state?.last_seq ?? 0);
      const lag = Math.max(0, lastSeq - last);
      maxLag = Math.max(maxLag, lag);
      if (lag > 0) {
        const row = db.prepare(
          'SELECT MIN(created_at) AS oldest FROM workspace_events WHERE workspace_id = ? AND seq > ?',
        ).get(workspace.id, last);
        if (row?.oldest && (!oldestAt || row.oldest < oldestAt)) oldestAt = row.oldest;
      }
      consumers.push({
        consumer_id: subscription.consumer_id,
        last_seq: last,
        lag,
        updated_at: state?.updated_at ?? null,
      });
    }
    const ageSeconds = oldestAt ? Math.max(0, Math.round((now - new Date(oldestAt).getTime()) / 1000)) : 0;
    lagSum += maxLag;
    oldestAge = Math.max(oldestAge, ageSeconds);
    workspaces.push({
      workspace_id: workspace.id,
      title: workspace.title,
      events: count,
      last_seq: lastSeq,
      max_lag: maxLag,
      oldest_unconsumed_at: oldestAt,
      oldest_age_seconds: ageSeconds,
      consumers,
    });
  }

  return {
    generated_at: nowIso(),
    subscriptions,
    totals: {
      workspaces: workspaces.length,
      events: eventTotal,
      subscriptions: subscriptions.length,
      lag: lagSum,
      oldest_age_seconds: oldestAge,
      errors: Number(db.prepare('SELECT COUNT(*) AS count FROM event_consumer_errors').get()?.count ?? 0),
    },
    workspaces,
  };
}

/** 持续 watch：按间隔反复 runOnce，Ctrl+C 结束。 */
export function watch({ consumerIds = null, limit = 200, intervalMs = 2000, onCycle = () => {} } = {}) {
  let stopped = false;
  let timer = null;
  const tick = () => {
    if (stopped) return;
    try {
      const report = runOnce({ consumerIds, limit });
      onCycle(report);
    } catch (error) {
      onCycle({ error: error instanceof Error ? error.message : String(error) });
    }
    timer = setTimeout(tick, intervalMs);
  };
  tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}