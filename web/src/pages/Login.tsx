import { useState, type FormEvent } from 'react';
import { useLogin } from '../lib/queries';
import { ApiError } from '../lib/api';

export function Login({ onSuccess }: { onSuccess: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const login = useLogin();
  const [error, setError] = useState<string | null>(null);

  const fillDemo = (id: string, secret: string) => {
    setUsername(id);
    setPassword(secret);
    setError(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!username.trim() || !password) {
      setError('请输入账号和密码。');
      return;
    }
    try {
      await login.mutateAsync({ username: username.trim(), password });
      onSuccess();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '登录失败，请检查账号密码与服务端状态。');
    }
  };

  return (
    <div className="login">
      <form className="login-form" onSubmit={submit} autoComplete="on">
        <div className="row" style={{ gap: 10 }}>
          <span className="brand-logo">8</span>
          <span className="brand-text">
            <span className="brand-name">System 8</span>
            <span className="brand-sub">能力云</span>
          </span>
        </div>

        <div className="stack" style={{ gap: 6 }}>
          <h2 className="display" style={{ fontSize: 16, lineHeight: '24px' }}>登录</h2>
        </div>

        <div className="login-demo">
          <span className="login-demo-label">演示账号</span>
          {[
            ['alice', 'alice123', 'Alice'],
            ['bob', 'bob123', 'Bob'],
            ['carol', 'carol123', 'Carol'],
          ].map(([id, secret, label]) => (
            <button
              key={id}
              type="button"
              className="login-demo-btn"
              onClick={() => fillDemo(id, secret)}
              aria-label={`填入 ${label}`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="field">
          <label className="field-label" htmlFor="username">账号</label>
          <input
            id="username"
            className="input"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            placeholder="账号"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
          />
        </div>

        <div className="field">
          <label className="field-label" htmlFor="password">密码</label>
          <input
            id="password"
            className="input"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="密码"
            autoComplete="current-password"
          />
          {error && <div className="field-error" role="alert">{error}</div>}
        </div>

        <button type="submit" className="btn btn-primary btn-lg" disabled={login.isPending}>
          {login.isPending ? '正在登录…' : '登录'}
        </button>
      </form>
    </div>
  );
}
