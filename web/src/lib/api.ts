export class ApiError extends Error {
  status: number;
  code: string;
  detail?: unknown;

  constructor(status: number, code: string, message: string, detail?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  body?: unknown;
  raw?: BodyInit;
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

async function parse(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {
    'x-system8-request': '1',
    ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(options.headers ?? {}),
  };
  const response = await fetch(path, {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    headers,
    body: options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
    signal: options.signal,
  });

  const payload = await parse(response);

  if (!response.ok) {
    const error = (payload as { error?: { code?: string; message?: string; detail?: unknown } } | null)?.error;
    if (response.status === 401 && error?.code === 'SESSION_INVALID') {
      window.dispatchEvent(new Event('s8:unauth'));
    }
    throw new ApiError(response.status, error?.code ?? `HTTP_${response.status}`, error?.message ?? `请求失败（${response.status}）`, error?.detail);
  }
  return (payload as { data: T }).data;
}

export const api = {
  get: <T>(path: string, signal?: AbortSignal) => request<T>(path, { signal }),
  post: <T>(path: string, body?: unknown) => request<T>(path, { method: 'POST', body }),
  put: <T>(path: string, body?: unknown) => request<T>(path, { method: 'PUT', body }),
  patch: <T>(path: string, body?: unknown) => request<T>(path, { method: 'PATCH', body }),
  del: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
  rawPut: <T>(path: string, raw: BodyInit, headers?: Record<string, string>) =>
    request<T>(path, { method: 'PUT', raw, headers }),
};

/** 上传接口不属于 { data } 包装，单独处理（与 CLI 保持同一响应结构）。 */
export async function uploadCall<T>(path: string, method: 'POST' | 'PUT' | 'GET', body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'x-system8-request': '1' };
  let payloadBody: BodyInit | undefined;
  if (body instanceof Blob) {
    headers['content-type'] = 'application/octet-stream';
    payloadBody = body as BodyInit;
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payloadBody = JSON.stringify(body);
  }
  const response = await fetch(path, { method, credentials: 'same-origin', headers, body: payloadBody });
  const payload = await parse(response);
  if (!response.ok) {
    const error = (payload as { error?: { code?: string; message?: string } } | null)?.error;
    throw new ApiError(response.status, error?.code ?? `HTTP_${response.status}`, error?.message ?? `上传失败（${response.status}）`);
  }
  return payload as T;
}
