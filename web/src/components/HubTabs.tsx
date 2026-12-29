import { Tabs } from './ui';

const HUB = [
  { key: 'capabilities', label: '能力发现', to: '/capabilities' },
  { key: 'mine', label: '我的能力', to: '/capabilities/mine' },
  { key: 'feedback', label: '我的反馈', to: '/feedback' },
  { key: 'verifications', label: '验证记录', to: '/verifications' },
  { key: 'packages', label: '能力包', to: '/packages' },
  { key: 'skills', label: '技能', to: '/skills' },
  { key: 'standards', label: '标准', to: '/standards' },
  { key: 'tools', label: '工具与 MCP', to: '/tools' },
  { key: 'knowledge', label: '知识', to: '/knowledge' },
  { key: 'memory', label: '记忆', to: '/memory' },
  { key: 'experience', label: '经验', to: '/experience' },
];

export function HubTabs({ current }: { current: string }) {
  return <Tabs items={HUB.map((item) => ({ ...item, key: item.key }))} current={current} />;
}
