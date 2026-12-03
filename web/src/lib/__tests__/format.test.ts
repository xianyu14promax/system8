import { describe, expect, test } from 'vitest';
import {
  acceptanceLabel,
  bytes,
  decisionLabel,
  formatDate,
  initials,
  relativeTime,
  scopeLabel,
  shortHash,
  toneFor,
  visibilityLabel,
} from '../format';

describe('format', () => {
  test('日期缺失或非法时返回破折号，而不是伪造时间', () => {
    expect(formatDate(undefined)).toBe('—');
    expect(formatDate('not-a-date')).toBe('—');
    expect(formatDate('2026-12-03T09:00:00.000Z')).toMatch(/^2026-12-03 \d{2}:\d{2}$/);
  });

  test('相对时间按真实差值计算', () => {
    const now = Date.now();
    expect(relativeTime(new Date(now - 30_000).toISOString())).toBe('刚刚');
    expect(relativeTime(new Date(now - 5 * 60_000).toISOString())).toBe('5 分钟前');
    expect(relativeTime(new Date(now + 2 * 3_600_000).toISOString())).toBe('2 小时后');
  });

  test('字节、哈希截断只在有值时展示', () => {
    expect(bytes(null)).toBe('—');
    expect(bytes(75)).toBe('75 B');
    expect(bytes(2048)).toBe('2.0 KB');
    expect(shortHash(undefined)).toBe('—');
    expect(shortHash('a'.repeat(64), 16)).toBe(`${'a'.repeat(16)}…`);
    expect(shortHash('abc', 16)).toBe('abc');
  });

  test('状态与范围的标签映射与后端枚举一致', () => {
    expect(visibilityLabel.private).toBe('仅自己');
    expect(visibilityLabel.team).toBe('团队共享');
    expect(decisionLabel.accepted).toBe('已接受');
    expect(acceptanceLabel.not_run).toBe('未运行验收');
    expect(scopeLabel['knowledge:read']).toBe('检索知识库');
  });

  test('toneFor 不把未知状态误判为通过', () => {
    expect(toneFor('pass')).toBe('pass');
    expect(toneFor('accepted')).toBe('pass');
    expect(toneFor('fail')).toBe('fail');
    expect(toneFor('pending')).toBe('warn');
    expect(toneFor('business_goal')).toBe('unknown');
    expect(toneFor(null)).toBe('plain');
  });

  test('initials 处理空字符串与中文', () => {
    expect(initials('alice')).toBe('A');
    expect(initials('张三')).toBe('张');
  });
});
