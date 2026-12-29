import { useMemo, useState } from 'react';
import { PageHead, Section, Loading, ErrorState, Empty } from '../components/ui';
import { Dialog } from '../components/overlays';
import { useDeleteMemory, useMemory, useWorkspaces, useWriteMemory } from '../lib/queries';
import { formatDate } from '../lib/format';
import type { MemoryItem } from '../lib/types';
import { useToast } from '../components/toast';
import '../styles/memory.css';

type Draft = { key: string; value: string; tags: string; source_ref: string };

/** 一条记忆就是一句话；不按命名空间分组、不做卡片。 */
export function Memory() {
  const memory = useMemory();
  const write = useWriteMemory();
  const remove = useDeleteMemory();
  const workspaces = useWorkspaces();
  const toast = useToast();
  const [filter, setFilter] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<MemoryItem | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [inlineValue, setInlineValue] = useState('');

  const items = useMemo(() => {
    const all = memory.data?.items ?? [];
    const q = filter.trim().toLowerCase();
    if (!q) return all;
    return all.filter((item) => item.value.toLowerCase().includes(q) || item.key.toLowerCase().includes(q));
  }, [memory.data, filter]);

  const openCreate = () => {
    const first = workspaces.data?.items?.[0]?.id ?? '';
    setDraft({ key: '', value: '', tags: '', source_ref: first });
  };

  const startInline = (item: MemoryItem) => {
    setEditingKey(item.key);
    setInlineValue(item.value);
  };

  const save = async () => {
    if (!draft) return;
    const key = draft.key.trim() || `note.${Date.now().toString(36)}`;
    if (!draft.value.trim()) { toast.push('记忆内容不能为空。', 'error', '参数校验'); return; }
    try {
      await write.mutateAsync({
        key,
        value: draft.value,
        tags: draft.tags.split(',').map((tag) => tag.trim()).filter(Boolean),
        source_ref: draft.source_ref || undefined,
      });
      toast.push(`记忆 ${key} 已写入，来源与事件同一次事务落库。`, 'ok', '已持久化');
      setDraft(null);
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '写入失败', 'error');
    }
  };

  const saveInline = async () => {
    if (!editingKey) return;
    const value = inlineValue.trim();
    if (!value) { toast.push('记忆内容不能为空。', 'error', '参数校验'); return; }
    try {
      await write.mutateAsync({ key: editingKey, value, tags: [] });
      toast.push(`记忆 ${editingKey} 已更新。`, 'ok', '已保存');
      setEditingKey(null);
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '保存失败', 'error');
    }
  };

  const doDelete = async () => {
    if (!confirmDelete) return;
    try {
      await remove.mutateAsync(confirmDelete.key);
      toast.push(`记忆 ${confirmDelete.key} 已删除。`, 'ok', '已删除');
      setConfirmDelete(null);
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '删除失败', 'error');
    }
  };

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '02 能力中台' }, { label: '记忆' }]}
        title="记忆"
        lede="一条记忆就是一句话：属于谁、由哪个 Agent 产生、什么时候写进来。"        actions={<button type="button" className="btn btn-primary" onClick={openCreate}>新建记忆</button>}
      />

      <Section index="01" title="记忆" note="双击内容就地改">
        <div className="mem-filter">
          <input
            className="input"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="按内容或 key 过滤"
            aria-label="过滤记忆"
          />
        </div>

        {memory.isLoading && <Loading />}
        {memory.isError && <ErrorState error={memory.error} retry={() => memory.refetch()} />}
        {memory.data && memory.data.items.length === 0 && (
          <Empty title="还没有记忆" action={<button type="button" className="btn" onClick={openCreate}>新建第一条</button>} />
        )}
        {memory.data && memory.data.items.length > 0 && (
          <table className="mem-table">
            <thead>
              <tr>
                <th scope="col">内容</th>
                <th scope="col">属于谁</th>
                <th scope="col">由哪个 Agent 产生</th>
                <th scope="col">创建时间</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.key} data-testid="memory-row">
                  <td className="mem-content">
                    {editingKey === item.key ? (
                      <div className="mem-inline">
                        <textarea
                          className="textarea"
                          rows={3}
                          value={inlineValue}
                          onChange={(event) => setInlineValue(event.target.value)}
                        />
                        <div className="row" style={{ gap: 6 }}>
                          <button type="button" className="btn btn-sm btn-primary" onClick={saveInline} disabled={write.isPending}>保存</button>
                          <button type="button" className="btn btn-sm btn-quiet" onClick={() => setEditingKey(null)}>取消</button>
                        </div>
                      </div>
                    ) : (
                      <span className="mem-text" title="双击就地修改" onDoubleClick={() => startInline(item)}>{item.value}</span>
                    )}
                  </td>
                  <td className="mem-who mono">{item.person_id ?? '我'}</td>
                  <td className="mem-agent mono">{item.agent_id ?? '—'}</td>
                  <td className="mem-time">
                    <span>{formatDate(item.created_at ?? item.updated_at)}</span>
                    <span className="mem-actions">
                      <button type="button" className="btn btn-quiet btn-sm" onClick={() => startInline(item)}>编辑</button>
                      <button type="button" className="btn btn-quiet btn-sm" onClick={() => setConfirmDelete(item)}>删除</button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {memory.data && memory.data.items.length > 0 && items.length === 0 && (
          <p className="tiny muted">没有匹配「{filter}」的记忆。</p>
        )}
      </Section>

      <Dialog
        open={Boolean(draft)}
        onClose={() => setDraft(null)}
        kicker="NEW MEMORY"
        title="新建记忆"
        footer={<>
          <button type="button" className="btn" onClick={() => setDraft(null)}>取消</button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={write.isPending}>{write.isPending ? '写入中…' : '写入服务端'}</button>
        </>}
      >
        {draft && (
          <>
            <div className="field">
              <label className="field-label" htmlFor="memory-value">内容（一句话）</label>
              <textarea
                id="memory-value"
                className="textarea"
                value={draft.value}
                onChange={(event) => setDraft({ ...draft, value: event.target.value })}
                placeholder="例如：永春芦柑礼盒报价按三档给，不按重量阶梯。"
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="memory-source">来源工作（这条记忆是从哪件工作里提炼的）</label>
              <select
                id="memory-source"
                className="select"
                value={draft.source_ref}
                onChange={(event) => setDraft({ ...draft, source_ref: event.target.value })}
              >
                <option value="">不记来源</option>
                {(workspaces.data?.items ?? []).map((ws) => (
                  <option key={ws.id} value={ws.id}>{ws.title} · {ws.id}</option>
                ))}
              </select>
              <span className="field-hint">写进 memory.source_ref，与记忆同一次事务，并产生 memory.added 事件。</span>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="memory-key">Key（可留空，自动生成）</label>
              <input
                id="memory-key"
                className="input mono"
                value={draft.key}
                onChange={(event) => setDraft({ ...draft, key: event.target.value })}
                placeholder="note.preferred_tone"
                autoComplete="off"
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="memory-tags">标签（逗号分隔，可选）</label>
              <input
                id="memory-tags"
                className="input"
                value={draft.tags}
                onChange={(event) => setDraft({ ...draft, tags: event.target.value })}
                placeholder="报价, 口径"
              />
            </div>
          </>
        )}
      </Dialog>

      <Dialog
        open={Boolean(confirmDelete)}
        onClose={() => setConfirmDelete(null)}
        kicker="DELETE MEMORY"
        title="删除这条记忆？"
        footer={<>
          <button type="button" className="btn" onClick={() => setConfirmDelete(null)}>取消</button>
          <button type="button" className="btn btn-danger" onClick={doDelete} disabled={remove.isPending}>{remove.isPending ? '删除中…' : '确认删除'}</button>
        </>}
      >
        <div className="notice accent">
          {confirmDelete && <>将删除 <span className="mono">{confirmDelete.key}</span>。删除后无法恢复。</>}
        </div>
      </Dialog>
    </>
  );
}