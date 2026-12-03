import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Empty } from '../components/ui';
import { HubTabs } from '../components/HubTabs';
import { useExperiences } from '../lib/queries';
import { formatDate, visibilityLabel } from '../lib/format';

export function Experience() {
  const experiences = useExperiences();

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '02 能力中台' }, { label: '经验' }]}
        title="经验"
        lede="经验从一次真实交付里长出来：做了什么、踩了什么坑、下次怎么改。它不是宣传文案，也不允许无来源的经验卡片。"
        meta={[
          { label: '接口', value: 'GET /api/v1/experiences' },
          { label: '条目', value: experiences.data ? `${experiences.data.items.length} 条` : '—' },
        ]}
      />
      <div style={{ paddingTop: 18 }}><HubTabs current="experience" /></div>

      <Section index="01" title="经验记录" note="来源：交付详情页登记">
        {experiences.isLoading && <Loading />}
        {experiences.isError && <ErrorState error={experiences.error} retry={() => experiences.refetch()} />}
        {experiences.data && experiences.data.items.length === 0 && (
          <Empty
            title="还没有经验记录"
            body="经验目前只能从一条真实交付登记：打开交付详情，在“经验反馈”里写下判断与改法。没有交付就没有经验，不填示例。"
            action={<Link className="btn" to="/deliveries">去交付中心</Link>}
          />
        )}
        {experiences.data && experiences.data.items.length > 0 && (
          <div className="stack">
            {experiences.data.items.map((item) => (
              <article className="card" key={item.id}>
                <div className="card-head">
                  <span className="card-title">{item.title}</span>
                  <span className="section-note section-note-right">
                    {visibilityLabel[item.visibility] ?? item.visibility} · {formatDate(item.created_at)}
                  </span>
                </div>
                <p className="small soft" style={{ whiteSpace: 'pre-wrap' }}>{item.lesson}</p>
                <div className="row-between" style={{ marginTop: 12 }}>
                  <span className="chips">
                    {item.tags.map((tag) => <span className="chip" key={tag}>{tag}</span>)}
                  </span>
                  {item.result_id && (
                    <Link className="mono tiny" to={`/deliveries/${encodeURIComponent(item.result_id)}`}>来源交付 →</Link>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </Section>

      <Section index="02" title="验证状态" note="暂无独立验证模型">
        <div className="notice">
          当前经验模型只有 title / lesson / tags / visibility 与来源交付，没有独立验证状态与适用范围字段，
          因此不显示“已验证经验”。需要后续增加 experience verification 表与审核接口。
        </div>
      </Section>
    </>
  );
}
