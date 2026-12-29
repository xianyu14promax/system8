import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Dialog } from './overlays';
import { useToast } from './toast';
import {
  useAgentBots,
  useChatRuntime,
  useCreateAgentBot,
  useUpdateAgentBot,
  type AgentBot,
  type ChatPermission,
  type ChatRuntimeOption,
} from '../lib/queries';
import { harnessLabelOf, validateHarnessModel } from '../lib/multiharness';

function errText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** 本机 Agent 管理：五种引擎统一入口，未就绪引擎只展示说明不可创建。 */
export function LocalAgentsPanel() {
  const runtime = useChatRuntime();
  const bots = useAgentBots();
  const createBot = useCreateAgentBot();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [harness, setHarness] = useState('');
  const [workdir, setWorkdir] = useState('');
  const [permission, setPermission] = useState<ChatPermission>('read-only');
  const [model, setModel] = useState('');
  const [prompt, setPrompt] = useState('');
  const [saving, setSaving] = useState(false);

  const items = runtime.data?.items ?? [];
  const installed = items.filter((item) => item.installed);
  const defaultHarness = runtime.data?.default_harness || '';
  const currentEngine = installed.find((item) => item.harness === harness) || null;

  useEffect(() => {
    if (!open || harness) return;
    const fallback = installed.find((item) => item.harness === defaultHarness && item.usable) || installed.find((item) => item.usable);
    if (fallback) setHarness(fallback.harness);
  }, [open, harness, installed, defaultHarness]);

  const resetForm = () => {
    setName('');
    setHarness('');
    setWorkdir('');
    setPermission('read-only');
    setModel('');
    setPrompt('');
  };

  const closeDialog = () => {
    if (saving) return;
    setOpen(false);
    resetForm();
  };

  const submit = async () => {
    const cleanName = name.trim();
    const cleanDir = workdir.trim();
    const cleanModel = model.trim();
    if (!cleanName) { toast.push('先给这个本机 Agent 起个名字。', 'error', '还差名字'); return; }
    if (!cleanDir) { toast.push('填一个它能工作的目录。', 'error', '还差工作目录'); return; }
    if (!currentEngine) { toast.push('请选择一个本机引擎。', 'error', '还没选引擎'); return; }
    if (!currentEngine.usable) { toast.push(currentEngine.note || '该引擎启动未就绪，先修复本机安装。', 'error', '启动未就绪'); return; }
    if (cleanModel && !validateHarnessModel(harness, cleanModel)) { toast.push('模型名不能包含空格或特殊符号', 'error', '模型名不合法'); return; }
    setSaving(true);
    try {
      await createBot.mutateAsync({ name: cleanName, harness: harness as AgentBot['harness'], workdir: cleanDir, permission, model: cleanModel, prompt: prompt.trim() });
      void queryClient.invalidateQueries({ queryKey: ['chat', 'agent-catalog'] });
      toast.push(`${cleanName} 已创建，可在会话里 @ 它干活。`, 'ok', '已创建');
      setOpen(false);
      resetForm();
    } catch (error) {
      toast.push(errText(error, '创建失败'), 'error', '创建失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="agent-panel" data-testid="local-agents-panel">
      <div className="agent-panel-head">
        <span className="tag">本机 Agent</span>
        <span className="tiny muted">五个本机引擎统一管理；未安装的不显示，启动未就绪的灰显并说明原因</span>
        <button type="button" className="btn btn-sm" data-testid="local-agent-new-btn" onClick={() => setOpen(true)}>新建本机 Agent</button>
      </div>
      {(bots.data?.items?.length ?? 0) === 0 ? (
        <div className="tiny muted" style={{ padding: '12px 14px' }}>还没有本机 Agent。新建一个后，在会话里 @ 它就能直接干活。</div>
      ) : (
        <div className="table-wrap">
          <table className="table" data-testid="local-agents-table">
            <thead>
              <tr>
                <th>名称</th>
                <th>引擎</th>
                <th>权限</th>
                <th>工作目录</th>
                <th>模型（留空跟随引擎配置）</th>
              </tr>
            </thead>
            <tbody>
              {(bots.data?.items ?? []).map((bot) => (
                <tr key={bot.id} data-testid={`local-agent-row-${bot.name}`}>
                  <td>{bot.name}</td>
                  <td>{harnessLabelOf(bot.harness, bot.harness_label)}</td>
                  <td>{bot.permission === 'workspace' ? '可改工作区' : '只读'}</td>
                  <td className="mono tiny">{bot.workdir}</td>
                  <td><BotModelCell bot={bot} modelInfo={items.find((item) => item.harness === bot.harness)} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Dialog
        open={open}
        title="新建本机 Agent"
        kicker="连接 · 本机引擎"
        onClose={closeDialog}
        footer={(
          <div className="row-between">
            <button type="button" className="btn btn-quiet" onClick={closeDialog} disabled={saving}>取消</button>
            <button type="button" className="btn btn-primary" data-testid="local-agent-submit" disabled={saving || !currentEngine?.usable} onClick={() => void submit()}>{saving ? '创建中…' : '创建'}</button>
          </div>
        )}
      >
        <div className="form-grid">
          <label className="field">
            <span className="field-label">名称</span>
            <input className="input" data-testid="local-agent-name" value={name} placeholder="例如：Codex 助手" onChange={(event) => setName(event.target.value)} />
          </label>
          <label className="field">
            <span className="field-label">引擎</span>
            <select className="input" data-testid="local-agent-engine" value={harness} onChange={(event) => { setHarness(event.target.value); setModel(''); }}>
              {installed.length === 0 && <option value="">未检测到本机引擎</option>}
              {installed.map((item) => (
                <option key={item.harness} value={item.harness} disabled={!item.usable}>
                  {harnessLabelOf(item.harness, item.label)}{item.usable ? '' : '（启动未就绪）'}
                </option>
              ))}
            </select>
            {currentEngine && (
              <span className="tiny muted" data-testid="local-agent-engine-note">
                {currentEngine.usable ? (currentEngine.note || '已就绪') : (currentEngine.note || '启动未就绪')}
              </span>
            )}
          </label>
          <label className="field">
            <span className="field-label">工作目录</span>
            <input className="input mono" data-testid="local-agent-workdir" value={workdir} placeholder="白名单内的本机工作目录" onChange={(event) => setWorkdir(event.target.value)} />
          </label>
          <label className="field">
            <span className="field-label">权限档位</span>
            <select className="input" data-testid="local-agent-permission" value={permission} onChange={(event) => setPermission(event.target.value as ChatPermission)}>
              <option value="read-only">只读</option>
              <option value="workspace">可改工作区</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">模型（可留空，跟随引擎配置）</span>
            <input className="input mono" data-testid="local-agent-model" list="local-agent-model-list" value={model} placeholder={currentEngine?.default_model || '默认（跟随引擎配置）'} onChange={(event) => setModel(event.target.value)} />
            <datalist id="local-agent-model-list">
              {(currentEngine?.model_options ?? []).map((option) => <option key={option.key} value={option.key}>{option.label}</option>)}
            </datalist>
          </label>
          <label className="field">
            <span className="field-label">提示词（可选）</span>
            <textarea className="input" data-testid="local-agent-prompt" rows={3} value={prompt} placeholder="给这个 Agent 的固定职责说明" onChange={(event) => setPrompt(event.target.value)} />
          </label>
        </div>
      </Dialog>
    </div>
  );
}

function BotModelCell({ bot, modelInfo }: { bot: AgentBot; modelInfo?: ChatRuntimeOption }) {
  const update = useUpdateAgentBot(bot.id);
  const toast = useToast();
  const queryClient = useQueryClient();
  const [value, setValue] = useState(bot.model || '');
  const [busy, setBusy] = useState(false);
  useEffect(() => { setValue(bot.model || ''); }, [bot.model]);
  const modelOptions = modelInfo?.model_options ?? [];
  const defaultModel = modelInfo?.default_model || '';
  const save = async () => {
    const next = value.trim();
    if (next === String(bot.model || '')) return;
    if (next && !validateHarnessModel(bot.harness, next)) {
      toast.push('模型名不能包含空格或特殊符号', 'error', '模型名不合法');
      return;
    }
    setBusy(true);
    try {
      await update.mutateAsync({ model: next });
      void queryClient.invalidateQueries({ queryKey: ['chat', 'agent-catalog'] });
      toast.push(`${bot.name} 的模型已保存。`, 'ok', '模型已更新');
    } catch (error) {
      toast.push(errText(error, '模型保存失败'), 'error', '保存失败');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <input
        className="input mono"
        data-testid={`local-agent-model-${bot.name}`}
        list={`local-agent-models-${bot.id}`}
        value={value}
        disabled={busy}
        placeholder={defaultModel || '默认（跟随引擎配置）'}
        onChange={(event) => setValue(event.target.value)}
        onBlur={() => void save()}
        onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}
      />
      <datalist id={`local-agent-models-${bot.id}`}>
        {modelOptions.map((option) => <option key={option.key} value={option.key}>{option.label}</option>)}
      </datalist>
    </>
  );
}