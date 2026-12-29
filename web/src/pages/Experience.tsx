import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Empty } from '../components/ui';
import { Drawer } from '../components/overlays';
import { useExperiences, useResults } from '../lib/queries';
import { formatDate, visibilityLabel } from '../lib/format';
import type { ExperienceItem } from '../lib/types';

export function Experience() {
  const experiences = useExperiences();
  const results = useResults({});
  const [selectedId, setSelectedId] = useState('');
  const [activeTag, setActiveTag] = useState('');

  /* 经验本身只存 result_id；来源工作靠结果反查（results 有 workspace_id），查不到就如实写「来源未记录」。 */
  const wsOf = (resultId: string) =>
    results.data?.items.find((row) => row.id === resultId)?.workspace_id ?? '';

  const allTags = useMemo(() => {
    const set = new Set<string>();
    (experiences.data?.items ?? []).forEach((item) => item.tags.forEach((tag) => set.add(tag)));
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [experiences.data]);

  const filtered = useMemo(() => {
    const items = experiences.data?.items ?? [];
    return activeTag ? items.filter((item) => item.tags.includes(activeTag)) : items;
  }, [experiences.data, activeTag]);

  const selected: ExperienceItem | null =
    experiences.data?.items.find((item) => item.id === selectedId) ?? null;

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '设置与治理' }, { label: '经验' }]}
        title="经验"
        lede="从真实交付里记下的判断与改法。"      />

      <Section index="01" title="经验记录" note="来源：交付详情页登记">
        {experiences.isLoading && <Loading />}
        {experiences.isError && <ErrorState error={experiences.error} retry={() => experiences.refetch()} />}
        {experiences.data && experiences.data.items.length === 0 && (
          <Empty
            title="还没有经验记录"
            body="打开交付详情，在「经验反馈」里写下判断与改法。"
            action={<Link className="btn" to="/deliveries">去交付中心</Link>}
          />
        )}

        {allTags.length > 0 && (
          <div className="data-collection-chips" style={{ marginBottom: 12 }}>
            <button type="button" className={`chip${activeTag === '' ? ' active' : ''}`} onClick={() => setActiveTag('')}>全部场景</button>
            {allTags.map((tag) => (
              <button
                key={tag}
                type="button"
                className={`chip${activeTag === tag ? ' active' : ''}`}
                onClick={() => setActiveTag(tag === activeTag ? '' : tag)}
              >
                {tag}
              </button>
            ))}
          </div>
        )}

        {filtered.length === 0 && experiences.data && experiences.data.items.length > 0 && (
          <Empty title="该场景下没有经验" body="换一个标签，或清除场景筛选。" />
        )}

        {filtered.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr><th>标题/内容</th><th>来源工作</th><th>可见性</th><th>更新时间</th></tr>
              </thead>
              <tbody className="records">
                {filtered.map((item) => (
                  <tr key={item.id} onClick={() => setSelectedId(item.id)}>
                    <td>
                      <div className="card-title">{item.title}</div>
                      <p className="small soft" style={{ whiteSpace: 'pre-wrap' }}>{item.lesson}</p>
                      <div className="row-between" style={{ marginTop: 8 }}>
                        <span className="chips">
                          {item.tags.map((tag) => (
                            <span
                              className={`chip${activeTag === tag ? ' selected' : ''}`}
                              key={tag}
                              onClick={(event) => { event.stopPropagation(); setActiveTag(tag === activeTag ? '' : tag); }}
                            >
                              {tag}
                            </span>
                          ))}
                        </span>
                        {item.result_id && (
                          <Link
                            className="mono tiny"
                            to={`/deliveries/${encodeURIComponent(item.result_id)}`}
                            onClick={(event) => event.stopPropagation()}
                          >
                            来源交付 →
                          </Link>
                        )}
                      </div>
                    </td>
                    <td>
                      {item.result_id && wsOf(item.result_id) ? (
                        <Link
                          className="mono tiny"
                          to={`/work/${encodeURIComponent(wsOf(item.result_id))}`}
                          onClick={(event) => event.stopPropagation()}
                        >
                          {wsOf(item.result_id)}
                        </Link>
                      ) : (
                        <span className="muted small">来源未记录</span>
                      )}
                    </td>
                    <td className="small">{visibilityLabel[item.visibility] ?? item.visibility}</td>
                    <td className="mono tiny muted">{formatDate(item.updated_at || item.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section index="02" title="验证状态">
        <div className="notice">暂无独立验证记录。</div>
      </Section>
      <Drawer
        open={Boolean(selected)}
        onClose={() => setSelectedId('')}
        kicker={selected ? `EXPERIENCE · ${selected.id}` : ''}
        title={selected?.title ?? ''}
      >
        {selected && (
          <div className="stack">
            <div className="row-between">
              <span className="chips">
                {selected.tags.map((tag) => <span className="chip" key={tag}>{tag}</span>)}
              </span>
              <span className="mono tiny muted">
                {visibilityLabel[selected.visibility] ?? selected.visibility}
              </span>
            </div>
            <div className="mono tiny muted">
              登记于 {formatDate(selected.created_at)}{selected.updated_at && selected.updated_at !== selected.created_at ? ` · 更新于 ${formatDate(selected.updated_at)}` : ''}
            </div>
            <p className="small soft" style={{ whiteSpace: 'pre-wrap' }}>{selected.lesson}</p>
            {selected.result_id && (
              <Link className="btn btn-sm" to={`/deliveries/${encodeURIComponent(selected.result_id)}`}>
                查看来源交付
              </Link>
            )}
          </div>
        )}
      </Drawer>
    </>
  );
}
