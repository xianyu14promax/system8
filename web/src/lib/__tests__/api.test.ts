import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ApiError, api, uploadCall } from '../api';

const events: string[] = [];

beforeEach(() => {
  events.length = 0;
  vi.stubGlobal('window', {
    dispatchEvent: (event: Event) => {
      events.push(event.type);
      return true;
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('api client', () => {
  test('成功响应解包 { data }，GET 带 CSRF 头与同源凭据', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ data: { ok: true } }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await api.get<{ ok: boolean }>('/api/v1/meta');
    expect(result).toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v1/meta');
    expect(init.credentials).toBe('same-origin');
    expect((init.headers as Record<string, string>)['x-system8-request']).toBe('1');
  });

  test('POST 序列化 JSON 并携带请求头', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ data: null }));
    vi.stubGlobal('fetch', fetchMock);
    await api.post('/api/v1/memory', { key: 'k', value: 'v' });
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['content-type']).toBe('application/json');
    expect(init.body).toBe(JSON.stringify({ key: 'k', value: 'v' }));
  });

  test('后端错误转成 ApiError，保留状态码与业务码', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: { code: 'FORBIDDEN', message: '没有权限' } }, 403)));
    await expect(api.del('/api/v1/results/x')).rejects.toMatchObject({
      name: 'ApiError',
      status: 403,
      code: 'FORBIDDEN',
      message: '没有权限',
    } satisfies Partial<ApiError>);
  });

  test('会话失效时派发 s8:unauth 事件', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: { code: 'SESSION_INVALID', message: '请重新登录' } }, 401)));
    await expect(api.get('/api/v1/overview')).rejects.toBeInstanceOf(ApiError);
    expect(events).toContain('s8:unauth');
  });

  test('上传接口不按 { data } 解包，保持与 CLI 一致', async () => {
    const raw = { run_id: 'alice:r1', artifact_count: 1 };
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(raw)));
    await expect(uploadCall('/api/v1/uploads/complete', 'POST', { run_id: 'r1' })).resolves.toEqual(raw);
  });

  test('上传失败同样抛 ApiError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: { message: 'SHA256 不匹配' } }, 400)));
    await expect(uploadCall('/api/v1/uploads/complete', 'POST', {})).rejects.toBeInstanceOf(ApiError);
  });
});
