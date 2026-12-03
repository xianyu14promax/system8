import { useState } from 'react';
import { PageHead, Section, Loading, ErrorState, Empty } from '../components/ui';
import { HubTabs } from '../components/HubTabs';
import { Drawer } from '../components/overlays';
import { Markdown } from '../components/markdown';
import { useSkillContent, useSkills } from '../lib/queries';
import { Link } from 'react-router-dom';

export function Skills() {
  const skills = useSkills();
  const [selected, setSelected] = useState<{ pack: string; name: string } | null>(null);
  const content = useSkillContent(selected?.pack ?? '', selected?.name ?? '', Boolean(selected));

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '02 能力中台' }, { label: '技能' }]}
        title="技能"
        lede="技能是能力包里的 SKILL.md，正文由云端下发。这里展示技能目录与全文；执行发生在你自己的 Agent，不在云端。"
        meta={[
          { label: '接口', value: 'GET /api/v1/skills' },
          { label: '条目', value: skills.data ? `${skills.data.total} 项` : '—' },
        ]}
      />
      <div style={{ paddingTop: 18 }}><HubTabs current="skills" /></div>

      <Section index="01" title="技能目录" note="按能力包归属">
        {skills.isLoading && <Loading />}
        {skills.isError && <ErrorState error={skills.error} retry={() => skills.refetch()} />}
        {skills.data && skills.data.items.length === 0 && <Empty title="没有可见技能" body="当前身份没有可读取的能力包，或能力包内没有技能条目。" />}
        {skills.data && skills.data.items.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>技能</th><th>说明</th><th>能力包</th><th className="right">正文</th></tr></thead>
              <tbody>
                {skills.data.items.map((skill) => (
                  <tr key={`${skill.pack}-${skill.name}`}>
                    <td>
                      <div className="stack" style={{ gap: 2 }}>
                        <span className="strong">{skill.title}</span>
                        <span className="mono tiny muted">{skill.name}</span>
                      </div>
                    </td>
                    <td className="small soft" style={{ maxWidth: 460 }}>{skill.description}</td>
                    <td>
                      <Link className="mono tiny" to={`/capabilities/${skill.pack}`}>{skill.pack} v{skill.pack_version}</Link>
                    </td>
                    <td className="right">
                      <button type="button" className="btn btn-sm" onClick={() => setSelected({ pack: skill.pack, name: skill.name })}>读取全文</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section index="02" title="执行边界" note="云端不接管你的电脑">
        <div className="notice">
          skill_get 只返回正文。技能的安装、运行与结果由你本地的 Agent 与 Runtime 决定；
          云端不能用这里的页面远程执行你电脑上的操作。
        </div>
      </Section>

      <Drawer open={Boolean(selected)} onClose={() => setSelected(null)} kicker={selected ? `SKILL · ${selected.pack}` : ''} title={content.data?.title ?? selected?.name ?? ''}>
        {content.isLoading && <Loading label="读取 SKILL.md" />}
        {content.isError && <ErrorState error={content.error} retry={() => content.refetch()} />}
        {content.data && (
          <div className="stack">
            <div className="mono tiny muted">{content.data.path}</div>
            <Markdown text={content.data.content} />
          </div>
        )}
      </Drawer>
    </>
  );
}
