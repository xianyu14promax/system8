import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { SessionGroupedList } from '../components/SessionOverview';
import { useAgentBots, useChatModels, useChatRuntime, useThreads, type ChatConversation } from '../lib/queries';
import { api } from '../lib/api';
import { harnessLabelOf } from '../lib/multiharness';
import '../styles/hubhome.css';

/* 统一会话总览：一套会话流，按状态分组（等你回 / 在干 / 最近），底部一句话直接派活。 */
export function Home() {
  const navigate = useNavigate();
  const threads = useThreads();
  const models = useChatModels();
  const bots = useAgentBots();
  const runtime = useChatRuntime();
  const [q, setQ] = useState('');
  const [prompt, setPrompt] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  const items = threads.data?.items ?? [];
  const counts = threads.data?.counts;
  const keyword = q.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!keyword) return items;
    return items.filter((item) => `${item.title} ${item.last_message_preview ?? ''} ${(item.member_names ?? []).join(' ')} ${item.session_state_label ?? ''}`.toLowerCase().includes(keyword));
  }, [items, keyword]);

  const modelOptions = models.data?.items ?? [];
  const botOptions = bots.data?.items ?? [];
  const defaultHarness = runtime.data?.default_harness || '';
  const defaultEngine = (runtime.data?.items ?? []).find((item) => item.harness === defaultHarness && item.usable);
  /* 执行者候选：默认引擎优先（它才能真的干活），其次其他本机 CLI bot，没有可用 CLI 才回落到纯模型 */
  const executorOptions = useMemo(() => {
    const cliOptions = botOptions.map((bot) => ({
      key: `bot:${bot.id}`,
      kind: 'cli' as const,
      label: `${bot.name}（本机 ${harnessLabelOf(bot.harness, bot.harness_label)}）`,
      bot_id: bot.id,
      harness: bot.harness || '',
      model: '',
    }));
    const hasDefaultBot = cliOptions.some((item) => item.harness === defaultHarness);
    const engineDefault = defaultEngine && !hasDefaultBot ? [{
      key: `engine:${defaultEngine.harness}`,
      kind: 'engine' as const,
      label: `默认引擎：${harnessLabelOf(defaultEngine.harness, defaultEngine.label)}（直接开新会话）`,
      bot_id: '',
      harness: defaultEngine.harness,
      model: '',
    }] : [];
    return [
      ...engineDefault,
      ...cliOptions,
      ...modelOptions.map((model) => ({ key: `model:${model.key}`, kind: 'model' as const, label: `${model.label}（纯模型）`, bot_id: '', harness: '', model: model.key })),
    ];
  }, [botOptions, modelOptions, defaultHarness, defaultEngine]);
  const [executorKey, setExecutorKey] = useState('');
  const [executorTouched, setExecutorTouched] = useState(false);
  useEffect(() => {
    if (executorOptions.length === 0) return;
    if (executorTouched && executorOptions.some((item) => item.key === executorKey)) return;
    if (!executorTouched) {
      // 默认跟随运行时 default_harness：有同引擎 bot 优先它，否则用默认引擎直开，再否则第一个 CLI / 纯模型
      const target = executorOptions.find((item) => item.kind === 'engine' && item.harness === defaultHarness)
        || executorOptions.find((item) => item.kind === 'cli' && item.harness === defaultHarness)
        || executorOptions.find((item) => item.kind === 'cli')
        || executorOptions[0];
      const nextKey = target.key;
      if (nextKey !== executorKey) setExecutorKey(nextKey);
      return;
    }
    if (!executorOptions.some((item) => item.key === executorKey)) setExecutorKey(executorOptions[0].key);
  }, [executorOptions, executorKey, executorTouched, defaultHarness]);
  const selectedExecutor = executorOptions.find((item) => item.key === executorKey) || executorOptions[0] || null;
  const canDispatch = Boolean(selectedExecutor);

  const dispatch = async () => {
    const clean = prompt.trim();
    if (!clean || sending) return;
    if (!selectedExecutor) {
      setError('还没有可用的模型或本机 Agent，先选一个默认模型或添加本机 Agent。');
      return;
    }
    setError('');
    setSending(true);
    try {
      const members = selectedExecutor.kind === 'cli'
        ? [{ bot_id: selectedExecutor.bot_id }]
        : selectedExecutor.kind === 'engine'
          ? []
          : [{ model: selectedExecutor.model, name: selectedExecutor.model.split('/').slice(1).join('/') || selectedExecutor.model }];
      const created = await api.post<ChatConversation>('/api/v1/chat/conversations', {
        members,
        // 只选模型成员时才传会话默认模型；选 CLI bot / 默认引擎时不混入 API 模型
        ...(selectedExecutor.kind === 'model' ? { model: selectedExecutor.model } : {}),
      });
      setPrompt('');
      const wsId = created.workspace_id || created.id;
      navigate(`/tasks/${encodeURIComponent(wsId)}?chat=${encodeURIComponent(created.id)}&send=${encodeURIComponent(clean)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建会话失败');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="hh hh--unified" data-testid="home-overview">
      <header className="hh-head">
        <div className="hh-head-main">
          <h1>任务</h1>
          <p className="hh-overview-sub" data-testid="home-overview-sub">
            {counts ? `共 ${counts.total} 条会话 · 等你回 ${counts.needs_input ?? 0} · 在干 ${counts.working ?? 0}` : '正在读取会话…'}
          </p>
        </div>
        <div className="hh-head-right">
          <input
            className="hh-overview-search"
            data-testid="home-session-search"
            value={q}
            aria-label="搜索会话"
            placeholder="搜索会话"
            onChange={(event) => setQ(event.target.value)}
          />
        </div>
      </header>

      <div className="hh-overview-list" data-testid="home-session-list">
        {threads.isLoading && items.length === 0 && <div className="so-empty">正在读取会话…</div>}
        {!threads.isLoading && items.length === 0 && <div className="so-empty">还没有会话。在下面说一句，直接开工。</div>}
        {items.length > 0 && filtered.length === 0 && <div className="so-empty">没有匹配的会话，换个关键词试试。</div>}
        {filtered.length > 0 && <SessionGroupedList items={filtered} />}
      </div>

      <div className="hh-dispatch" data-testid="home-dispatch">
        <div className="hh-dispatch-box">
          <textarea
            className="hh-dispatch-input"
            data-testid="home-dispatch-input"
            rows={2}
            value={prompt}
            placeholder="说件事直接派活，回车就开工…"
            aria-label="说件事直接派活"
            onChange={(event) => { setPrompt(event.target.value); if (error) setError(''); }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void dispatch();
              }
            }}
          />
          <button type="button" className="btn btn-primary" data-testid="home-dispatch-send" disabled={sending || !prompt.trim()} onClick={() => void dispatch()}>
            {sending ? '开工中…' : '派活'}
          </button>
        </div>
        <div className="hh-dispatch-bar">
          <label className="hh-dispatch-exec">
            <span>执行者</span>
            <select
              data-testid="home-dispatch-executor"
              value={selectedExecutor?.key || ''}
              onChange={(event) => { setExecutorTouched(true); setExecutorKey(event.target.value); }}
              disabled={executorOptions.length === 0}
            >
              {executorOptions.length === 0 && <option value="">还没有可用执行者</option>}
              {executorOptions.map((item) => (
                <option key={item.key} value={item.key}>{item.label}</option>
              ))}
            </select>
          </label>
          {!canDispatch && models.data && bots.data && (
            <span className="hh-dispatch-hint" data-testid="home-dispatch-hint">
              <span>还没有可用的模型或本机 Agent。</span>
              <Link to="/models" className="hh-link">选择默认模型 →</Link>
              <Link to="/agents" className="hh-link">添加本机 Agent →</Link>
            </span>
          )}
        </div>
        {error && <div className="hh-dispatch-err" role="alert">{error}</div>}
      </div>
    </div>
  );
}
