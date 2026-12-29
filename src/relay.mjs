#!/usr/bin/env node
import { registerSubscriber, runOnce, reconcile, watch } from './event-relay.mjs';
import { deliveryMatch } from './subscribers/delivery-match.mjs';

/**
 * relay：事件派发器。
 *   node src/relay.mjs --once                 跑一遍就退
 *   node src/relay.mjs --once --json          机器可读输出
 *   node src/relay.mjs --watch --interval=2000 常驻，按间隔反复跑
 *   node src/relay.mjs --reconcile            只重算投影，不推进任何位点
 */

registerSubscriber(deliveryMatch);

function parseArgs(argv) {
  const args = { mode: 'once', intervalMs: 2000, limit: 200, consumerIds: null, json: false };
  for (const raw of argv.slice(2)) {
    if (raw === '--once') args.mode = 'once';
    else if (raw === '--watch') args.mode = 'watch';
    else if (raw === '--reconcile') args.mode = 'reconcile';
    else if (raw === '--json') args.json = true;
    else if (raw.startsWith('--interval=')) args.intervalMs = Math.max(200, Number(raw.split('=')[1]) || 2000);
    else if (raw.startsWith('--limit=')) args.limit = Math.min(Math.max(Number(raw.split('=')[1]) || 200, 1), 300);
    else if (raw.startsWith('--consumer=')) args.consumerIds = raw.split('=')[1].split(',').map((item) => item.trim()).filter(Boolean);
  }
  return args;
}

function stamp() {
  return new Date().toISOString();
}

function printReport(report) {
  for (const consumer of report.consumers ?? []) {
    for (const item of consumer.workspaces) {
      if (item.scanned === 0 && item.acked_to === item.before) continue;
      console.log(
        `[relay ${report.started_at}] consumer=${consumer.consumer_id} ws=${item.workspace_id} ` +
        `before=${item.before} scanned=${item.scanned} handled=${item.handled} skipped=${item.skipped} ` +
        `acked=${item.acked_to}${item.error ? ` ERROR seq=${item.error.seq} ${item.error.message}` : ''}`,
      );
    }
    console.log(
      `[relay ${report.started_at}] consumer=${consumer.consumer_id} 处理 ${consumer.handled} 条 · 扫描 ${consumer.scanned} 条 · ` +
      `错误 ${consumer.errors} 个工作`,
    );
  }
}

const args = parseArgs(process.argv);

if (process.argv.includes('--register-only')) {
  console.log(`[relay ${stamp()}] 已登记订阅：${deliveryMatch.id}（${deliveryMatch.eventTypes.join(', ')}）· 未消费任何事件`);
  process.exit(0);
}

if (args.mode === 'reconcile') {
  const report = reconcile({ consumerIds: args.consumerIds });
  if (args.json) console.log(JSON.stringify({ mode: 'reconcile', report }, null, 2));
  else {
    for (const consumer of report.consumers) {
      console.log(`[relay ${stamp()}] reconcile consumer=${consumer.consumer_id} 工作 ${consumer.workspaces} 个 · 投影 ${consumer.rows} 行（位点未推进）`);
    }
  }
  process.exit(0);
}

if (args.mode === 'watch') {
  console.log(`[relay ${stamp()}] watch 启动 · interval=${args.intervalMs}ms · limit=${args.limit}`);
  let stop = null;
  const stopFn = watch({
    consumerIds: args.consumerIds,
    limit: args.limit,
    intervalMs: args.intervalMs,
    onCycle: (report) => {
      if (report.error) {
        console.error(`[relay ${stamp()}] 本轮失败：${report.error}`);
        return;
      }
      const handled = (report.consumers ?? []).reduce((sum, item) => sum + item.handled, 0);
      if (handled > 0) {
        if (args.json) console.log(JSON.stringify(report));
        else printReport(report);
      }
    },
  });
  stop = stopFn;
  process.on('SIGINT', () => {
    console.log(`[relay ${stamp()}] 收到 SIGINT，停止`);
    stop();
    process.exit(0);
  });
} else {
  const report = runOnce({ consumerIds: args.consumerIds, limit: args.limit });
  const handled = report.consumers.reduce((sum, item) => sum + item.handled, 0);
  const errors = report.consumers.reduce((sum, item) => sum + item.errors, 0);
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
    console.log(`[relay ${report.finished_at}] 合计处理 ${handled} 条 · 失败工作 ${errors} 个`);
  }
  process.exit(errors > 0 ? 2 : 0);
}