import { Link } from 'react-router-dom';
import '../styles/evidence.css';

/**
 * 关联对象：对象引用列表（不是属性表）。
 * 每行四样：类型徽标 + id 短码 + 该对象自己的状态 + 时间；整行可点，点进去看它自己的第 3 层。
 * 哈希 / 字节 / 耗时属于对象自己的属性，放在对象页，不放父页。
 */
export type ObjectRef = {
  type: string;
  id: string;
  /** 给人看的名字；不传才退回显示 id 短码 */
  label?: string;
  status?: string;
  at?: string;
  /** 对象自己的第 3 层地址 */
  to: string;
};

/** 对象类型一律出中文，别把英文表名甩给用户。 */
const TYPE_LABEL: Record<string, string> = {
  Work: '工作',
  Workspace: '工作',
  WorkspaceEvent: '工作事件',
  Event: '事件',
  Delivery: '交付',
  Result: '结果',
  Verification: '验证',
  ArtifactVersion: '产物版本',
  Assignment: '分工',
  Handoff: '交接单',
  Party: '关系方',
  Contract: '合同',
  Token: '凭据',
  Person: '成员',
  KnowledgeDoc: '知识文档',
  KnowledgeCollection: '知识库',
  CapabilityVersion: '能力版本',
  Capability: '能力包',
  Run: '执行',
  Memory: '记忆',
  Experience: '经验',
  Agent: 'Agent',
};

const STATUS_TONE: Record<string, string> = {
  通过: 'ok',
  pass: 'ok',
  active: 'ok',
  done: 'ok',
  待接单: 'warn',
  未验: 'warn',
  未运行: 'warn',
  已过期: 'warn',
  失败: 'danger',
  fail: 'danger',
  已撤销: 'muted',
};

/** 没有可读名字时，别把主键原样甩出来：剥掉前缀，只留尾 6 位当编号。 */
function shortCode(id: string): string {
  const cleaned = id.replace(/[^0-9a-zA-Z]/g, '');
  return cleaned.slice(-6) || id.slice(-6);
}

export function ObjectRefs({
  refs,
  emptyReason,
  api,
  title = '可追溯对象',
  testId = 'object-refs',
}: {
  refs: ObjectRef[];
  /** 一个对象都没有时写原因，不要退回属性表 */
  emptyReason?: string;
  /** 这批对象来自哪个接口 */
  api?: string;
  title?: string;
  testId?: string;
}) {
  return (
    <details className="evb" open data-testid={testId} data-source={api}>
      <summary className="evb-summary">
        <span className="evb-title">{title}</span>
        <span className="evb-source">{refs.length} 个对象</span>
        <span className="evb-toggle" aria-hidden="true" />
      </summary>
      {refs.length === 0 ? (
        <p className="evb-empty">暂无相关记录{emptyReason ? `：${emptyReason}` : ''}</p>
      ) : (
        <ul className="evb-refs">
          {refs.map((ref) => (
            <li key={`${ref.type}-${ref.id}`}>
              <Link className="evb-ref" to={ref.to}>
                <span className="evb-badge">{TYPE_LABEL[ref.type] ?? ref.type}</span>
                {ref.label ? (
                  <span className="evb-id">{ref.label}</span>
                ) : (
                  <span className="evb-id mono" title={ref.id}>#{shortCode(ref.id)}</span>
                )}
                {ref.status ? <span className={`evb-status is-${STATUS_TONE[ref.status] ?? 'muted'}`}>{ref.status}</span> : null}
                <span className="evb-at">{ref.at || ''}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

/** 每页一行的来源标注：shot 必须是 F:\System8-Research-Tmp 下真实存在的归档实拍；没有就写壳名，不许编。 */
export function PageSource({ product, shot, shell }: { product?: string; shot?: string; shell?: string }) {
  if (!shot) {
    return (
      <p className="pg-source" data-testid="page-source">
        <details>
          <summary>设计依据：这件事没有同工序的对标，按工序自建{shell ? '，沿用现有版式' : ''}</summary>
        </details>
      </p>
    );
  }
  return (
    <p className="pg-source" data-testid="page-source">
      <details>
        <summary>设计依据：对标 {product || '同类产品'}</summary>
        <span className="mono pg-source-path">{shot}</span>
      </details>
    </p>
  );
}