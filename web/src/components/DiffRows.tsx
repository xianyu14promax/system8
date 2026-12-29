import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { useToast } from '../components/toast';
import { diffStat, type DiffRow } from '../lib/diff';
import '../styles/diffrows.css';

export interface DiffAnnotation {
  rowKey: string;
  text: string;
  at: string;
}

export function DiffRows(props: {
  rows: DiffRow[];
  scope: string;
  workspaceId?: string | null;
  onSent?: () => void;
  maxHeight?: number | string;
}): JSX.Element {
  const { rows, scope, workspaceId, onSent, maxHeight } = props;
  const toast = useToast();

  const storageKey = `s8.diff.notes:${scope}`;

  const loadNotes = (): DiffAnnotation[] => {
    try {
      const raw = window.sessionStorage.getItem(storageKey);
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as DiffAnnotation[]) : [];
    } catch {
      return [];
    }
  };

  const persist = (next: DiffAnnotation[]) => {
    try {
      window.sessionStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      /* 存储不可用时仅保留内存态 */
    }
  };

  const [notes, setNotes] = useState<DiffAnnotation[]>(loadNotes);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setNotes(loadNotes());
    setEditingKey(null);
    setDraft('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);

  const rowKeyOf = (row: DiffRow, index: number): string =>
    `${row.type}:${row.oldLine ?? '-'}:${row.newLine ?? '-'}:${index}`;

  const notesByKey = useMemo(() => {
    const map = new Map<string, DiffAnnotation[]>();
    for (const note of notes) {
      const list = map.get(note.rowKey) ?? [];
      list.push(note);
      map.set(note.rowKey, list);
    }
    return map;
  }, [notes]);

  const stat = diffStat(rows);

  const lineLabel = (rowKey: string): string => {
    const match = rowKey.match(/^(\w+):([^:]*):([^:]*):/);
    if (!match) return '未定位行';
    const oldLine = match[2] === '-' ? null : Number(match[2]);
    const newLine = match[3] === '-' ? null : Number(match[3]);
    const lineNo = newLine ?? oldLine;
    return lineNo != null && Number.isFinite(lineNo) ? `第${lineNo}行` : '未定位行';
  };

  const buildContent = (): string => {
    const body = notes.map((note) => `- ${lineLabel(note.rowKey)}：${note.text}`).join('\n');
    return `交付差异批注 · ${scope}\n${body}`;
  };

  const saveNote = (rowKey: string) => {
    const text = draft.trim();
    const rest = notes.filter((note) => note.rowKey !== rowKey);
    const next = text
      ? [...rest, { rowKey, text, at: new Date().toISOString() }]
      : rest;
    setNotes(next);
    persist(next);
    setEditingKey(null);
    setDraft('');
  };

  const removeNote = (rowKey: string, index: number) => {
    const next = notes.filter((note, i) => !(note.rowKey === rowKey && i === index));
    setNotes(next);
    persist(next);
  };

  const sendNotes = async () => {
    if (!workspaceId || notes.length === 0) return;
    setBusy(true);
    try {
      await api.post(
        `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/messages`,
        { content: buildContent(), kind: 'note' },
      );
      setNotes([]);
      persist([]);
      toast.push('批注已发送', 'ok');
      onSent?.();
    } catch (error) {
      toast.push(error instanceof ApiError ? error.message : '发送批注失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const copyNotes = async () => {
    if (notes.length === 0) return;
    try {
      await navigator.clipboard.writeText(buildContent());
      toast.push('批注已复制', 'ok');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '复制批注失败', 'error');
    }
  };

  const hasWorkspace = Boolean(workspaceId);

  return (
    <div className="diffrows">
      <div className="diffrows-bar">
        <div className="diffrows-bar-left">
          <span className="diffrows-stat diffrows-stat-add">+{stat.added}</span>
          <span className="diffrows-stat diffrows-stat-remove">−{stat.removed}</span>
          <span className="diffrows-count">{notes.length} 条批注</span>
        </div>
        <div className="diffrows-bar-right">
          {hasWorkspace ? (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={busy || notes.length === 0}
              onClick={sendNotes}
            >
              {busy ? '发送中…' : '发送批注'}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={notes.length === 0}
              onClick={copyNotes}
            >
              复制批注
            </button>
          )}
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="diffrows-empty">没有差异。</div>
      ) : (
        <div className="diffrows-body" style={maxHeight != null ? { maxHeight } : undefined}>
          {rows.map((row, index) => {
            const rowKey = rowKeyOf(row, index);
            const rowNotes = notesByKey.get(rowKey) ?? [];
            const editing = editingKey === rowKey;
            return (
              <div className="diffrows-rowwrap" key={rowKey}>
                <div className={`diffrows-row diffrows-row-${row.type}`}>
                  <span className="diffrows-ln diffrows-ln-old">{row.oldLine ?? ''}</span>
                  <span className="diffrows-ln diffrows-ln-new">{row.newLine ?? ''}</span>
                  <span className="diffrows-text">{row.text || ' '}</span>
                  {rowNotes.length > 0 && (
                    <span className="diffrows-badge" title={`${rowNotes.length} 条批注`}>{rowNotes.length}</span>
                  )}
                  <button
                    type="button"
                    className="diffrows-add"
                    aria-label="添加批注"
                    onClick={() => { setEditingKey(rowKey); setDraft(''); }}
                  >
                    +
                  </button>
                </div>

                {rowNotes.length > 0 && (
                  <div className="diffrows-notes">
                    {rowNotes.map((note, noteIndex) => (
                      <div className="diffrows-note" key={`${rowKey}-${noteIndex}`}>
                        <span className="diffrows-note-text">{note.text}</span>
                        <button
                          type="button"
                          className="diffrows-note-del"
                          aria-label="删除批注"
                          onClick={() => removeNote(rowKey, noteIndex)}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {editing && (
                  <div className="diffrows-editor">
                    <input
                      autoFocus
                      className="input diffrows-editor-input"
                      value={draft}
                      placeholder="写一行批注，Enter 保存，Esc 取消"
                      onChange={(event) => setDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') saveNote(rowKey);
                        else if (event.key === 'Escape') { setEditingKey(null); setDraft(''); }
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => { setEditingKey(null); setDraft(''); }}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => saveNote(rowKey)}
                    >
                      保存
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
