import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Empty, Pill } from '../components/ui';
import { HubTabs } from '../components/HubTabs';
import { useAcquireCapability, useCapabilities } from '../lib/queries';
import { formatDate } from '../lib/format';
import { useToast } from '../components/toast';

export function Packages() {
  const caps = useCapabilities();
  const acquire = useAcquireCapability();
  const toast = useToast();

  const items = caps.data?.items ?? [];
  const acquired = items.filter((item) => item.acquired);
  const rest = items.filter((item) => !item.acquired);

  const onAcquire = async (name: string, version: string) => {
    try {
      await acquire.mutateAsync({ name, note: '从能力包页获取' });
      toast.push(`${name}@${version} 已获取，服务端已持久化。`, 'ok');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '获取失败', 'error');
    }
  };

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '02 能力中台' }, { label: '能力包' }]}
        title="能力包"
        lede="能力包是知识、技能与验收标准的最小组合单位。这里只展示组合内容与获取状态；依赖声明缺失时如实标注，不画关系图。"
        meta={[
          { label: '可见', value: items.length ? `${items.length} 个` : '—' },
          { label: '已获取', value: `${acquired.length} 个` },
          { label: '未获取', value: `${rest.length} 个` },
        ]}
      />
      <div style={{ paddingTop: 18 }}><HubTabs current="packages" /></div>

      {caps.isLoading && <Section index="00" title="读取目录"><Loading /></Section>}
      {caps.isError && <Section index="00" title="读取目录"><ErrorState error={caps.error} retry={() => caps.refetch()} /></Section>}

      {caps.data && items.length === 0 && (
        <Section index="01" title="能力包"><Empty title="目录为空" body="当前身份没有可见的能力包。" /></Section>
      )}

      {caps.data && acquired.length > 0 && (
        <Section index="01" title="已获取" note="获取记录写入服务端，不代表安装完成">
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
        <Section index={acquired.length > 0 ? '02' : '01'} title="目录内未获取" note="点击获取会立即写入服务端">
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
                  <button type="button" className="btn btn-sm" onClick={() => onAcquire(pack.name, pack.version)} disabled={acquire.isPending}>
                    获取
                  </button>
                </div>
              </div>
            ))}
          </div>
        </Section>
      )}

      <Section index="03" title="组合关系" note="manifest 契约缺口">
        <div className="notice">
          当前能力包 manifest 未声明依赖、输入、输出与 Runtime。组合关系无法从真实数据推导，
          因此这里不展示装饰性的依赖图。需要能力包作者在 manifest 中增加 `dependencies` 与
          `runtime_matrix` 字段，后端再提供对应接口。
        </div>
      </Section>
    </>
  );
}
