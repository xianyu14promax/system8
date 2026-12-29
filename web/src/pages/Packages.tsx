import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Empty, Pill } from '../components/ui';
import { useCapabilities } from '../lib/queries';
import { formatDate } from '../lib/format';

export function Packages() {
  const caps = useCapabilities();

  const items = caps.data?.items ?? [];
  const acquired = items.filter((item) => item.acquired);
  const rest = items.filter((item) => !item.acquired);

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '02 能力中台' }, { label: '能力包' }]}
        title="能力包"
        lede="知识、技能与验收标准的组合；这里展示内容与获取状态。"      />

      {caps.isLoading && <Section index="00" title="读取目录"><Loading /></Section>}
      {caps.isError && <Section index="00" title="读取目录"><ErrorState error={caps.error} retry={() => caps.refetch()} /></Section>}

      {caps.data && items.length === 0 && (
        <Section index="01" title="能力包"><Empty title="目录为空" body="当前身份没有可见的能力包。" /></Section>
      )}

      {caps.data && acquired.length > 0 && (
        <Section index="01" title="已获取">
          <div className="records">
            {acquired.map((pack) => (
              <div className="record" key={pack.name}>
                <div className="record-main">
                  <Link className="record-title" to={`/capabilities/${pack.name}`}>{pack.name}</Link>
                  <span className="record-sub">{pack.description}</span>
                  <span className="chips" style={{ marginTop: 6 }}>
                    {(pack.skills ?? []).map((skill) => <span className="chip" key={skill.name}>{skill.title}</span>)}
                  </span>
                </div>
                <div className="stack" style={{ gap: 4 }}>
                  <span className="mono small">v{pack.version}</span>
                  <span className="tiny muted">获取于 {formatDate(pack.acquired?.acquired_at ?? null)}</span>
                </div>
                <div><Pill status="pass" label="已获取" /></div>
                <div className="record-end"><Link className="btn btn-sm" to={`/capabilities/${pack.name}`}>详情</Link></div>
              </div>
            ))}
          </div>
        </Section>
      )}

      {caps.data && rest.length > 0 && (
        <Section index={acquired.length > 0 ? '02' : '01'} title="目录内未获取" note="打开详情确认权限后再获取">
          <div className="records">
            {rest.map((pack) => (
              <div className="record" key={pack.name}>
                <div className="record-main">
                  <Link className="record-title" to={`/capabilities/${pack.name}`}>{pack.name}</Link>
                  <span className="record-sub">{pack.description}</span>
                  <span className="chips" style={{ marginTop: 6 }}>
                    {(pack.skills ?? []).map((skill) => <span className="chip" key={skill.name}>{skill.title}</span>)}
                  </span>
                </div>
                <div className="stack" style={{ gap: 4 }}>
                  <span className="mono small">v{pack.version}</span>
                  <span className="tiny muted">{pack.skill_count} 个技能</span>
                </div>
                <div><Pill status="not_run" label="未获取" /></div>
                <div className="record-end">
                  <Link className="btn btn-sm" to={`/capabilities/${pack.name}`}>确认权限后获取</Link>
                </div>
              </div>
            ))}
          </div>
        </Section>
      )}

      <Section index="03" title="获取与依赖" note="获取前必须确认权限">
        <div className="notice">
          依赖、Runtime 兼容性与权限要求由版本声明，见能力详情页。
        </div>
      </Section>
    </>
  );
}
