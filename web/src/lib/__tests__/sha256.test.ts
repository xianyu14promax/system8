import { describe, expect, test } from 'vitest';
import { sha256Text } from '../sha256';

describe('sha256Text', () => {
  test('与标准测试向量一致', async () => {
    // NIST 向量：空串与 "abc"
    await expect(sha256Text('')).resolves.toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    await expect(sha256Text('abc')).resolves.toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  test('中文内容编码为 UTF-8 后计算', async () => {
    const digest = await sha256Text('能力云');
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).not.toBe(await sha256Text('能力云 '));
  });
});
