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

export const scopeLabel: Record<string, string> = {
  'memory:read': '读取个人记忆',
  'memory:write': '写入个人记忆',
  'knowledge:read': '检索知识库',
  'skill:read': '读取能力包',
  'result:sync': '提交交付',
  'result:read': '查看交付',
};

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
