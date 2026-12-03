import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Drawer } from '../components/overlays';
import { Markdown } from '../components/markdown';
import { PageHead, Section, Loading, ErrorState, Empty } from '../components/ui';
import { useAcquireCapability, useAgent, useCapability, useReleaseCapability, useSkillContent } from '../lib/queries';
import { formatDate, visibilityLabel } from '../lib/format';
import { useToast } from '../components/toast';

export function CapabilityDetail() {
  const { name = '' } = useParams();
  const detail = useCapability(name);
  const acquired = useAcquireCapability();
  const released = useReleaseCapability();
  const agent = useAgent();
  const toast = useToast();
  const [skill, setSkill] = useState<string | null>(null);
  const skillContent = useSkillContent(name, skill ?? '', Boolean(skill));

  if (detail.isLoading) return <div className="page"><Loading /></div>;
  if (detail.isError) return <div className="page"><ErrorState error={detail.error} retry={() => detail.refetch()} /></div>;
  if (!detail.data) {
    return <div className="page"><Empty title="能力包不存在" body="服务端没有返回该能力包，可能已被下线或 URL 有误。" action={<Link className="btn" to="/capabilities">返回能力目录</Link>} /></div>;
  }
  const pack = detail.data;
  const status = pack.status;

  const acquire = async () => {
    try {
      await acquired.mutateAsync({ name: pack.name, note: '从能力详情页获取' });
      toast.push(`已获取 ${pack.name}@${pack.version}。获取记录已写入服务端，刷新后仍然存在。`, 'ok', '能力已获取');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '获取失败', 'error');
    }
  };

  const release = async () => {
    try {
      await released.mutateAsync(pack.name);
      toast.push('已放弃获取。能力包仍在目录中，可随时重新获取。', 'ok', '已放弃获取');
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '操作失败', 'error');
    }
  };

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '02 能力中台' }, { label: '能力发现', to: '/capabilities' }, { label: pack.name }]}
        title={pack.name}
        lede={pack.description}
        meta={[
          { label: '版本', value: `v${pack.version}` },
          { label: '可见性', value: visibilityLabel[pack.visibility] ?? pack.visibility },
          { label: '技能', value: `${pack.available_skills.length} 项` },
          { label: '获取状态', value: status.acquired ? `已获取 ${formatDate(status.acquired.acquired_at)}` : '未获取' },
        ]}
        actions={<>
          {status.acquired
            ? <button type="button" className="btn" onClick={release} disabled={released.isPending}>放弃获取</button>
            : <button type="button" className="btn btn-primary" onClick={acquire} disabled={acquired.isPending}>获取能力包</button>}
          <Link className="btn" to="/standards">查看验收标准</Link>
        </>}
      />

      <Section index="01" title="能力状态" note="发布 / 获取 / 安装 / 验证 分开判定">
        <div className="ladder">
          <div className="ladder-step pass">
            <span className="ladder-idx">01</span>
            <span className="ladder-name">已发布</span>
            <span className="ladder-state">PUBLISHED · v{pack.version}</span>
            <span className="ladder-detail">manifest 存在于 capabilities/{pack.name}。</span>
          </div>
          <div className={`ladder-step ${status.acquired ? 'pass' : ''}`}>
            <span className="ladder-idx">02</span>
            <span className="ladder-name">已获取</span>
            <span className="ladder-state">{status.acquired ? 'ACQUIRED' : 'NOT ACQUIRED'}</span>
            <span className="ladder-detail">{status.acquired ? `${formatDate(status.acquired.acquired_at)} 写入服务端。` : '尚未点击获取；目录可读不等于已获取。'}</span>
          </div>
          <div className="ladder-step unknown">
            <span className="ladder-idx">03</span>
            <span className="ladder-name">已安装</span>
            <span className="ladder-state">无本地回传</span>
            <span className="ladder-detail">安装发生在你的电脑上，云端没有证据通道，因此不显示已安装。</span>
          </div>
          <div className="ladder-step unknown">
            <span className="ladder-idx">04</span>
            <span className="ladder-name">已验证</span>
            <span className="ladder-state">无验证证据</span>
            <span className="ladder-detail">需要真实使用 + 验收记录；此状态没有可信来源。</span>
          </div>
        </div>
        <div className="notice" style={{ marginTop: 14 }}>{status.note}</div>
      </Section>

      <Section index="02" title="使用说明" note="instructions.md">
        {pack.instructions ? <Markdown text={pack.instructions} /> : <div className="notice">该能力包没有 instructions.md。</div>}
      </Section>

      <Section index="03" title="技能目录" note={`${pack.available_skills.length} 项 · 打开可读全文`}>
        {pack.available_skills.length === 0 && <div className="notice">manifest 中没有技能条目。</div>}
        <div className="records" style={{ borderTopColor: 'var(--rule)' }}>
          {pack.available_skills.map((item, index) => (
            <div className="record" key={item.name} style={{ gridTemplateColumns: '40px minmax(0, 1fr) auto' }}>
              <span className="mono tiny muted">{String(index + 1).padStart(2, '0')}</span>
              <div className="record-main">
                <span className="record-title">{item.title}</span>
                <span className="record-sub mono">{item.name}</span>
              </div>
              <div className="record-end">
                <button type="button" className="btn btn-sm" onClick={() => setSkill(item.name)}>读取 SKILL.md</button>
              </div>
            </div>
          ))}
        </div>
      </Section>

      <Section index="04" title="验收标准" note="来自能力包 checklist">
        {pack.checklist ? (
          <div className="stack">
            <div className="notice accent">验收清单是交付证据的一部分；Agent 自报验收与人工接受决定分开记录。</div>
            <div className="table-wrap">
              <Markdown text={pack.checklist} />
            </div>
          </div>
        ) : <div className="notice">该能力包没有发布验收清单。</div>}
      </Section>

      <Section index="05" title="依赖与 Runtime" note="只写声明与实测，不推断">
        <div className="split">
          <div className="stack">
            <span className="tag">依赖声明</span>
            <div className="notice">
              当前 manifest 只有 name / version / description / visibility / skills / checklist 字段，
              <b> 没有声明 inputs、outputs、dependencies、runtime</b>。因此这里不能伪造依赖关系；
              需要能力包作者补充 manifest 契约后才会展示。
            </div>
          </div>
          <div className="stack">
            <span className="tag">实测 Runtime（来自真实交付）</span>
            {agent.data?.runtimes?.length ? (
              <div className="stack" style={{ gap: 6 }}>
                {agent.data.runtimes.map((runtime) => (
                  <div key={runtime.agent} className="row-between small">
                    <span className="mono">{runtime.agent}</span>
                    <span className="muted">{runtime.runs} 次交付</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="notice">还没有该身份相关的交付记录，无法证明任何 Runtime 兼容性。</div>
            )}
          </div>
        </div>
      </Section>

      <Section index="06" title="版本与来源" note="当前只有目录中的一个版本">
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>版本</th><th>来源</th><th>发布时间</th><th>说明</th></tr></thead>
            <tbody>
              {pack.version_history.map((row) => (
                <tr key={row.version}>
                  <td className="mono small">v{row.version}</td>
                  <td className="mono tiny muted">{row.source}</td>
                  <td className="mono tiny muted">{row.published_at ? formatDate(row.published_at) : '未记录'}</td>
                  <td className="small soft">{row.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Drawer open={Boolean(skill)} onClose={() => setSkill(null)} kicker={`SKILL · ${pack.name}`} title={skillContent.data?.title ?? skill ?? ''}>
        {skillContent.isLoading && <Loading label="读取 SKILL.md" />}
        {skillContent.isError && <ErrorState error={skillContent.error} retry={() => skillContent.refetch()} />}
        {skillContent.data && (
          <div className="stack">
            <div className="mono tiny muted">{skillContent.data.path}</div>
            <Markdown text={skillContent.data.content} />
          </div>
        )}
      </Drawer>
    </>
  );
}
