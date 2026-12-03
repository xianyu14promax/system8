import { useState } from 'react';
import { PageHead, Section, Loading, ErrorState, Empty } from '../components/ui';
import { HubTabs } from '../components/HubTabs';
import { Dialog } from '../components/overlays';
import { useDeleteMemory, useMemory, useWriteMemory } from '../lib/queries';
import { formatDate } from '../lib/format';
import type { MemoryItem } from '../lib/types';
import { useToast } from '../components/toast';

type Draft = { key: string; value: string; tags: string };

export function Memory() {
  const memory = useMemory();
  const write = useWriteMemory();
  const remove = useDeleteMemory();
  const toast = useToast();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState<MemoryItem | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<MemoryItem | null>(null);

  const openCreate = () => { setEditing(null); setDraft({ key: '', value: '', tags: '' }); };
  const openEdit = (item: MemoryItem) => { setEditing(item); setDraft({ key: item.key, value: item.value, tags: item.tags.join(', ') }); };

  const save = async () => {
    if (!draft) return;
    const key = draft.key.trim();
    if (!key) { toast.push('记忆 key 不能为空。', 'error', '参数校验'); return; }
    if (!draft.value.trim()) { toast.push('记忆内容不能为空。', 'error', '参数校验'); return; }
    try {
      await write.mutateAsync({
        key,
        value: draft.value,
        tags: draft.tags.split(',').map((tag) => tag.trim()).filter(Boolean),
      });
      toast.push(`记忆 ${key} 已写入服务端。刷新页面后仍然可读。`, 'ok', '已持久化');
      setDraft(null);
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '写入失败', 'error');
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
        lede="个人记忆只属于当前身份，其他身份读不到。写入会立即落盘，并进入审计记录；它不是聊天上下文缓存。"
        meta={[
          { label: '接口', value: 'GET/PUT /api/v1/memory' },
          { label: '条目', value: memory.data ? `${memory.data.items.length} 条` : '—' },
        ]}
        actions={<button type="button" className="btn btn-primary" onClick={openCreate}>新建记忆</button>}
      />
      <div style={{ paddingTop: 18 }}><HubTabs current="memory" /></div>

      <Section index="01" title="记忆条目" note="key 级隔离 · 写后立即可读">
        {memory.isLoading && <Loading />}
        {memory.isError && <ErrorState error={memory.error} retry={() => memory.refetch()} />}
        {memory.data && memory.data.items.length === 0 && (
          <Empty
            title="还没有记忆"
            body="记忆由你或你的 Agent 主动写入。没有内容时不会被填上示例数据。"
            action={<button type="button" className="btn" onClick={openCreate}>新建第一条</button>}
          />
        )}
        {memory.data && memory.data.items.length > 0 && (
          <div style={{ borderTop: '1px solid var(--rule-strong)' }}>
            {memory.data.items.map((item) => (
              <div className="memory-row" key={item.key}>
                <div className="stack" style={{ gap: 3 }}>
                  <span className="memory-key">{item.key}</span>
                  <span className="chips">
                    {item.tags.length ? item.tags.map((tag) => <span className="chip" key={tag}>{tag}</span>) : <span className="tag">无标签</span>}
                  </span>
                </div>
                <div className="memory-value">{item.value}</div>
                <div className="memory-time">
                  {formatDate(item.updated_at)}
                  <div className="tiny">{item.chars} 字</div>
                </div>
                <div className="row" style={{ justifyContent: 'flex-end', gap: 4 }}>
                  <button type="button" className="btn btn-quiet btn-sm" onClick={() => openEdit(item)}>编辑</button>
                  <button type="button" className="btn btn-quiet btn-sm" onClick={() => setConfirmDelete(item)}>删除</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section index="02" title="记忆边界" note="不是执行过程汇报">
        <div className="notice">
          记忆保存的是你愿意带回云端的事实与偏好，不是本地 Agent 的全部运行记录。
          MCP 工具 memory_read / memory_write 使用同一份存储，其他身份无法读取。
        </div>
      </Section>

      <Dialog
        open={Boolean(draft)}
        onClose={() => setDraft(null)}
        kicker={editing ? 'EDIT MEMORY' : 'NEW MEMORY'}
        title={editing ? '编辑记忆' : '新建记忆'}
        footer={<>
          <button type="button" className="btn" onClick={() => setDraft(null)}>取消</button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={write.isPending}>{write.isPending ? '写入中…' : '写入服务端'}</button>
        </>}
      >
        {draft && (
          <>
            <div className="field">
              <label className="field-label" htmlFor="memory-key">Key（1..120，仅当前身份可见）</label>
              <input
                id="memory-key"
                className="input mono"
                value={draft.key}
                onChange={(event) => setDraft({ ...draft, key: event.target.value })}
                disabled={Boolean(editing)}
                placeholder="preferred_tone"
                autoComplete="off"
              />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="memory-value">内容</label>
              <textarea
                id="memory-value"
                className="textarea"
                value={draft.value}
                onChange={(event) => setDraft({ ...draft, value: event.target.value })}
                placeholder="例如：先给结论，再给证据；不要自述过程。"
              />
              <span className="field-hint">{draft.value.length} / 20000 字符</span>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="memory-tags">标签（逗号分隔，最多 10 个）</label>
              <input
                id="memory-tags"
                className="input"
                value={draft.tags}
                onChange={(event) => setDraft({ ...draft, tags: event.target.value })}
                placeholder="写作偏好, 验收口径"
              />
            </div>
            <div className="notice">写入会更新 updated_at，并产生一条 memory.write 审计记录。</div>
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
          {confirmDelete && <>将删除 <span className="mono">{confirmDelete.key}</span>。删除后无法从本页面恢复；审计记录保留操作事实。</>}
        </div>
      </Dialog>
    </>
  );
}
