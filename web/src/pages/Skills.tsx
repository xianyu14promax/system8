import { useState } from 'react';
import { PageHead, Section, Loading, ErrorState, Empty } from '../components/ui';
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
        lede="能力包里的技能说明；执行在你的 Agent 里。"      />

      <Section index="01" title="技能目录">
        {skills.isLoading && <Loading />}
        {skills.isError && <ErrorState error={skills.error} retry={() => skills.refetch()} />}
        {skills.data && skills.data.items.length === 0 && <Empty title="没有可见技能" />}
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
