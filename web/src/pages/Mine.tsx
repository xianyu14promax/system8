import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { PageHead, Section, Loading, ErrorState, Empty, Pill } from '../components/ui';
import { Dialog } from '../components/overlays';
import { useMyCapabilities, useMyFeedback, useReleaseCapabilityV2 } from '../lib/queries';
import { ApiError } from '../lib/api';
import {
  capName,
  formatDate,
  installStatusLabel,
  verificationStatusLabel,
} from '../lib/format';
import { useToast } from '../components/toast';
import type { MyCapabilityItem } from '../lib/types';

type MineGroup = 'active' | 'updatable' | 'needsConfirm';

function groupOf(item: MyCapabilityItem): MineGroup {
  if (item.unavailable) return 'needsConfirm';
  if (item.update?.available) return 'updatable';
  const unmet = (item.dependencies ?? []).filter((dep) => dep.required && !dep.satisfied);
  if (unmet.length > 0 || item.update?.requires_reconfirmation) return 'needsConfirm';
  return 'active';
}

const GROUP_META: Record<MineGroup, { title: string; note: string; emptyTitle: string; emptyBody: string }> = {
  active: {
    title: '已获取',
    note: '版本生效中，依赖已满足，无待办确认',
    emptyTitle: '没有生效中的获取记录',
    emptyBody: '先到能力发现目录浏览。',
  },
  updatable: {
    title: '可更新',
    note: '存在更新版本；行内可直达更新页',
    emptyTitle: '当前没有可更新的能力',
    emptyBody: '已获取版本都在最新发布状态。',
  },
  needsConfirm: {
    title: '需确认',
    note: '版本不可读、依赖未满足，或更新前需重新确认权限',
    emptyTitle: '没有需要确认的获取记录',
    emptyBody: '获取记录均已闭环。',
  },
};

function MineRow({ item, onRelease }: { item: MyCapabilityItem; onRelease: (item: MyCapabilityItem) => void }) {
  if (item.unavailable) {
    return (
      <tr className="record">
        <td>
          <div className="record-main">
            <span className="record-title">{capName(item.capability_key)}</span>
            <span className="record-sub">{item.reason ?? '已获取版本不再可读或已下线'}</span>
          </div>
        </td>
        <td colSpan={4}><Pill status="fail" label="不可用" /></td>
      </tr>
    );
  }

  const installations = item.installations ?? [];
  const verification = item.verification;
  const update = item.update;
  const deps = item.dependencies ?? [];
  const unmet = deps.filter((dep) => dep.required && !dep.satisfied);

  return (
    <tr className="record">
      <td>
        <div className="record-main">
          <Link className="record-title" to={`/capabilities/${item.capability_key}`}>{capName(item.capability_key, item.name)}</Link>
          <span className="record-sub">锁定 v{item.version} · 获取于 {formatDate(item.acquired_at)}</span>
          {unmet.length > 0 && (
            <span className="tag" style={{ color: 'var(--fail)' }}>{unmet.length} 项依赖未满足</span>
          )}
          {update?.requires_reconfirmation && (
            <span className="tag" style={{ color: 'var(--warn)' }}>新版本权限/依赖有变化，更新前需重新确认</span>
          )}
        </div>
      </td>
      <td>
        <div className="stack" style={{ gap: 4 }}>
          <span className="tag">依赖</span>
          {deps.length === 0 && <span className="small muted">无声明依赖</span>}
          {deps.map((dep) => (
            <span className="small" key={dep.capability}>
              <Pill status={dep.satisfied ? 'pass' : 'fail'} label={dep.satisfied ? '已满足' : '未满足'} />
              <span className="mono tiny" style={{ marginLeft: 6 }}>{dep.capability}{dep.resolved_version ? `@${dep.resolved_version}` : ''}</span>
            </span>
          ))}
        </div>
      </td>
      <td>
        <div className="stack" style={{ gap: 4 }}>
          <span className="tag">安装记录</span>
          {installations.length === 0 && <span className="small muted">无安装回报</span>}
          {installations.map((inst) => (
            <span className="small" key={inst.id}>
              <span className="mono">{inst.agent_id}</span>
              <span className="muted"> · {inst.runtime} v{inst.version}</span>
              <span className="tag" style={{ marginLeft: 6 }}>{installStatusLabel[inst.installation_status] ?? inst.installation_status}</span>
            </span>
          ))}
        </div>
      </td>
      <td>
        <div className="stack" style={{ gap: 4 }}>
          <span className="tag">验证状态</span>
          {verification && verification.records > 0 ? (
            <>
              <Pill status={verification.verified ? 'pass' : 'warn'} label={verification.verified ? '已验证' : '未通过强验证'} />
              <span className="tiny muted">{verification.records} 条记录 · 最近 {verificationStatusLabel[verification.last_status] ?? verification.last_status}</span>
            </>
          ) : (
            <Pill status="not_run" label="无验证记录" />
          )}
        </div>
      </td>
      <td>
        <div className="record-end" style={{ flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
          {update?.available ? (
            <Link className="btn btn-sm" to={`/capabilities/${item.capability_key}/update`}>
              更新 {update.from_version} → {update.to_version}
            </Link>
          ) : (
            <span className="tiny muted">最新 v{item.latest_version ?? item.version}</span>
          )}
          <button type="button" className="btn btn-sm btn-danger" onClick={() => onRelease(item)}>撤销获取</button>
        </div>
      </td>
    </tr>
  );
}

function MineGroupTable({ items, onRelease }: { items: MyCapabilityItem[]; onRelease: (item: MyCapabilityItem) => void }) {
  if (items.length === 0) return null;
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th style={{ width: '26%' }}>能力</th>
            <th style={{ width: '20%' }}>依赖</th>
            <th style={{ width: '20%' }}>安装记录</th>
            <th style={{ width: '18%' }}>验证状态</th>
            <th style={{ width: '16%' }}>操作</th>
          </tr>
        </thead>
        <tbody className="records">
          {items.map((item) => <MineRow key={item.capability_key} item={item} onRelease={onRelease} />)}
        </tbody>
      </table>
    </div>
  );
}

export function Mine() {
  const toast = useToast();
  const mine = useMyCapabilities();
  const feedback = useMyFeedback();
  const release = useReleaseCapabilityV2();
  const [releaseTarget, setReleaseTarget] = useState<MyCapabilityItem | null>(null);

  const items = mine.data?.items ?? [];

  const groups = useMemo(() => {
    const grouped: Record<MineGroup, MyCapabilityItem[]> = { active: [], updatable: [], needsConfirm: [] };
    for (const item of items) grouped[groupOf(item)].push(item);
    return grouped;
  }, [items]);

  const doRelease = async () => {
    if (!releaseTarget) return;
    try {
      const result = await release.mutateAsync(releaseTarget.capability_key);
      toast.push(result.message || '获取已撤销。', 'ok', '已撤销获取');
      setReleaseTarget(null);
    } catch (error) {
      toast.push(error instanceof Error ? error.message : '操作失败', 'error', '撤销失败');
    }
  };

  return (
    <>
      <PageHead
        title="我的能力"
        actions={
          <Link className="btn" to="/feedback">
            我的反馈{feedback.data ? `（${feedback.data.counts.total}）` : ''}
          </Link>
        }
      />

      {mine.isLoading && <Section index="01" title="我的能力"><Loading /></Section>}
      {mine.isError && <Section index="01" title="我的能力"><ErrorState error={mine.error} retry={() => mine.refetch()} /></Section>}

      {mine.data && items.length === 0 && (
        <Section index="01" title="我的能力" note="0 条">
          <Empty
            title="还没有获取任何能力"
            body="到能力目录挑一项能力获取并安装，装好回报后会出现在这里。"
            action={<Link className="btn btn-sm" to="/capabilities">去能力目录</Link>}
          />
        </Section>
      )}

      {mine.data && items.length > 0 && (['updatable', 'needsConfirm', 'active'] as MineGroup[]).map((group, index) => {
        const meta = GROUP_META[group];
        const rows = groups[group];
        if (rows.length === 0) return null;
        return (
          <Section
            key={group}
            index={String(index + 1).padStart(2, '0')}
            title={meta.title}
            note={`${meta.note} · ${rows.length} 条`}
          >
            <MineGroupTable items={rows} onRelease={setReleaseTarget} />
          </Section>
        );
      })}

      {mine.data && (
        <Section index={items.length === 0 ? '02' : '04'} title="记录说明">
          <div className="notice">
            安装记录来自本地 Agent 回报或手动登记。撤销获取不会删除设备上已安装的副本。
          </div>
        </Section>
      )}

      <Dialog
        open={Boolean(releaseTarget)}
        title="撤销获取该能力？"
        kicker="我的能力"
        onClose={() => setReleaseTarget(null)}
        footer={<>
          <button type="button" className="btn" onClick={() => setReleaseTarget(null)} disabled={release.isPending}>取消</button>
          <button type="button" className="btn btn-danger" onClick={doRelease} disabled={release.isPending}>
            {release.isPending ? '撤销中…' : '确认撤销'}
          </button>
        </>}
      >
        <div className="stack">
          <div className="notice">
            将撤销 <span className="mono">{releaseTarget?.capability_key}@{releaseTarget?.version}</span> 的获取记录；
            本地已安装的副本不会被云端删除。
          </div>
          {release.isError && (
            <div className="error-box" role="alert">
              <div className="error-title">撤销失败 · {release.error instanceof ApiError ? `${release.error.status} / ${release.error.code}` : 'REQUEST_FAILED'}</div>
              <div className="error-body">{release.error instanceof Error ? release.error.message : '请求失败'}</div>
            </div>
          )}
        </div>
      </Dialog>
    </>
  );
}
