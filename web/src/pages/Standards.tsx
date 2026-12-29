import { useState } from 'react';
import { PageHead, Section, Loading, ErrorState, Empty } from '../components/ui';
import { Dialog } from '../components/overlays';
import { Markdown } from '../components/markdown';
import { useStandards } from '../lib/queries';
import type { StandardEntry } from '../lib/types';

export function Standards() {
  const standards = useStandards();
  const [raw, setRaw] = useState<StandardEntry | null>(null);

  return (
    <>
      <PageHead
        crumb={[{ label: 'System 8' }, { label: '02 能力中台' }, { label: '标准' }]}
        title="标准"
        lede="标准随能力包版本发布，正文可读。"      />

      {standards.isLoading && <Section index="00" title="读取标准"><Loading /></Section>}
      {standards.isError && <Section index="00" title="读取标准"><ErrorState error={standards.error} retry={() => standards.refetch()} /></Section>}
      {standards.data && standards.data.items.length === 0 && <Section index="01" title="标准"><Empty title="没有可见标准" /></Section>}

      {standards.data?.items.map((standard, index) => (
        <Section
          key={standard.name}
          index={String(index + 1).padStart(2, '0')}
          title={standard.name}
          note={`v${standard.version} · ${standard.items.length} 个检查项`}
          action={<button type="button" className="btn btn-sm" onClick={() => setRaw(standard)}>查看原文</button>}
        >
          <div className="mono tiny muted" style={{ marginBottom: 12 }}>{standard.source}</div>
          {standard.items.length === 0 ? (
            <div className="notice">该标准正文没有可解析的检查项。</div>
          ) : (
            <div className="records" style={{ borderTopColor: 'var(--rule)' }}>
              {standard.items.map((item, itemIndex) => (
                <div className="record" key={itemIndex} style={{ gridTemplateColumns: '40px minmax(0, 1fr) 70px', padding: '10px 4px' }}>
                  <span className="mono tiny muted">{String(itemIndex + 1).padStart(2, '0')}</span>
                  <span className="small">{item.text}</span>
                  <span className="row-end tiny" style={{ justifyContent: 'flex-end', color: item.checked ? 'var(--ok)' : 'var(--ink-faint)' }}>
                    {item.checked ? '已核' : ''}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Section>
      ))}

      <Dialog open={Boolean(raw)} onClose={() => setRaw(null)} kicker={raw ? `STANDARD · ${raw.name}` : ''} title="标准原文">
        {raw && (
          <div className="stack">
            <div className="mono tiny muted">{raw.source}</div>
            <Markdown text={raw.raw} />
          </div>
        )}
      </Dialog>
    </>
  );
}
