import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Dialog } from '../components/overlays';
import { useToast } from '../components/toast';
import { Markdown } from '../components/markdown';
import { Empty, ErrorState, Loading } from '../components/ui';
import { api } from '../lib/api';
import {
  useCreateWorkspace,
  useKnowledgeCollections,
  useKnowledgeDoc,
  useKnowledgeDocuments,
  useKnowledgeSearch,
  useResult,
  useResults,
  useWorkspaces,
} from '../lib/queries';
import { formatDate, relativeTime, visibilityLabel } from '../lib/format';

type AddTarget = { kind: 'knowledge' | 'data'; ref: string; name: string; detail: string };

const INSPECTOR_TABS = [
  { key: 'overview', label: '概览' },
  { key: 'fields', label: '字段' },
  { key: 'refs', label: '引用' },
  { key: 'permissions', label: '权限' },
] as const;

export function DataPage() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const collections = useKnowledgeCollections();
  const workspaces = useWorkspaces();
  const [tab, setTab] = useState<'knowledge' | 'artifacts'>('knowledge');
  const [collection, setCollection] = useState('');
  const [query, setQuery] = useState('');
  const [docId, setDocId] = useState('');
  const [selectedResultId, setSelectedResultId] = useState('');
  const [artifactId, setArtifactId] = useState('');
  const [artifactText, setArtifactText] = useState('');
  const [artifactState, setArtifactState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [addTarget, setAddTarget] = useState<AddTarget | null>(null);
  const [addWorkspaceId, setAddWorkspaceId] = useState('');
  const [quality, setQuality] = useState<null | { status: 'pass' | 'warn'; checks: Array<{ label: string; ok: boolean; detail: string }> }>(null);
  const [inspectorTab, setInspectorTab] = useState<'overview' | 'fields' | 'refs' | 'permissions'>('overview');
  const [productOpen, setProductOpen] = useState(false);
  const [productWorkspace, setProductWorkspace] = useState<{ id: string; title: string } | null>(null);
  const createWorkspace = useCreateWorkspace();

  const docs = useKnowledgeDocuments(collection);
  const search = useKnowledgeSearch(query, collection, 'hybrid');
  const doc = useKnowledgeDoc(docId);
  const results = useResults({ q: query });
  const result = useResult(selectedResultId);

  useEffect(() => {
    if (docId && docs.data && !docs.data.items.some((item) => item.doc_id === docId)) {
      setDocId(docs.data.items[0]?.doc_id ?? '');
    }
  }, [docId, docs.data]);

  useEffect(() => {
    if (tab === 'knowledge' && !docId && docs.data?.items.length) {
      setDocId(docs.data.items[0].doc_id);
    }
  }, [tab, docId, docs.data]);

  useEffect(() => {
    if (tab === 'artifacts' && !selectedResultId && results.data?.items.length) {
      setSelectedResultId(results.data.items[0].id);
    }
  }, [tab, selectedResultId, results.data]);

  useEffect(() => {
    setArtifactId('');
    setArtifactText('');
    setArtifactState('idle');
  }, [selectedResultId]);

  useEffect(() => {
    setQuality(null);
  }, [docId]);

  useEffect(() => {
    if (!selectedResultId || !artifactId) return;
    const index = result.data?.payload.artifacts?.findIndex((item) => item.name === artifactId) ?? -1;
    if (index < 0) return;
    let cancelled = false;
    setArtifactState('loading');
    fetch(`/api/v1/results/${encodeURIComponent(selectedResultId)}/artifacts/${index}`, {
      credentials: 'same-origin',
      headers: { 'x-system8-request': '1' },
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`读取产物失败（${response.status}）`);
        const text = await response.text();
        if (!cancelled) { setArtifactText(text); setArtifactState('ready'); }
      })
      .catch((error) => {
        if (!cancelled) { setArtifactText(error instanceof Error ? error.message : '读取失败'); setArtifactState('error'); }
      });
    return () => { cancelled = true; };
  }, [selectedResultId, artifactId, result.data]);

  const openAdd = (target: AddTarget) => {
    setAddTarget(target);
    setAddWorkspaceId(workspaces.data?.items[0]?.id ?? '');
  };

  const addToWork = async () => {
    if (!addTarget || !addWorkspaceId) return;
    try {
      await api.post(`/api/v1/workspaces/${addWorkspaceId}/inputs`, {
        kind: addTarget.kind,
        name: addTarget.name,
        ref: addTarget.ref,
        detail: addTarget.detail,
      });
      await queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      await queryClient.invalidateQueries({ queryKey: ['workspace', addWorkspaceId] });
      toast.push(`已加入工作：${addTarget.name}`, 'ok', '输入已加入');
      setAddTarget(null);
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '加入失败', 'error');
    }
  };

  const runQuality = () => {
    if (!selectedDoc) return;
    const checks = [
      { label: '正文非空', ok: selectedDoc.body.trim().length > 0, detail: `${[...selectedDoc.body].length} 字` },
      { label: '内容哈希', ok: /^[a-f0-9]{64}$/i.test(selectedDoc.content_hash ?? ''), detail: selectedDoc.content_hash ? `${selectedDoc.content_hash.slice(0, 16)}…` : '缺失' },
      { label: '可检索片段', ok: (selectedDoc.chunks ?? []).length > 0, detail: `${selectedDoc.chunks?.length ?? 0} 个片段` },
      { label: '来源可追溯', ok: Boolean(selectedDoc.source), detail: selectedDoc.source || '缺失' },
      { label: 'ACL 明确', ok: ['private', 'team', 'company'].includes(selectedDoc.visibility), detail: selectedDoc.visibility },
    ];
    setQuality({ status: checks.every((check) => check.ok) ? 'pass' : 'warn', checks });
  };

  const createDataProduct = async () => {
    if (!selectedDoc) return;
    const title = `数据产品 · ${selectedDoc.title}`;
    const content = [
      `# 数据产品：${selectedDoc.title}`,
      '',
      '## 数据来源',
      '',
      `- 文档：${selectedDoc.doc_id}`,
      `- 来源：${selectedDoc.source}`,
      `- 集合：${selectedDoc.collection}`,
      `- 可见性：${selectedDoc.visibility} / ${selectedDoc.team ?? '个人'}`,
      `- 版本：v${selectedDoc.version}`,
      `- 内容哈希：${selectedDoc.content_hash}`,
      '',
      '## 索引结构',
      '',
      ...(selectedDoc.chunks ?? []).map((chunk) => `- #${chunk.seq} ${chunk.heading || '正文'} · ${chunk.chars} 字`),
      '',
      '## 使用约定',
      '',
      '- 本数据产品引用当前 ACL 下的知识文档，不复制隐私正文。',
      '- 使用前确认来源与哈希；内容变化必须重新建立版本。',
      '',
    ].join('\n');
    try {
      const workspace = await createWorkspace.mutateAsync({
        title,
        goal: `把知识《${selectedDoc.title}》作为可复用的数据产品使用，保留来源、版本与 ACL。`,
        requirement: '不复制超出当前身份权限的正文；引用变化时重新核对哈希。',
        artifact_name: 'data-product.md',
        artifact_content: content,
        visibility: 'private',
      });
      setProductOpen(false);
      setProductWorkspace({ id: workspace.id, title: workspace.title });
      toast.push('数据产品已建立为真实工作，包含来源、哈希与索引清单。', 'ok', '数据产品已创建');
    } catch (err) {
      toast.push(err instanceof Error ? err.message : '创建数据产品失败', 'error');
    }
  };

  const docItems = query.trim() ? (search.data?.items ?? []) : [];
  const visibleDocs = query.trim() ? [] : (docs.data?.items ?? []);
  const selectedDoc = doc.data ?? null;

  return (
    <div className="data">
      <header className="data-head">
        <div>
          <div className="data-kicker">数据</div>
          <h1>数据空间</h1>
          <p>浏览可见的知识与交付产物，可读取、检查质量、引用或建立数据产品。</p>
          <div className="data-wiring" data-testid="data-wiring">
            <span>知识文档：已接入 <code className="mono">GET /knowledge/documents</code></span>
            <span>交付产物：已接入 <code className="mono">GET /results</code>（只读）</span>
            <span>数据集 / 数据表 / 字段血缘：接口未接入</span>
          </div>
        </div>
        <div className="data-head-actions">
          <div className="seg">
            <button type="button" className={`seg-item${tab === 'knowledge' ? ' active' : ''}`} onClick={() => setTab('knowledge')}>知识文档</button>
            <button type="button" className={`seg-item${tab === 'artifacts' ? ' active' : ''}`} onClick={() => setTab('artifacts')}>交付产物</button>
          </div>
        </div>
      </header>

      <div className="data-toolbar">
        <input
          className="input data-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={tab === 'knowledge' ? '搜索知识标题、正文或来源…' : '搜索交付任务或 run_id…'}
          aria-label="搜索数据"
        />
        {tab === 'knowledge' && (
          <div className="data-collection-chips">
            <button type="button" className={`chip${collection === '' ? ' active' : ''}`} onClick={() => setCollection('')}>全部</button>
            {(collections.data?.items ?? []).map((item) => (
              <button key={item.collection} type="button" className={`chip${collection === item.collection ? ' active' : ''}`} onClick={() => setCollection(item.collection)}>
                {item.collection} <span className="tiny muted">{item.docs}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="data-body">
        <section className="data-list" aria-label="数据目录">
          {tab === 'knowledge' && (
            <>
              {docs.isLoading && <Loading label="正在读取知识目录" />}
              {docs.isError && <ErrorState error={docs.error} retry={() => docs.refetch()} />}
              {query.trim() && search.isLoading && <Loading label="正在检索知识" />}
              {query.trim() && search.isError && <ErrorState error={search.error} retry={() => search.refetch()} />}
              {query.trim() && search.data && docItems.length === 0 && <Empty title="没有匹配的知识" body="换一个检索词，或清除集合限制。" />}
              {query.trim() && docItems.map((hit) => (
                <button key={hit.chunk_id} type="button" className={`data-row${docId === hit.doc_id ? ' active' : ''}`} onClick={() => setDocId(hit.doc_id)}>
                  <span className="data-row-main">
                    <span className="data-row-title">{hit.title}</span>
                    <span className="data-row-snippet">{hit.snippet}</span>
                    <span className="data-row-meta">{hit.collection} · {hit.source}</span>
                  </span>
                  <span className="data-row-side">{hit.retrieval.join(' + ')}</span>
                </button>
              ))}
              {!query.trim() && visibleDocs.length === 0 && <Empty title="没有可见的知识文档" />}
              {!query.trim() && visibleDocs.map((item) => (
                <button key={item.doc_id} type="button" className={`data-row${docId === item.doc_id ? ' active' : ''}`} onClick={() => setDocId(item.doc_id)}>
                  <span className="data-row-main">
                    <span className="data-row-title">{item.title}</span>
                    <span className="data-row-meta">{item.collection} · {item.visibility} · {item.source}</span>
                  </span>
                  <span className="data-row-side">{relativeTime(item.updated_at)}</span>
                </button>
              ))}
            </>
          )}

          {tab === 'artifacts' && (
            <>
              {results.isLoading && <Loading label="正在读取交付产物" />}
              {results.isError && <ErrorState error={results.error} retry={() => results.refetch()} />}
              {results.data && results.data.items.length === 0 && <Empty title="还没有交付产物" body="也可以先到交付中心查看。" action={<Link className="btn btn-sm" to="/deliveries">去交付中心</Link>} />}
              {(results.data?.items ?? []).map((item) => (
                <button key={item.id} type="button" className={`data-row${selectedResultId === item.id ? ' active' : ''}`} onClick={() => setSelectedResultId(item.id)}>
                  <span className="data-row-main">
                    <span className="data-row-title">{item.task}</span>
                    <span className="data-row-meta"><span className="mono">{item.run_id}</span> · {item.visibility} · {visibilityLabel[item.visibility] ?? item.visibility}</span>
                  </span>
                  <span className="data-row-side">{item.artifact_count} 个产物</span>
                </button>
              ))}
            </>
          )}
        </section>

        <aside className="data-preview" aria-label="数据预览">
          {tab === 'knowledge' && (
            <>
              {!selectedDoc && <div className="data-preview-empty">从左侧选择一份知识文档。</div>}
              {doc.isLoading && <Loading label="正在读取文档" />}
              {doc.isError && <ErrorState error={doc.error} retry={() => doc.refetch()} />}
              {selectedDoc && (
                <>
                  <div className="data-preview-head">
                    <div>
                      <div className="data-preview-title">{selectedDoc.title}</div>
                      <div className="data-preview-meta">{selectedDoc.collection} · {selectedDoc.visibility} · v{selectedDoc.version}</div>
                    </div>
                    <div className="data-preview-actions">
                      <button type="button" className="btn btn-sm btn-quiet" onClick={runQuality}>质量检查</button>
                      <button type="button" className="btn btn-sm btn-quiet" onClick={() => setProductOpen(true)}>创建数据产品</button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => openAdd({ kind: 'knowledge', ref: selectedDoc.doc_id, name: `知识：${selectedDoc.title}`, detail: `${selectedDoc.collection} · ${selectedDoc.source}` })}
                      >
                        加入工作
                      </button>
                    </div>
                  </div>
                  <div className="data-preview-source"><span className="mono">{selectedDoc.source}</span><span>{formatDate(selectedDoc.updated_at)}</span></div>
                  <div className="data-doc-body">
                    <Markdown text={selectedDoc.body} />
                  </div>
                </>
              )}
            </>
          )}

          {tab === 'artifacts' && (
            <>
              {!result.data && <div className="data-preview-empty">从左侧选择一条交付记录。</div>}
              {result.isLoading && <Loading label="正在读取交付详情" />}
              {result.isError && <ErrorState error={result.error} retry={() => result.refetch()} />}
              {result.data && (
                <>
                  <div className="data-preview-head">
                    <div>
                      <div className="data-preview-title">{result.data.task}</div>
                      <div className="data-preview-meta"><span className="mono">{result.data.run_id}</span> · {visibilityLabel[result.data.visibility] ?? result.data.visibility}</div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => openAdd({ kind: 'data', ref: result.data!.id, name: `交付数据：${result.data!.run_id}`, detail: `${result.data!.task} · ${result.data!.artifact_count} 个产物` })}
                    >
                      加入工作
                    </button>
                  </div>
                  <div className="data-preview-source"><span className="mono">{result.data.artifact_manifest_sha256 ? `清单摘要 ${result.data.artifact_manifest_sha256.slice(0, 16)}…` : '无清单摘要'}</span><Link to={`/deliveries/${encodeURIComponent(result.data.id)}`}>交付详情 →</Link></div>
                  <div className="data-artifact-list">
                    {(result.data.payload.artifacts ?? []).map((artifact) => (
                      <button
                        key={artifact.name}
                        type="button"
                        className={`data-artifact-row${artifactId === artifact.name ? ' active' : ''}`}
                        onClick={() => { setArtifactId(artifact.name); setArtifactText(''); }}
                      >
                        <span className="mono">{artifact.name}</span>
                        <span>{artifact.size ? `${Math.round(artifact.size / 1024)} KB` : '未知大小'}</span>
                      </button>
                    ))}
                  </div>
                  {artifactId && (
                    <div className="data-artifact-preview">
                      <div className="data-artifact-preview-head">
                        <span className="mono">{artifactId}</span>
                        <button
                          type="button"
                          className="btn btn-sm btn-quiet"
                          onClick={async () => {
                            const index = result.data?.payload.artifacts?.findIndex((item) => item.name === artifactId);
                            if (index === undefined || index < 0) return;
                            const response = await fetch(`/api/v1/results/${encodeURIComponent(result.data!.id)}/artifacts/${index}?download=1`, { credentials: 'same-origin', headers: { 'x-system8-request': '1' } });
                            if (!response.ok) { toast.push('下载失败', 'error'); return; }
                            const blob = await response.blob();
                            const url = URL.createObjectURL(blob);
                            const link = document.createElement('a');
                            link.href = url; link.download = artifactId; link.click();
                            URL.revokeObjectURL(url);
                          }}
                        >
                          下载
                        </button>
                      </div>
                      {artifactState === 'loading' && <Loading label="正在读取产物内容" />}
                      {artifactState === 'error' && <div className="ws-error-text">{artifactText}</div>}
                      {artifactState === 'ready' && (
                        artifactId.endsWith('.md')
                          ? <Markdown text={artifactText} />
                          : <pre className="data-artifact-text">{artifactText}</pre>
                      )}
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </aside>

        <aside className="data-inspector" aria-label="数据详情">
          <div className="data-inspector-head"><h3>数据详情</h3><span>当前选择</span></div>
          {tab === 'knowledge' && (
            selectedDoc ? (
              <>
                <div className="seg" style={{ margin: '10px 14px 0', flexWrap: 'wrap' }}>
                  {INSPECTOR_TABS.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      className={`seg-item${inspectorTab === item.key ? ' active' : ''}`}
                      onClick={() => setInspectorTab(item.key)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                {inspectorTab === 'overview' && (
                  <>
                    <section className="di-sec">
                      <h4>来源与版本</h4>
                      <div className="di-row"><span>来源</span><b className="mono" style={{ overflowWrap: 'anywhere' }}>{selectedDoc.source}</b></div>
                      <div className="di-row"><span>集合</span><b>{selectedDoc.collection}</b></div>
                      <div className="di-row"><span>版本</span><b className="mono">v{selectedDoc.version}</b></div>
                      <div className="di-row"><span>更新时间</span><b>{formatDate(selectedDoc.updated_at)}</b></div>
                      <div className="di-row"><span>内容哈希</span><b className="mono" title={selectedDoc.content_hash}>{selectedDoc.content_hash.slice(0, 16)}…</b></div>
                    </section>
                    <section className="di-sec">
                      <h4>来源链</h4>
                      {selectedDoc.source ? (
                        <div className="di-lineage">
                          <span className="mono">{selectedDoc.source}</span>
                          <span>→</span>
                          <span>{selectedDoc.collection}</span>
                          <span>→</span>
                          <span>{selectedDoc.chunks?.length ?? 0} 个索引片段</span>
                        </div>
                      ) : (
                        <p className="di-note">这份文档还没有可追溯的来源链。</p>
                      )}
                    </section>
                    <section className="di-sec">
                      <div className="di-sec-head">
                        <h4>质量检查</h4>
                        <button type="button" className="data-text-btn" onClick={runQuality}>{quality ? '重新检查' : '开始检查'}</button>
                      </div>
                      {!quality && <p className="di-note">按当前 ACL 内容检查正文、哈希、索引、来源与可见性。</p>}
                      {quality && (
                        <>
                          <div className={`data-quality-status is-${quality.status}`}>
                            {quality.status === 'pass' ? '通过' : '有项需处理'} · {quality.checks.filter((check) => check.ok).length}/{quality.checks.length}
                          </div>
                          <div className="data-quality-list">
                            {quality.checks.map((check) => (
                              <div key={check.label} className={`data-quality-row${check.ok ? ' is-ok' : ' is-warn'}`}>
                                <span>{check.ok ? '✓' : '!'}</span>
                                <span>{check.label}</span>
                                <span className="mono">{check.detail}</span>
                              </div>
                            ))}
                          </div>
                          {quality.checks.some((check) => !check.ok) && (
                            <div className="data-quality-todo" data-testid="quality-todo">
                              待补充项 {quality.checks.filter((check) => !check.ok).length} 个；质量任务登记接口未接入，这里只列检查结果。
                            </div>
                          )}
                        </>
                      )}
                    </section>
                  </>
                )}

                {inspectorTab === 'fields' && (
                  <section className="di-sec">
                    <h4>索引字段</h4>
                    {(selectedDoc.chunks ?? []).length === 0 && <p className="di-note">这份文档还没有可检索片段。</p>}
                    <div className="di-chunks">
                      {(selectedDoc.chunks ?? []).map((chunk) => (
                        <div key={chunk.seq} className="di-chunk">
                          <span className="mono">#{chunk.seq}</span>
                          <span>{chunk.heading ? '章节' : '正文'}</span>
                          <span style={{ flex: 1 }}>{chunk.heading || '正文段落'}</span>
                          <span>{chunk.chars} 字</span>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {inspectorTab === 'refs' && (
                  <section className="di-sec">
                    <h4>引用</h4>
                    <p className="di-note">把文档加入工作后，引用会出现在该工作的输入清单。</p>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => openAdd({ kind: 'knowledge', ref: selectedDoc.doc_id, name: `知识：${selectedDoc.title}`, detail: `${selectedDoc.collection} · ${selectedDoc.source}` })}
                    >
                      加入工作
                    </button>
                  </section>
                )}

                {inspectorTab === 'permissions' && (
                  <section className="di-sec">
                    <h4>权限</h4>
                    <div className="di-row"><span>可见性</span><b>{visibilityLabel[selectedDoc.visibility as keyof typeof visibilityLabel] ?? selectedDoc.visibility}</b></div>
                    <div className="di-row"><span>团队</span><b>{selectedDoc.team ?? '个人'}</b></div>
                    <div className="di-row"><span>归属</span><b>{selectedDoc.owner ?? '公司'}</b></div>
                    <p className="di-note">正文按当前身份 ACL 读取；加入工作时只引用文档 ID，不复制正文到工作。</p>
                  </section>
                )}
              </>
            ) : <div className="data-inspector-empty">从左侧选择一份知识文档，查看来源、权限和索引血缘。</div>
          )}

          {tab === 'artifacts' && (
            result.data ? (
              <>
                <section className="di-sec">
                  <h4>交付来源</h4>
                  <div className="di-row"><span>运行</span><b className="mono">{result.data.run_id}</b></div>
                  <div className="di-row"><span>身份</span><b>{result.data.person_name}</b></div>
                  <div className="di-row"><span>共享</span><b>{visibilityLabel[result.data.visibility] ?? result.data.visibility}</b></div>
                  <div className="di-row"><span>创建</span><b>{formatDate(result.data.created_at)}</b></div>
                  <div className="di-row"><span>产物</span><b>{result.data.artifact_count} 个</b></div>
                </section>
                <section className="di-sec">
                  <h4>完整性</h4>
                  <div className="di-row"><span>清单摘要</span><b className="mono" title={result.data.artifact_manifest_sha256 ?? ''}>{result.data.artifact_manifest_sha256 ? `${result.data.artifact_manifest_sha256.slice(0, 16)}…` : '未记录'}</b></div>
                  {(result.data.payload.artifacts ?? []).map((artifact) => (
                    <div key={artifact.name} className="di-artifact">
                      <span className="mono">{artifact.name}</span>
                      <span className="mono">{artifact.sha256 ? `${artifact.sha256.slice(0, 12)}…` : '无哈希'}</span>
                    </div>
                  ))}
                </section>
                <section className="di-sec">
                  <h4>验收与使用</h4>
                  <div className="di-row"><span>自报验收</span><b>{({ pass: '通过', fail: '未通过', not_run: '未运行' } as Record<string, string>)[result.data.acceptance?.status ?? 'not_run'] ?? '未运行'}</b></div>
                  <div className="di-row"><span>用户决定</span><b>{result.data.decision?.decision ?? '未决定'}</b></div>
                  <Link className="btn btn-sm" to={`/deliveries/${encodeURIComponent(result.data.id)}`}>查看证据与接受决定</Link>
                </section>
              </>
            ) : <div className="data-inspector-empty">从左侧选择一条交付记录，查看来源、哈希与验收状态。</div>
          )}
        </aside>
      </div>

      <Dialog open={Boolean(addTarget)} title="加入工作" kicker="作为输入材料" onClose={() => setAddTarget(null)} footer={(
        <>
          <button type="button" className="btn btn-quiet" onClick={() => setAddTarget(null)}>取消</button>
          <button type="button" className="btn" onClick={() => void addToWork()} disabled={!addWorkspaceId}>加入</button>
        </>
      )}>
        {addTarget && (
          <div className="stack">
            <div className="data-add-target">
              <div className="data-preview-title">{addTarget.name}</div>
              <div className="data-preview-meta">{addTarget.detail}</div>
            </div>
            {(workspaces.data?.items ?? []).length === 0 ? (
              <div className="data-preview-empty">还没有工作。先到工作入口创建一个工作。</div>
            ) : (
              <div className="field">
                <label className="field-label" htmlFor="add-workspace">选择工作</label>
                <select id="add-workspace" className="select" value={addWorkspaceId} onChange={(event) => setAddWorkspaceId(event.target.value)}>
                  {(workspaces.data?.items ?? []).map((item) => <option key={item.id} value={item.id}>{item.title} · {item.status}</option>)}
                </select>
              </div>
            )}
            <div className="ws-dialog-note">复制引用到工作输入。</div>
          </div>
        )}
      </Dialog>

      <Dialog open={productOpen} title="创建数据产品" kicker="来源、ACL 与索引清单" onClose={() => setProductOpen(false)} footer={(
        <>
          <button type="button" className="btn btn-quiet" onClick={() => setProductOpen(false)}>取消</button>
          <button type="button" className="btn" onClick={() => void createDataProduct()} disabled={createWorkspace.isPending || !selectedDoc}>
            {createWorkspace.isPending ? '创建中…' : '创建为工作'}
          </button>
        </>
      )}>
        {selectedDoc && (
          <div className="stack">
            <div className="data-add-target">
              <div className="data-preview-title">{selectedDoc.title}</div>
              <div className="data-preview-meta">{selectedDoc.collection} · {selectedDoc.source} · v{selectedDoc.version}</div>
            </div>
            <div className="ws-dialog-note">
              会创建一个真实工作，产物 <span className="mono">data-product.md</span> 写明来源、内容哈希、ACL 与索引片段。
              数据产品默认仅自己可见。
            </div>
          </div>
        )}
      </Dialog>

      <Dialog open={Boolean(productWorkspace)} title="数据产品已建立" kicker="真实工作" onClose={() => setProductWorkspace(null)} footer={(
        <>
          <button type="button" className="btn btn-quiet" onClick={() => setProductWorkspace(null)}>留在数据空间</button>
          {productWorkspace && <Link className="btn" to={`/work/${productWorkspace.id}`}>打开数据产品工作</Link>}
        </>
      )}>
        {productWorkspace && (
          <div className="stack">
            <div className="data-preview-title">{productWorkspace.title}</div>
            <div className="ws-dialog-note">
              产物来源、哈希、ACL 与索引片段已写入 <span className="mono">data-product.md</span>，刷新后仍会保留。
            </div>
          </div>
        )}
      </Dialog>    </div>
  );
}
