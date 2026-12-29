import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Empty, ErrorState, Loading, Pill } from '../components/ui';
import { useToast } from '../components/toast';
import {
  useCreateWorkspace,
  useDiscoverCapabilities,
} from '../lib/queries';
import type { CapDiscoveryItem } from '../lib/types';
import { capName, relativeTime, runtimeLabel } from '../lib/format';

function CapabilityCard({
  item,
  onUse,
  using,
}: {
  item: CapDiscoveryItem;
  onUse: (item: CapDiscoveryItem) => void;
  using: boolean;
}) {
  const tools = item.permission_summary.tools ?? [];
  const toolsText = tools.length > 0
    ? `（工具 ${tools.slice(0, 3).join('、')}${tools.length > 3 ? '…' : ''}）`
    : '';
  return (
    <article className="caps-card">
      <div className="caps-card-top">
        <div className="caps-card-title-wrap">
          <div className="caps-card-name">
            <Link to={`/capabilities/${item.capability_key}`} title={item.capability_key}>{capName(item.capability_key, item.name)}</Link>
            <span className="mono caps-card-version">v{item.current_version}</span>
          </div>
        </div>
        <div className="caps-card-badges">
          {item.acquired && <Pill status="pass" label={`已获取 ${item.acquired.version}`} />}
          {item.update_available && <Pill status="warn" label={`可更新 ${item.update_available.from} → ${item.update_available.to}`} />}
          {!item.acquired && <span className="caps-card-badge">未获取</span>}
        </div>
      </div>

      {item.description && <p className="caps-card-desc">{item.description}</p>}

      <div className="caps-card-meta">
        <div className="caps-card-meta-block">
          <span className="caps-card-meta-label">适用运行环境</span>
          <span className="caps-card-meta-value">
            {item.runtimes.length > 0 ? item.runtimes.map((runtime) => `${runtimeLabel[runtime.runtime] ?? runtime.runtime}${runtime.version_range ? ` ${runtime.version_range}` : ''}`).join(' · ') : '未声明'}
          </span>
        </div>
        <div className="caps-card-meta-block">
          <span className="caps-card-meta-label">类别</span>
          <span className="caps-card-meta-value">{item.category || '未分类'}</span>
        </div>
        <div className="caps-card-meta-block">
          <span className="caps-card-meta-label">工具档位</span>
          <span className="caps-card-meta-value">
            {item.permission_summary.count > 0
              ? `${item.permission_summary.count} 项${toolsText}`
              : '无额外工具'}
          </span>
        </div>
        <div className="caps-card-meta-block">
          <span className="caps-card-meta-label">真实记录</span>
          <span className="caps-card-meta-value">安装 {item.installed.count} · 验证 {item.verified.records}</span>
        </div>
      </div>

      {item.update_available?.permission_change && (
        <div className="caps-card-warn">新版本涉及权限变化；更新前在详情页核对新增权限。</div>
      )}

      <div className="caps-card-foot">
        <span className="caps-card-updated">
          {item.verified.records > 0 && item.verified.last_at
            ? `最近验证 ${relativeTime(item.verified.last_at)}`
            : '尚无真实验证记录'}
        </span>
        <div className="caps-card-actions">
          <Link className="btn btn-sm btn-quiet" to={`/capabilities/${item.capability_key}`}>查看能力</Link>
          <button type="button" className="btn btn-sm" onClick={() => onUse(item)} disabled={using}>
            {using ? '正在建立工作…' : '在工作中使用'}
          </button>
        </div>
      </div>
    </article>
  );
}

/** 能力目录的内容本体：只含工具条与卡片列表，页头与分区由外层 hub 提供。 */
export function CapabilityCatalog() {
  const navigate = useNavigate();
  const toast = useToast();
  const createWorkspace = useCreateWorkspace();
  const [q, setQ] = useState('');
  const [category, setCategory] = useState('');
  const [acquiredOnly, setAcquiredOnly] = useState(false);
  const [usingKey, setUsingKey] = useState('');
  const caps = useDiscoverCapabilities({ q: q.trim(), category, acquired: acquiredOnly ? '1' : '' });

  const useCapability = async (item: CapDiscoveryItem) => {
    setUsingKey(item.capability_key);
    try {
      const workspace = await createWorkspace.mutateAsync({
        title: `${item.name} · 工作`,
        goal: `使用能力 ${item.name}@${item.current_version} 完成一项工作。进入工作空间后，把目标改成具体交付和完成标准。`,
        capability_key: item.capability_key,
        capability_version: item.current_version,
        visibility: 'private',
      });
      navigate(`/work/${workspace.id}`);
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '建立工作失败', 'error', '无法开始工作');
    } finally {
      setUsingKey('');
    }
  };

  return (
    <div className="caps">
      <div className="caps-toolbar">
        <input
          className="input"
          value={q}
          onChange={(event) => setQ(event.target.value)}
          placeholder="搜索能力名称、说明、技能或工具…"
          aria-label="搜索能力"
        />
        <div className="caps-chips">
          <button type="button" className={`chip${category === '' ? ' active' : ''}`} onClick={() => setCategory('')}>全部</button>
          {(caps.data?.facets.categories ?? []).map((item) => (
            <button key={item} type="button" className={`chip${category === item ? ' active' : ''}`} onClick={() => setCategory(item)}>{item}</button>
          ))}
        </div>
        <label className="caps-acquired-toggle">
          <input type="checkbox" checked={acquiredOnly} onChange={(event) => setAcquiredOnly(event.target.checked)} />
          只看已获取
        </label>
      </div>

      {caps.isLoading && <div className="caps-loading"><Loading label="正在读取能力目录" /></div>}
      {caps.isError && <div className="caps-loading"><ErrorState error={caps.error} retry={() => caps.refetch()} /></div>}

      {caps.data && caps.data.items.length === 0 && (
        <Empty
          title={q || category || acquiredOnly ? '没有匹配的能力' : '当前没有可见能力'}
          body={q || category || acquiredOnly ? '调整搜索或筛选项。' : undefined}
          action={<button type="button" className="btn btn-sm" onClick={() => { setQ(''); setCategory(''); setAcquiredOnly(false); }}>清除筛选</button>}
        />
      )}

      {caps.data && caps.data.items.length > 0 && (
        <div className="caps-list">
          {caps.data.items.map((item) => (
            <CapabilityCard
              key={item.capability_key}
              item={item}
              using={usingKey === item.capability_key}
              onUse={(value) => void useCapability(value)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
