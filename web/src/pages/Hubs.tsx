import { useNavigate, useSearchParams } from 'react-router-dom';
import { PageHead } from '../components/ui';
import { TabsBar } from '../components/objectkit';
import { CapabilityCatalog } from './Capabilities';
import { Mine } from './Mine';
import { Skills } from './Skills';
import { Standards } from './Standards';
import { Verifications } from './Verifications';
import { Feedback } from './Feedback';
import { Packages } from './Packages';
import { AgentPage } from './Agent';
import { Tools } from './Tools';
import { IdentityPage } from './Identity';
import { Memory } from './Memory';

const CAP_TABS = ['catalog', 'mine', 'verify', 'feedback'] as const;
type CapTab = typeof CAP_TABS[number];

/** 旧入口（技能 / 标准 / 能力包）已并入能力包，这里只做兼容展示。 */
const LEGACY_TABS: Record<string, 'skills' | 'standards' | 'packages'> = {
  skills: 'skills',
  standards: 'standards',
  packages: 'packages',
};

/** 能力：一个对象、一个入口。标题与当前所选分区保持一致，子页已有标题时不重复叠加。 */
export function CapabilityHub({ defaultTab = 'catalog' }: { defaultTab?: string }) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const raw = params.get('tab');
  const initial = raw && raw.trim() ? raw.trim() : defaultTab;
  const legacy = LEGACY_TABS[initial] ?? null;
  const tab: CapTab = (CAP_TABS as readonly string[]).includes(initial) ? (initial as CapTab) : 'catalog';

  const legacyView = legacy === 'skills'
    ? <Skills />
    : legacy === 'standards'
      ? <Standards />
      : legacy === 'packages'
        ? <Packages />
        : null;

  const showHead = tab === 'catalog' && !legacy;

  return (
    <>
      {showHead && <PageHead title="能力目录" />}
      <TabsBar
        items={[
          { key: 'catalog', label: '能力目录' },
          { key: 'mine', label: '我的能力' },
          { key: 'verify', label: '验证' },
          { key: 'feedback', label: '反馈' },
        ]}
        current={tab}
        onChange={(key) => navigate(key === 'catalog' ? '/capabilities' : `/capabilities?tab=${key}`)}
      />

      {legacy && (
        <div className="capx-note">
          技能、标准、能力包已经并进能力包：它们按版本登记在每个能力包的详情里，这里是汇总视图。
        </div>
      )}

      {legacy && legacyView && (
        <details className="capx-summary">
          <summary className="capx-summary-head">汇总视图</summary>
          <div className="hub-embed">{legacyView}</div>
        </details>
      )}

      {tab === 'catalog' && <CapabilityCatalog />}
      {tab === 'mine' && (
        <div className="hub-embed">
          <Mine />
        </div>
      )}
      {tab === 'verify' && <div className="hub-embed"><Verifications /></div>}
      {tab === 'feedback' && <div className="hub-embed"><Feedback /></div>}
    </>
  );
}

/** 连接诊断：子页面自带标题与说明，这里只保留分区切换。 */
export function AgentHub({ defaultTab = 'diagnose' }: { defaultTab?: 'diagnose' | 'tools' }) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const raw = params.get('tab');
  const tab = raw === 'tools' ? 'tools' : defaultTab === 'tools' ? 'tools' : 'diagnose';

  return (
    <>
      <TabsBar
        items={[
          { key: 'diagnose', label: '诊断' },
          { key: 'tools', label: '工具' },
        ]}
        current={tab}
        onChange={(key) => navigate(key === 'tools' ? '/tools' : '/agent')}
      />
      <div className="hub-embed" hidden={tab !== 'diagnose'}><AgentPage /></div>
      <div className="hub-embed" hidden={tab !== 'tools'}><Tools /></div>
    </>
  );
}

/** 身份与权限 / 记忆：各自是独立完整页面，切换时去各自的正式路径，不再出现身份页里夹一套混合页签。 */
export function IdentityHub({ defaultTab = 'identity' }: { defaultTab?: 'identity' | 'memory' }) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const raw = params.get('tab');
  const tab = raw === 'identity' ? 'identity' : raw === 'memory' ? 'memory' : defaultTab;

  return (
    <>
      <TabsBar
        items={[
          { key: 'identity', label: '身份与权限' },
          { key: 'memory', label: '记忆' },
        ]}
        current={tab}
        onChange={(key) => navigate(key === 'memory' ? '/memory' : '/identity')}
      />
      {tab === 'identity' ? <IdentityPage /> : <Memory />}
    </>
  );
}
