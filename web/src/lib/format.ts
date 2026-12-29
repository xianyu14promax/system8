export function formatDate(iso?: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatDay(iso?: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function relativeTime(iso?: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const diff = Date.now() - date.getTime();
  if (diff < 0) {
    const forward = -diff;
    if (forward < 3600_000) return `${Math.round(forward / 60_000)} 分钟后`;
    if (forward < 86_400_000) return `${Math.round(forward / 3_600_000)} 小时后`;
    return `${Math.round(forward / 86_400_000)} 天后`;
  }
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时前`;
  if (diff < 30 * 86_400_000) return `${Math.round(diff / 86_400_000)} 天前`;
  return formatDay(iso);
}

/** 执行耗时：用 started_at → finished_at；还没结束就按到现在算。没有开始时间返回破折号，不猜。 */
export function formatDuration(startIso?: string | null, endIso?: string | null): string {
  const start = startIso ? Date.parse(startIso) : NaN;
  if (!Number.isFinite(start)) return '—';
  const end = endIso ? Date.parse(endIso) : Date.now();
  if (!Number.isFinite(end)) return '—';
  const ms = Math.max(0, end - start);
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest > 0 ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

export function bytes(value?: number | null): string {
  if (value === null || value === undefined) return '—';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

export function shortHash(value?: string | null, size = 12): string {
  if (!value) return '—';
  return value.length > size ? `${value.slice(0, size)}…` : value;
}

export const acceptanceLabel: Record<string, string> = {
  pass: '验收通过',
  fail: '验收失败',
  not_run: '未运行验收',
};

export const decisionLabel: Record<string, string> = {
  accepted: '已接受',
  rejected: '已拒绝',
  pending: '待决定',
};

export const visibilityLabel: Record<string, string> = {
  private: '仅自己',
  team: '团队共享',
  company: '公司共享',
};

export const capabilityLabel: Record<string, string> = {
  'evidence-ledger': '证据台账',
  'solo-to-team': '单兵到团队',
  'sales-brief': '销售简报',
};

export const runtimeLabel: Record<string, string> = {
  'local-claude': '本地执行',
  'local-verifier': '本地校验',
  local: '本地',
  'claude-code': 'Claude Code',
  hermes: 'Hermes',
  codex: 'Codex',
};

/** 能力包名称：数据里只有英文键时换成中文叫法 */
export function capName(key?: string | null, name?: string | null): string {
  if (name && name !== key) return name;
  return (key && capabilityLabel[key]) || name || key || '未命名能力';
}

/** 知识库集合名：person-xxx 这类键换成“某人的个人库” */
export function collectionName(key?: string | null): string {
  if (!key) return '';
  if (key.startsWith('person-')) {
    const who = key.slice('person-'.length);
    return `${who.charAt(0).toUpperCase()}${who.slice(1)} 的个人库`;
  }
  const named: Record<string, string> = {
    'team-content': '团队内容库',
    company: '公司共享库',
    personal: '个人库',
  };
  return named[key] ?? key;
}

/** 只留文件名，去掉集合前缀和本机目录 */
export function fileName(source?: string | null): string {
  if (!source) return '';
  const base = source.split(/[\\/]/).pop() ?? source;
  return base.replace(/-[0-9a-f]{6,}(?=\.[a-z0-9]+$)/i, '');
}

export const scopeDesc: Record<string, string> = {
  'memory:read': '读取自己保存的长期记忆',
  'memory:write': '新增或修改自己的记忆',
  'knowledge:read': '检索公司知识库里的文档',
  'skill:read': '读取企业发布的能力包',
  'capability:publish': '发布和更新能力包',
  'result:sync': '提交交付结果',
  'result:read': '查看自己可见的交付',
  'agent:connect': '上报本机 Agent 的连接状态',
  'agent:verify': '回报验收结论',
  'agent:readback': '读回交付内容',
  'agent:collaborate': '参与分工与交接',
};

/** 团队名 */
export function teamName(team?: string | null): string {
  if (!team) return '未登记';
  const named: Record<string, string> = { content: '内容团队', 'team-content': '内容团队', sales: '销售团队', 'team-sales': '销售团队' };
  return named[team] ?? team;
}

export const scopeLabel: Record<string, string> = {
  'memory:read': '读取个人记忆',
  'memory:write': '写入个人记忆',
  'knowledge:read': '检索知识库',
  'skill:read': '读取能力包',
  'capability:publish': '发布能力包',
  'result:sync': '提交交付',
  'result:read': '查看交付',
  'agent:connect': '连接上报',
  'agent:verify': '验证回报',
  'agent:readback': '读回结果',
  'agent:collaborate': '参与协作',
};

/** 服务端拼好的句子里常夹着主键与英文可见范围；展示前换成短码和中文 */
const MACHINE_ID =
  /\b(?:[a-z][a-z0-9]*:)?(?:ws|res|run|art|tok|ho|asg|evt|cmd|del|ver|exp|cap|demo)[_-][0-9a-z]{6,}(?:-[0-9a-z]+)?\b/gi;

export function plainText(value?: string | null): string {
  if (!value) return '';
  return value
    .replace(MACHINE_ID, (match) => `#${match.replace(/[^0-9a-z]/gi, '').slice(-6)}`)
    .replace(/\b(company|team|private)\b/g, (word) => visibilityLabel[word] ?? word);
}

/** 句子里夹的编号直接拿掉，读起来才像人话 */
export function plainSentence(value?: string | null): string {
  return plainText(value)
    .replace(/\s*#[0-9a-z]{4,8}/gi, '')
    .replace(/\s*@[0-9a-f]{6,}/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/（\s+/g, '（')
    .replace(/\s+）/g, '）')
    .replace(/^[：:，,\s]+/, '')
    .trim();
}

export const toolLabel: Record<string, string> = {
  'web.login': '浏览器登录',
  'web.logout': '退出登录',
  'capability.acquire': '获取能力包',
  'capability.release': '放弃能力包',
  'memory.write': '写入记忆',
  'memory.delete': '删除记忆',
  'result.decision': '接受决定',
  'result.share': '调整共享范围',
  'token.issue': '签发 Token',
  'token.revoke': '撤销 Token',
  'experience.create': '登记经验',
  'uploads.complete': '上传产物',
  memory_read: 'MCP 读取记忆',
  memory_write: 'MCP 写入记忆',
  knowledge_search: 'MCP 知识检索',
  skill_list: 'MCP 能力包列表',
  skill_get: 'MCP 能力包详情',
  standard_get: 'MCP 验收标准',
  sync_result: 'MCP 同步结果',
  result_search: 'MCP 检索交付',
  whoami: 'MCP 身份确认',
  capability_acquired_list: 'MCP 已获取能力',
  capability_get: 'MCP 能力详情',
  capability_versions: 'MCP 能力版本',
  capability_update_check: 'MCP 检查更新',
  capability_report_installation: 'MCP 登记安装',
  capability_report_verification: 'MCP 登记验证',
  capability_feedback: 'MCP 能力反馈',
  authorization_check: 'MCP 授权检查',
};

export function toneFor(status?: string | null): 'pass' | 'warn' | 'fail' | 'unknown' | 'plain' {
  if (!status) return 'plain';
  if (['pass', 'accepted', 'installed'].includes(status)) return 'pass';
  if (['fail', 'rejected'].includes(status)) return 'fail';
  if (['not_run', 'pending', 'warn'].includes(status)) return 'warn';
  return 'unknown';
}

export function initials(name: string): string {
  return name.slice(0, 1).toUpperCase();
}

export const verificationTypeLabel: Record<string, string> = {
  structure: '结构检查',
  manifest: 'Manifest 检查',
  dependency: '依赖检查',
  runtime: 'Runtime 检查',
  real_run: '真实运行',
  business: '业务效果',
};

export const installStatusLabel: Record<string, string> = {
  installed: '已安装',
  failed: '安装失败',
  removed: '已移除',
};

export const verificationStatusLabel: Record<string, string> = {
  pass: '通过',
  fail: '失败',
  not_run: '未运行',
};

export const permissionKindLabel: Record<string, string> = {
  filesystem: '文件系统',
  network: '网络',
  tool: '工具调用',
  scope: '权限范围',
};

export const updateDecisionLabel: Record<string, string> = {
  confirmed: '确认更新',
  dismissed: '暂不更新',
};

/* ---------- P3.1 发布者 / P3.2 反馈标签 ---------- */

export const lifecycleLabel: Record<string, string> = {
  published: '已发布',
  unpublished: '已下架',
};

export const draftStatusLabel: Record<string, string> = {
  draft: '草稿',
  published: '已发布',
  discarded: '已丢弃',
};

export const feedbackKindLabel: Record<string, string> = {
  usage: '使用反馈',
  installation: '安装问题',
  runtime: 'Runtime 问题',
  documentation: '文档问题',
  quality: '质量问题',
  suggestion: '改进建议',
  other: '其他',
  issue: '问题反馈',
  improvement: '改进建议',
};

export const feedbackStatusLabel: Record<string, string> = {
  submitted: '待受理',
  reviewed: '已查看',
  resolved: '已解决',
};

export const validationLevelLabel: Record<string, string> = {
  PASS: '通过',
  WARNING: '警告',
  FAIL: '未通过',
};

export function ratingLabel(rating: number | null | undefined): string {
  if (rating === null || rating === undefined) return '未评分';
  return `${rating} / 5`;
}

/** 工作状态：数据库里是英文枚举，界面上只许出现中文。 */
export const workspaceStatusLabel: Record<string, string> = {
  draft: '草稿',
  active: '进行中',
  paused: '已暂停',
  ready: '上下文已就绪',
  submitted: '已提交',
  closed: '已归档',
  archived: '已归档',
};
