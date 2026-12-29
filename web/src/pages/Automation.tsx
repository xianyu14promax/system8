import { useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHead, Loading, ErrorState } from '../components/ui';
import { Dialog } from '../components/overlays';
import { useToast } from '../components/toast';
import {
  useAutomationRules,
  useAutomationRuns,
  useCreateAutomationRule,
  useDeleteAutomationRule,
  useTeamMembers,
  useUpdateAutomationRule,
  type AutomationRule,
  type AutomationRun,
} from '../lib/queries';
import { formatDate, relativeTime, teamName } from '../lib/format';
import type { TeamMember } from '../lib/types';
import '../styles/team.css';
import '../styles/automation.css';

/* 自动化：事件驱动的规则表 + 可追溯的运行记录。
   没有“黑盒自动”：每条规则说清楚「当什么发生、就做什么」，每次触发都能在下方看到结果。 */

const ROLE_LABEL: Record<string, string> = {
  contributor: '参与人',
  reviewer: '评审人',
  observer: '观察者',
};

const VISIBILITY_CONDITION: Record<string, string> = {
  team: '仅共享给团队',
  company: '仅共享给全公司',
};

const RUN_STATUS: Record<string, { label: string; tone: string }> = {
  done: { label: '已执行', tone: 'ok' },
  skipped: { label: '已跳过', tone: 'muted' },
  failed: { label: '失败', tone: 'danger' },
};

type RuleForm = {
  name: string;
  trigger_event: string;
  condition_visibility: string;
  action_type: string;
  person_id: string;
  role: string;
};

const EMPTY_FORM: RuleForm = {
  name: '',
  trigger_event: 'delivery.submitted',
  condition_visibility: 'team',
  action_type: 'notify_team',
  person_id: '',
  role: 'contributor',
};

function memberName(people: TeamMember[], personId: string | undefined) {
  if (!personId) return '成员';
  return people.find((item) => item.account === personId)?.name ?? personId;
}

function ruleAction(rule: AutomationRule, people: TeamMember[]) {
  if (rule.action_type === 'notify_person') return `通知 ${memberName(people, rule.action_config?.person_id)}`;
  if (rule.action_type === 'add_member') {
    const role = ROLE_LABEL[rule.action_config?.role ?? 'contributor'] ?? '参与人';
    return `把 ${memberName(people, rule.action_config?.person_id)} 加为${role}`;
  }
  return rule.action_label;
}

function formFromRule(rule?: AutomationRule): RuleForm {
  if (!rule) return EMPTY_FORM;
  return {
    name: rule.name,
    trigger_event: rule.trigger_event,
    condition_visibility: rule.condition?.visibility ?? '',
    action_type: rule.action_type,
    person_id: rule.action_config?.person_id ?? '',
    role: rule.action_config?.role ?? 'contributor',
  };
}

function RuleDialog({
  rule,
  triggers,
  actions,
  people,
  onClose,
}: {
  rule?: AutomationRule;
  triggers: Array<{ key: string; label: string }>;
  actions: Array<{ key: string; label: string }>;
  people: TeamMember[];
  onClose: () => void;
}) {
  const editing = Boolean(rule);
  const createRule = useCreateAutomationRule();
  const updateRule = useUpdateAutomationRule();
  const toast = useToast();
  const [form, setForm] = useState<RuleForm>(() => formFromRule(rule));
  const [error, setError] = useState('');
  const needsPerson = form.action_type === 'notify_person' || form.action_type === 'add_member';
  const busy = createRule.isPending || updateRule.isPending;

  const triggerLabel = triggers.find((item) => item.key === form.trigger_event)?.label ?? form.trigger_event;
  const conditionLabel = form.trigger_event === 'workspace.shared' && form.condition_visibility
    ? VISIBILITY_CONDITION[form.condition_visibility] ?? form.condition_visibility
    : '';
  const actionPreview = (() => {
    if (form.action_type === 'notify_person') return `通知 ${form.person_id ? memberName(people, form.person_id) : '（选择成员）'}`;
    if (form.action_type === 'notify_owner') return '通知工作负责人';
    if (form.action_type === 'notify_team') return '通知负责人所在团队';
    if (form.action_type === 'notify_counterpart') return '通知对方成员（分工接收人 / 交接接收人）';
    if (form.action_type === 'add_member') {
      return `把 ${form.person_id ? memberName(people, form.person_id) : '（选择成员）'} 加为${ROLE_LABEL[form.role] ?? '参与人'}`;
    }
    return actions.find((item) => item.key === form.action_type)?.label ?? form.action_type;
  })();

  const submit = async () => {
    setError('');
    const name = form.name.trim();
    if (name.length < 2) {
      setError('请输入规则名称（至少 2 个字）');
      return;
    }
    if (!form.trigger_event) {
      setError('请选择触发事件');
      return;
    }
    if (!form.action_type) {
      setError('请选择自动动作');
      return;
    }
    if (needsPerson && !form.person_id) {
      setError('请选择动作指向的成员');
      return;
    }
    const payload = {
      name,
      trigger_event: form.trigger_event,
      condition: form.trigger_event === 'workspace.shared' && form.condition_visibility
        ? { visibility: form.condition_visibility }
        : undefined,
      action_type: form.action_type,
      action_config: needsPerson
        ? {
          person_id: form.person_id,
          ...(form.action_type === 'add_member' ? { role: form.role } : {}),
        }
        : {},
    };
    try {
      if (rule) {
        await updateRule.mutateAsync({ id: rule.id, ...payload });
        toast.push(`规则「${name}」已更新`, 'ok', '已保存修改');
      } else {
        await createRule.mutateAsync(payload);
        toast.push(`规则「${name}」已启用`, 'ok', '已新建规则');
      }
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : editing ? '保存规则失败' : '新建规则失败');
    }
  };

  return (
    <Dialog
      open
      title={editing ? '编辑自动化规则' : '新建自动化规则'}
      kicker="协作 · 自动化"
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="btn btn-quiet" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className="btn" data-testid="automation-submit" onClick={() => void submit()} disabled={busy}>
            {busy ? '保存中…' : editing ? '保存修改' : '保存并启用'}
          </button>
        </>
      )}
    >
      <div className="stack tm-add-form">
        {error && <div className="tm-form-error" role="alert">{error}</div>}
        <label className="field">
          <span className="field-label">规则名称</span>
          <input
            className="input"
            data-testid="automation-name"
            value={form.name}
            onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
            placeholder="如 交付提交后通知团队"
          />
        </label>
        <div className="tm-form-grid">
          <label className="field">
            <span className="field-label">当</span>
            <select
              className="select"
              data-testid="automation-trigger"
              value={form.trigger_event}
              onChange={(event) => setForm((prev) => {
                const nextTrigger = event.target.value;
                return {
                  ...prev,
                  trigger_event: nextTrigger,
                  condition_visibility: nextTrigger === 'workspace.shared' ? (prev.condition_visibility || 'team') : prev.condition_visibility,
                };
              })}
            >
              {triggers.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
            </select>
          </label>
          {form.trigger_event === 'workspace.shared' && (
            <label className="field">
              <span className="field-label">共享条件</span>
              <select
                className="select"
                data-testid="automation-condition"
                value={form.condition_visibility}
                onChange={(event) => setForm((prev) => ({ ...prev, condition_visibility: event.target.value }))}
              >
                <option value="">任意共享变化</option>
                <option value="team">仅共享给团队</option>
                <option value="company">仅共享给全公司</option>
              </select>
            </label>
          )}
        </div>
        <div className="tm-form-grid">
          <label className="field">
            <span className="field-label">就</span>
            <select
              className="select"
              data-testid="automation-action"
              value={form.action_type}
              onChange={(event) => setForm((prev) => ({ ...prev, action_type: event.target.value }))}
            >
              {actions.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
            </select>
          </label>
          {needsPerson && (
            <label className="field">
              <span className="field-label">成员</span>
              <select
                className="select"
                data-testid="automation-person"
                value={form.person_id}
                onChange={(event) => setForm((prev) => ({ ...prev, person_id: event.target.value }))}
              >
                <option value="">选择成员</option>
                {people.map((person) => (
                  <option key={person.account} value={person.account}>
                    {person.name}（{teamName(person.team)}）
                  </option>
                ))}
              </select>
            </label>
          )}
          {form.action_type === 'add_member' && (
            <label className="field">
              <span className="field-label">加入为</span>
              <select
                className="select"
                data-testid="automation-role"
                value={form.role}
                onChange={(event) => setForm((prev) => ({ ...prev, role: event.target.value }))}
              >
                <option value="contributor">参与人</option>
                <option value="reviewer">评审人</option>
                <option value="observer">观察者</option>
              </select>
            </label>
          )}
        </div>
        <div className="auto-preview" data-testid="automation-preview">
          <span className="auto-preview-key">规则预览</span>
          <p>当「{triggerLabel}{conditionLabel ? ` · ${conditionLabel}` : ''}」发生时，就{actionPreview}。</p>
        </div>
        <div className="ws-dialog-note">
          {editing ? '修改只影响之后发生的事件；已有运行记录保留。' : '保存后只对新发生的事件生效，不回放历史事件；每次触发都会落一条运行记录，可在这里追溯。'}
        </div>
      </div>
    </Dialog>
  );
}

function RunRow({ run }: { run: AutomationRun }) {
  const status = RUN_STATUS[run.status] ?? { label: run.status, tone: 'muted' };
  return (
    <tr data-testid="automation-run-row">
      <td className="auto-run-time" title={formatDate(run.created_at)}>{relativeTime(run.created_at)}</td>
      <td>
        <span className="auto-rule-name">{run.rule_name}</span>
        <span className="auto-sub">{run.trigger_label}</span>
      </td>
      <td>
        {run.workspace_id ? (
          <Link className="tm-link" to={`/work/${encodeURIComponent(run.workspace_id)}`}>
            {run.workspace_title || run.workspace_id}
          </Link>
        ) : '—'}
      </td>
      <td className="auto-muted">{run.action_label}</td>
      <td>
        <span className={`auto-pill auto-pill--${status.tone}`}>{status.label}</span>
        <span className="auto-run-summary" title={run.summary}>{run.summary}</span>
      </td>
    </tr>
  );
}

export function AutomationPage() {
  const rules = useAutomationRules();
  const runs = useAutomationRuns();
  const teamMembers = useTeamMembers();
  const toggleRule = useUpdateAutomationRule();
  const deleteRule = useDeleteAutomationRule();
  const toast = useToast();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<AutomationRule | null>(null);
  const [deletingRule, setDeletingRule] = useState<AutomationRule | null>(null);

  const people = teamMembers.data?.items ?? [];
  const ruleItems = rules.data?.items ?? [];
  const runItems = runs.data?.items ?? [];
  const totals = rules.data?.totals;
  const canManage = Boolean(rules.data?.can_manage);

  const flip = async (rule: AutomationRule) => {
    try {
      await toggleRule.mutateAsync({ id: rule.id, enabled: !rule.enabled });
      toast.push(`规则「${rule.name}」已${rule.enabled ? '停用' : '启用'}`, 'ok', rule.enabled ? '已停用' : '已启用');
    } catch (cause) {
      toast.push(cause instanceof Error ? cause.message : '更新规则失败', 'error', '更新规则失败');
    }
  };

  const confirmDelete = async () => {
    if (!deletingRule) return;
    try {
      await deleteRule.mutateAsync(deletingRule.id);
      toast.push(`规则「${deletingRule.name}」已删除，已有运行记录保留`, 'ok', '已删除规则');
      setDeletingRule(null);
    } catch (cause) {
      toast.push(cause instanceof Error ? cause.message : '删除规则失败', 'error', '删除规则失败');
    }
  };

  return (
    <div className="tm-page auto-page" data-testid="automation-page">
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '协作' }, { label: '自动化' }]}
        title="自动化"
      />

      <div className="auto-topline">
        <div className="auto-stats">
          <span><b>{totals?.enabled ?? 0}</b> 条启用</span>
          <span className="auto-dot" aria-hidden="true">·</span>
          <span>共 {totals?.rules ?? 0} 条规则</span>
          <span className="auto-dot" aria-hidden="true">·</span>
          <span>累计触发 <b>{totals?.runs ?? 0}</b> 次</span>
          <span className="auto-dot" aria-hidden="true">·</span>
          <span>{totals?.last_run_at ? `最近触发 ${relativeTime(totals.last_run_at)}` : '还没有触发记录'}</span>
        </div>
        {canManage && (
          <button type="button" className="tm-add" data-testid="automation-add" onClick={() => { setEditingRule(null); setDialogOpen(true); }}>
            新建规则
          </button>
        )}
      </div>

      {rules.isLoading && <Loading label="正在读取自动化规则" />}
      {rules.isError && <ErrorState error={rules.error} retry={() => rules.refetch()} />}

      {rules.data && (
        <section className="auto-section">
          <div className="tm-shared-head">
            <strong>规则</strong>
            <span>{ruleItems.length} 条</span>
            <span className="auto-head-note">
              {canManage ? '新规则只处理保存后发生的事件' : '只有具备发布权限的成员可以修改规则'}
            </span>
          </div>
          <div className="tm-card">
            {ruleItems.length === 0 ? (
              <div className="tm-empty">还没有自动化规则。</div>
            ) : (
              <table className="tm-table auto-rules-table" data-testid="automation-rules">
                <thead>
                  <tr>
                    <th>规则</th>
                    <th>当</th>
                    <th>就</th>
                    <th>启用</th>
                    <th>最近运行</th>
                    {canManage && <th>操作</th>}
                  </tr>
                </thead>
                <tbody>
                  {ruleItems.map((rule) => {
                    return (
                      <tr key={rule.id} data-testid={`automation-rule-${rule.id}`}>
                        <td>
                          <span className="auto-rule-name">{rule.name}</span>
                          <span className="auto-sub">由 {rule.created_by_name || 'System8'} 创建</span>
                        </td>
                        <td>
                          <span className="auto-trigger">{rule.trigger_label}</span>
                          {rule.trigger_event === 'workspace.shared' && rule.condition?.visibility && (
                            <span className="auto-sub">条件：{VISIBILITY_CONDITION[rule.condition.visibility] ?? rule.condition.visibility}</span>
                          )}
                        </td>
                        <td>{ruleAction(rule, people)}</td>
                        <td>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={rule.enabled}
                            aria-label={`${rule.enabled ? '停用' : '启用'}规则 ${rule.name}`}
                            className={`auto-switch${rule.enabled ? ' is-on' : ''}`}
                            data-testid={`automation-switch-${rule.id}`}
                            disabled={!canManage || toggleRule.isPending}
                            onClick={() => void flip(rule)}
                          >
                            <span className="auto-switch-dot" aria-hidden="true" />
                            <span className="auto-switch-text">{rule.enabled ? '启用' : '停用'}</span>
                          </button>
                        </td>
                        <td>
                          {rule.last_run_at ? (
                            <span className="auto-last" title={rule.last_summary || formatDate(rule.last_run_at)}>
                              <span className={`auto-pill auto-pill--${(RUN_STATUS[rule.last_status] ?? { tone: 'muted' }).tone}`}>
                                {(RUN_STATUS[rule.last_status] ?? { label: '已触发' }).label}
                              </span>
                              <span className="auto-muted" title={formatDate(rule.last_run_at)}>{relativeTime(rule.last_run_at)}</span>
                            </span>
                          ) : (
                            <span className="auto-muted">尚未触发</span>
                          )}
                          {rule.run_count > 0 && <span className="auto-sub">共 {rule.run_count} 次</span>}
                        </td>
                        {canManage && (
                          <td className="auto-row-actions">
                            <button
                              type="button"
                              className="link-btn"
                              data-testid={`automation-edit-${rule.id}`}
                              onClick={() => { setEditingRule(rule); setDialogOpen(true); }}
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              className="link-btn link-btn--danger"
                              data-testid={`automation-delete-${rule.id}`}
                              onClick={() => setDeletingRule(rule)}
                            >
                              删除
                            </button>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>
      )}

      <section className="auto-section">
        <div className="tm-shared-head">
          <strong>运行记录</strong>
          <span>{runItems.length} 次</span>
          <span className="auto-head-note">事件发生后由后台自动执行，不需要人点</span>
        </div>
        {runs.isLoading && <Loading label="正在读取运行记录" />}
        {runs.isError && <ErrorState error={runs.error} retry={() => runs.refetch()} />}
        {runs.data && (
          <div className="tm-card">
            {runItems.length === 0 ? (
              <div className="tm-empty auto-empty-runs">
                还没有运行记录。让规则对应的动作发生一次（例如把工作共享给团队），这里就会出现自动执行的结果。
              </div>
            ) : (
              <table className="tm-table auto-runs-table" data-testid="automation-runs">
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>规则</th>
                    <th>工作</th>
                    <th>动作</th>
                    <th>结果</th>
                  </tr>
                </thead>
                <tbody>
                  {runItems.map((run) => <RunRow key={run.id} run={run} />)}
                </tbody>
              </table>
            )}
          </div>
        )}
      </section>

      {dialogOpen && rules.data && (
        <RuleDialog
          rule={editingRule ?? undefined}
          triggers={rules.data.triggers}
          actions={rules.data.actions}
          people={people}
          onClose={() => { setDialogOpen(false); setEditingRule(null); }}
        />
      )}

      {deletingRule && (
        <Dialog
          open
          title="删除自动化规则"
          kicker="协作 · 自动化"
          onClose={() => setDeletingRule(null)}
          footer={(
            <>
              <button type="button" className="btn btn-quiet" onClick={() => setDeletingRule(null)} disabled={deleteRule.isPending}>取消</button>
              <button type="button" className="btn btn-danger" data-testid="automation-delete-confirm" onClick={() => void confirmDelete()} disabled={deleteRule.isPending}>
                {deleteRule.isPending ? '删除中…' : '确认删除'}
              </button>
            </>
          )}
        >
          <div className="stack">
            <p className="auto-delete-text">删除规则「<strong>{deletingRule.name}</strong>」后，它不会再触发；已有的运行记录会保留，方便追溯。</p>
            <p className="auto-delete-hint">如果只是暂时不想它触发，可以把开关关掉。</p>
          </div>
        </Dialog>
      )}
    </div>
  );
}