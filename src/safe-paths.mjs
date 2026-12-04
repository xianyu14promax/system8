import fs from 'node:fs';
import path from 'node:path';
import { RESULTS_DIR } from './paths.mjs';

export class PathSecurityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PathSecurityError';
    this.code = 'PATH_REJECTED';
  }
}

const RUN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
const RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/**
 * 统一单层文件名/路径段校验。上传的每一段、sync_result 的产物名都走这里，
 * 避免两套接口各自维护一套不一致的文件名规则。
 */
export function normalizeFileName(value, label = '文件名') {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()) throw new PathSecurityError(`${label} 不合法`);
  if (/[/\\\0]/.test(value) || /[\u0000-\u001f\u007f]/.test(value)) throw new PathSecurityError(`${label} 包含路径分隔符或控制字符`);
  if (value === '.' || value === '..' || value.includes('..') || /%(?:2e|2f|5c)/i.test(value)) throw new PathSecurityError(`${label} 包含点号路径`);
  if (value.endsWith('.') || RESERVED_NAME_RE.test(value)) throw new PathSecurityError(`${label} 是跨平台保留名称`);
  return value;
}

/**
 * run_id 是标识符，不是路径片段。拒绝点号路径、分隔符、编码字符、
 * 控制字符和首尾空白；统一交给文件系统前统一转小写，与 results 索引一致。
 */
export function normalizeRunId(value) {
  if (typeof value !== 'string') throw new PathSecurityError('run_id 必须是字符串');
  if (value !== value.trim() || value.length === 0) throw new PathSecurityError('run_id 不能为空或包含首尾空白');
  if (value === '.' || value === '..' || value.includes('..')) throw new PathSecurityError('run_id 不能包含点号路径');
  if (value.endsWith('.')) throw new PathSecurityError('run_id 不能以点号结尾');
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)) throw new PathSecurityError('run_id 不能使用保留设备名');
  if (!RUN_ID_RE.test(value)) throw new PathSecurityError('run_id 只允许字母、数字、点、下划线、连字符，且必须以字母或数字开头（最长 80）');
  return value.toLowerCase();
}

function assertComponent(value, label) {
  if (typeof value !== 'string' || !value.trim() || value === '.' || value === '..') {
    throw new PathSecurityError(`${label} 不合法`);
  }
  if (/[/\\\0]/.test(value) || value.includes('..')) {
    throw new PathSecurityError(`${label} 包含路径分隔符或点号路径`);
  }
}

function relativeInside(root, candidate) {
  const rel = path.relative(root, candidate);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function assertNoSymlinkComponents(root, candidate) {
  if (fs.existsSync(root) && fs.lstatSync(root).isSymbolicLink()) throw new PathSecurityError('授权根目录不能是符号链接');
  const rel = path.relative(root, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new PathSecurityError('目标不在授权目录');
  let current = root;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    if (!fs.existsSync(current)) continue;
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) throw new PathSecurityError('目标路径包含符号链接');
  }
}

/**
 * 将相对路径解析到 root 内；拒绝绝对路径、..、NUL 和已有的符号链接组件。
 * 这是写文件前的边界检查，不是“字符串前缀”检查。
 */
export function resolveWithin(root, relativePath, label = '相对路径') {
  if (typeof relativePath !== 'string' || !relativePath.trim() || relativePath.includes('\0')) {
    throw new PathSecurityError(`${label} 不合法`);
  }
  const base = path.resolve(root);
  const candidate = path.resolve(base, relativePath);
  if (!relativeInside(base, candidate)) throw new PathSecurityError(`${label} 越出授权目录`);
  assertNoSymlinkComponents(base, candidate);
  return candidate;
}

export function resolveRunDir(personId, runId) {
  assertComponent(personId, 'person_id');
  const normalized = normalizeRunId(runId);
  const root = path.resolve(RESULTS_DIR);
  const dir = path.resolve(root, personId, normalized);
  if (!relativeInside(root, dir)) throw new PathSecurityError('结果目录越出授权目录');
  assertNoSymlinkComponents(root, dir);
  return dir;
}

/**
 * 兼容 results.payload.artifacts[].path：该路径相对于 RESULTS_DIR，
 * 例如 alice/demo-001/file.md；必须同时落在 person/run 目录内。
 */
export function resolveArtifactPath(personId, runId, artifactPath) {
  if (typeof artifactPath !== 'string' || !artifactPath.trim() || artifactPath.includes('\0')) {
    throw new PathSecurityError('产物路径不合法');
  }
  const base = resolveRunDir(personId, runId);
  const root = path.resolve(RESULTS_DIR);
  const candidate = path.resolve(root, artifactPath);
  if (!relativeInside(base, candidate)) throw new PathSecurityError('产物路径越出结果目录');
  assertNoSymlinkComponents(base, candidate);
  return candidate;
}
