import { useState, type FormEvent } from 'react';
import { useLogin } from '../lib/queries';
import { ApiError } from '../lib/api';
import { useToast } from '../components/toast';

export function Login({ onSuccess }: { onSuccess: () => void }) {
  const [token, setToken] = useState('');
  const login = useLogin();
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!token.trim()) {
      setError('请先粘贴 Agent Token。');
      return;
    }
    try {
      await login.mutateAsync(token.trim());
      toast.push('会话已建立，正在进入工作台。', 'ok', '登录成功');
      onSuccess();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '登录失败，请检查 Token 与服务端状态。');
    }
  };

  return (
    <div className="login">
      <section className="login-brand">
        <div className="stack" style={{ gap: 6 }}>
          <div className="kicker">SYSTEM 8 · CAPABILITY CLOUD</div>
          <div className="brand-line" style={{ marginTop: 2 }}>
            <span>公司能力中台 + 权限 + 交付</span>
            <span>127.0.0.1</span>
          </div>
        </div>

        <div className="stack-lg" style={{ margin: '60px 0 auto' }}>
          <h1 className="display">能力<br />云</h1>
          <div className="login-sub">
            <p>
              云端发布知识、记忆、技能、工具与验收标准；你在自己的电脑上使用自己的 Agent 与 Runtime，
              自主决定哪些结果提交到云端。
            </p>
            <div className="login-points">
              <div className="login-point"><span className="mono">01</span><span>能力资产统一目录，区分已发布 / 已获取 / 已安装 / 已验证，不靠标签冒充状态。</span></div>
              <div className="login-point"><span className="mono">02</span><span>权限在后端校验。前端隐藏按钮不算控制，Token 可随时撤销。</span></div>
              <div className="login-point"><span className="mono">03</span><span>交付只包含你主动同步的数据，默认仅自己可见；完整性、来源、验收分开判定。</span></div>
            </div>
          </div>
        </div>

        <div className="row-between" style={{ borderTop: '1px solid var(--rule)', paddingTop: 14 }}>
          <span className="mono tiny muted">SYSTEM8 / FRONTEND v0.3</span>
          <span className="mono tiny muted">MCP · REST v1</span>
        </div>
      </section>

      <section className="login-form-wrap">
        <form className="login-form" onSubmit={submit}>
          <div>
            <div className="kicker" style={{ marginBottom: 8 }}>身份接入</div>
            <h2 className="display" style={{ fontSize: 28 }}>用 Agent Token 进入</h2>
            <p className="soft small" style={{ marginTop: 8 }}>
              在项目终端执行下面命令签发一个 Token，粘贴到此处。Token 只在登录时使用一次，
              服务端会换成 HttpOnly 会话 Cookie，不写入浏览器存储。
            </p>
          </div>

          <div className="token-value mono" style={{ fontSize: 11.5 }}>
            node src/token.mjs issue --person alice --label web
          </div>

          <div className="field">
            <label className="field-label" htmlFor="token">Agent Token</label>
            <input
              id="token"
              className="input mono"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder="cc_…"
              autoComplete="off"
              spellCheck={false}
            />
            {error && <div className="field-error" role="alert">{error}</div>}
          </div>

          <button type="submit" className="btn btn-primary btn-lg" disabled={login.isPending}>
            {login.isPending ? '正在校验 Token…' : '建立会话'}
          </button>

          <div className="notice">
            会话只引用 Token 记录；Token 撤销或过期后，下一次请求立即失效。
            当前原型只监听本机回环地址，不对外暴露。
          </div>
        </form>
      </section>
    </div>
  );
}
