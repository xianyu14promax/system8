import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { useToast } from './toast';
import { useSyncRun, useSyncStatus, type ChatHarness, type SyncRunItemResult, type SyncRunResult } from '../lib/queries';
import { HARNESS_ORDER, harnessLabelOf } from '../lib/multiharness';

type SyncItemKey = 'mcp' | 'skills' | 'prompt';
type EnginePick = { enabled: boolean; items: Record<SyncItemKey, boolean> };

const ITEM_LABELS: Record<SyncItemKey, string> = {
  mcp: 'MCP',
  skills: '技能',
  prompt: '提示词',
};

const ITEM_ORDER: SyncItemKey[] = ['mcp', 'skills', 'prompt'];

const STATUS_WORD: Record<string, string> = {
  ok: '成功',
  applied: '成功',
  synced: '成功',
  written: '成功',
  partial: '部分成功',
  skipped: '跳过',
  removed: '已移除',
  absent: '无需处理',
  failed: '失败',
  error: '失败',
};

function statusWord(status: string): string {
  return STATUS_WORD[status] || status || '未知';
}

function itemDetailText(item: SyncRunItemResult): string {
  const msg = String(item.message || '').trim();
  if (!msg) return '';
  if (item.status === 'failed' || item.status === 'error') return `：${msg}`;
  if (item.status === 'synced' || item.status === 'removed' || item.status === 'applied' || item.status === 'ok') return '';
  return `（${msg}）`;
}

function errText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * 跨引擎能力同步：MCP / Skills / 提示词对齐到本机五家 CLI 的全局配置。
 * 五个引擎逐行展示目标路径与三项勾选框；视觉沿用连接页既有卡片与中性描边。
 */
export function CrossEngineSyncCard() {
  const statusQuery = useSyncStatus();
  const syncRun = useSyncRun();
  const toast = useToast();
  const data = statusQuery.data;

  const [picks, setPicks] = useState<Record<string, EnginePick>>({});
  const [backupId, setBackupId] = useState('');
  const [result, setResult] = useState<SyncRunResult | null>(null);
  const resultRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (result && resultRef.current) resultRef.current.scrollIntoView({ block: 'nearest', behavior: 'auto' });
  }, [result]);

  const engines = useMemo(() => {
    const byHarness = new Map((data?.engines ?? []).map((item) => [item.harness, item]));
    return HARNESS_ORDER.map((harness) => byHarness.get(harness)).filter((item): item is NonNullable<typeof item> => Boolean(item));
  }, [data]);

  useEffect(() => {
    if (!data) return;
    const next: Record<string, EnginePick> = {};
    const defaults = {
      mcp: data.default_items?.mcp !== false,
      skills: data.default_items?.skills !== false,
      prompt: data.default_items?.prompt === true,
    };
    for (const engine of data.engines || []) {
      next[engine.harness] = {
        enabled: Boolean(engine.installed),
        items: {
          mcp: Boolean(engine.targets?.mcp?.supported) && defaults.mcp,
          skills: Boolean(engine.targets?.skills?.supported) && defaults.skills,
          prompt: Boolean(engine.targets?.prompt?.supported) && defaults.prompt,
        },
      };
    }
    setPicks(next);
  }, [data?.home, data?.ledger_file, engines.length]);

  useEffect(() => {
    const backups = data?.backups ?? [];
    if (!backups.some((item) => item.id === backupId)) setBackupId(backups[0]?.id || '');
  }, [data?.backups, backupId]);

  const choosePlan = () => {
    const chosen: ChatHarness[] = [];
    const engineItems: Record<string, Record<SyncItemKey, boolean>> = {};
    for (const engine of engines) {
      const pick = picks[engine.harness];
      if (!pick?.enabled || !engine.installed) continue;
      const enabledItems: Record<SyncItemKey, boolean> = { mcp: false, skills: false, prompt: false };
      for (const key of ITEM_ORDER) {
        if (pick.items[key] && engine.targets?.[key]?.supported) enabledItems[key] = true;
      }
      if (!ITEM_ORDER.some((key) => enabledItems[key])) continue;
      chosen.push(engine.harness);
      engineItems[engine.harness] = enabledItems;
    }
    return { engines: chosen, engineItems };
  };

  const plan = choosePlan();
  const canSync = plan.engines.length > 0 && !syncRun.isPending;

  const toggleEngine = (harness: string, checked: boolean) => {
    setPicks((prev) => ({ ...prev, [harness]: { ...(prev[harness] || { enabled: false, items: { mcp: false, skills: false, prompt: false } }), enabled: checked } }));
  };

  const toggleItem = (harness: string, key: SyncItemKey, checked: boolean) => {
    setPicks((prev) => {
      const cur = prev[harness] || { enabled: true, items: { mcp: false, skills: false, prompt: false } };
      return { ...prev, [harness]: { ...cur, items: { ...cur.items, [key]: checked } } };
    });
  };

  const runAction = async (action: 'sync' | 'remove') => {
    if (!plan.engines.length) { toast.push('先勾选要操作的引擎，并至少勾选该引擎的 MCP / Skills / 提示词 之一。', 'error', '还没选引擎或能力项'); return; }
    try {
      const res = await syncRun.mutateAsync({ action, engines: plan.engines, engine_items: plan.engineItems });
      setResult(res);
      const failCount = res.results.reduce((sum, engine) => sum + engine.items.filter((item) => item.status === 'failed' || item.status === 'error').length, 0);
      const skipCount = res.results.reduce((sum, engine) => sum + engine.items.filter((item) => item.status === 'skipped' || item.status === 'partial').length, 0);
      if (failCount > 0) toast.push(`有 ${failCount} 项失败，明细见下方。`, 'error', '部分失败');
      else if (skipCount > 0) toast.push(`已完成，${skipCount} 项按冲突/未支持/无需处理跳过。`, 'ok', '同步完成');
      else toast.push(action === 'sync' ? '已同步到所选引擎，并在写入前留了备份。' : '已从所选引擎移除 System8 同步项。', 'ok', action === 'sync' ? '同步完成' : '移除完成');
    } catch (error) {
      toast.push(errText(error, action === 'sync' ? '同步失败' : '移除失败'), 'error', '操作失败');
    }
  };

  const restore = async () => {
    try {
      const res = await syncRun.mutateAsync({ action: 'restore', backup_id: backupId });
      setResult(res);
      toast.push('已恢复到所选同步前备份。', 'ok', '恢复完成');
    } catch (error) {
      toast.push(errText(error, '恢复失败'), 'error', '恢复失败');
    }
  };

  return (
    <div className="agent-panel sync-card" data-testid="cross-engine-sync-card">
      <div className="agent-panel-head">
        <span className="tag">跨引擎能力同步</span>
        <span className="tiny muted">把 MCP、技能和提示词同步到本机各 CLI 的全局配置。写入前自动备份，可随时恢复。</span>
      </div>
      {statusQuery.isLoading && <div className="tiny muted" style={{ padding: '12px 14px' }}>正在读取各引擎配置位置…</div>}
      {statusQuery.isError && (
        <div className="tiny muted" style={{ padding: '12px 14px' }}>
          读取同步状态失败：{errText(statusQuery.error, '请稍后重试')}
          <button type="button" className="btn btn-sm" style={{ marginLeft: 8 }} onClick={() => statusQuery.refetch()}>重试</button>
        </div>
      )}
      {data && (
        <>
          <div className="tiny muted sync-intro-note">每家默认只勾选 MCP 与 Skills；提示词默认不勾选（避免影响全局）。可勾选的历史项仅展示旧备份，不会自动写入。</div>
          <div className="table-wrap">
            <table className="table sync-engines-table" data-testid="sync-engines-table">
              <thead>
                <tr>
                  <th>启用</th>
                  <th>引擎</th>
                  <th>状态</th>
                  <th>目标路径</th>
                  <th>MCP</th>
                  <th>Skills</th>
                  <th>提示词</th>
                </tr>
              </thead>
              <tbody>
                {engines.map((engine) => {
                  const pick = picks[engine.harness] || { enabled: false, items: { mcp: false, skills: false, prompt: false } };
                  return (
                    <tr key={engine.harness} data-testid={`sync-engine-row-${engine.harness}`}>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`选择 ${engine.label} 参与同步`}
                          data-testid={`sync-engine-check-${engine.harness}`}
                          checked={Boolean(pick.enabled)}
                          disabled={!engine.installed}
                          onChange={(event) => toggleEngine(engine.harness, event.target.checked)}
                        />
                      </td>
                      <td className="sync-engine-name" data-testid={`sync-engine-name-${engine.harness}`}>{engine.label || harnessLabelOf(engine.harness)}</td>
                      <td className="tiny muted" data-testid={`sync-engine-status-${engine.harness}`}>
                        {engine.installed ? (engine.note || (engine.usable ? '已就绪' : '当前不可用')) : `未安装：${engine.note || '未检测到'}`}
                      </td>
                      <td className="sync-engine-paths">
                        {ITEM_ORDER.map((key) => {
                          const target = engine.targets?.[key];
                          if (!target) return null;
                          return (
                            <div key={key} className="sync-path-line" data-testid={`sync-path-${engine.harness}-${key}`}>
                              <span className="tiny muted">{ITEM_LABELS[key]}：</span>
                              {target.supported
                                ? <span className="mono tiny">{target.path}</span>
                                : <span className="tiny muted">{target.note || '该引擎不支持此项全局同步'}</span>}
                            </div>
                          );
                        })}
                      </td>
                      {ITEM_ORDER.map((key) => {
                        const supported = Boolean(engine.targets?.[key]?.supported);
                        return (
                          <td key={key}>
                            <input
                              type="checkbox"
                              aria-label={`${engine.label} 同步${ITEM_LABELS[key]}`}
                              data-testid={`sync-item-${engine.harness}-${key}`}
                              checked={Boolean(pick.items[key]) && supported}
                              disabled={!engine.installed || !supported}
                              title={supported ? `同步${ITEM_LABELS[key]}到 ${engine.label}` : (engine.targets?.[key]?.note || '该引擎不支持此项全局同步')}
                              onChange={(event) => toggleItem(engine.harness, key, event.target.checked)}
                            />
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="sync-actions">
            <button type="button" className="wsx-btn wsx-btn--sm" data-testid="sync-run-btn" disabled={syncRun.isPending || !canSync} onClick={() => void runAction('sync')}>
              {syncRun.isPending && syncRun.variables?.action === 'sync' ? '同步中…' : '同步到已选引擎'}
            </button>
            <button type="button" className="wsx-btn wsx-btn--sm" data-testid="sync-remove-btn" disabled={syncRun.isPending || !canSync} onClick={() => void runAction('remove')}>
              {syncRun.isPending && syncRun.variables?.action === 'remove' ? '移除中…' : '从已选引擎移除 System8 同步项'}
            </button>
            <span className="sync-actions-gap" />
            <select
              className="input sync-backup-select"
              aria-label="选择同步前备份"
              data-testid="sync-backup-select"
              value={backupId}
              disabled={syncRun.isPending || (data.backups?.length ?? 0) === 0}
              onChange={(event) => setBackupId(event.target.value)}
            >
              {(data.backups ?? []).length === 0 && <option value="">暂无同步前备份</option>}
              {(data.backups ?? []).map((backup, index) => (
                <option key={backup.id} value={backup.id}>{index === 0 ? '最近备份' : '备份'} · {backup.created_at} · {backup.files} 个文件</option>
              ))}
            </select>
            <button type="button" className="wsx-btn wsx-btn--sm" data-testid="sync-restore-btn" disabled={syncRun.isPending || !backupId} onClick={() => void restore()}>
              {syncRun.isPending && syncRun.variables?.action === 'restore' ? '恢复中…' : '恢复上次同步前备份'}
            </button>
          </div>
          {result && (
            <div ref={resultRef} className="sync-result" data-testid="sync-result-panel">
              <div className="sync-result-head">
                <strong>{result.action === 'restore' ? '恢复结果' : result.action === 'remove' ? '移除结果' : '同步结果'}</strong>
                {result.restored_count !== undefined && <span className="tiny muted">已恢复 {result.restored_count} 项</span>}
              </div>
              {result.results?.length > 0 && (
                <ul className="sync-result-list">
                  {result.results.map((engine) => (
                    <li key={engine.harness} className="sync-result-line" data-testid={`sync-result-engine-${engine.harness}`}>
                      <span className="sync-result-engine">{engine.label || harnessLabelOf(engine.harness)}</span>
                      {engine.items.map((item, index) => {
                        const isFail = item.status === 'failed' || item.status === 'error';
                        return (
                          <Fragment key={`${item.kind}-${index}`}>
                            {index > 0 && <span className="sync-result-sep" aria-hidden="true">·</span>}
                            <span
                              className={`sync-result-item${isFail ? ' is-fail' : ''}`}
                              data-testid={`sync-result-item-${engine.harness}-${item.kind}`}
                            >
                              {ITEM_LABELS[item.kind as SyncItemKey] || item.kind}：{statusWord(item.status)}
                              <span className={isFail ? 'sync-result-reason is-fail' : 'sync-result-reason'}>{itemDetailText(item)}</span>
                            </span>
                          </Fragment>
                        );
                      })}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <details className="sync-ledger-details">
            <summary className="tiny muted">同步选项详情</summary>
            <div className="tiny muted">默认引擎：{harnessLabelOf(data.default_harness, data.default_harness)} · 个人 MCP 配置 {data.mcp_count ?? 0} 条（密钥已脱敏）</div>
          </details>
        </>
      )}
    </div>
  );
}