# 安全与仓库边界

## 不进入 Git 的内容

- `data/`：SQLite 数据库、`people.json`、知识文件、结果文件、上传临时文件。
- `node_modules/`。
- `capabilities/solo-to-team/source/`：117MB 级外部参考仓库副本。
- `tests/*.log`、`tests/.tmp/`、`tests/fixtures/sync-run/`、`tests/fixtures/claude-run/`。
- `.env`、私钥、证书、`secrets*`。

## Token 说明

- 仓库中没有生产 Token，也没有演示 Token 明文。
- 本地演示 Token 只放在被忽略的 `data/people.json` 的 `demo_token` 字段，仅用于本地演示和测试，不是生产凭证。
- 数据库只存 Token 的 SHA256；`data/people.json` 中的 `token_sha256` 用于本地播种，整目录已被 `.gitignore` 排除。
- 上线前必须替换演示 Token，并接入密钥轮换、TLS、共享限流和正式身份。

## 公网边界

当前服务默认只监听 `127.0.0.1`。非 loopback 绑定会被拒绝，除非显式设置 `CAPCLOUD_ALLOW_INSECURE=1`。在 TLS、身份认证、凭证保护、限流、审计和部署边界完成前，不得开放公网，也不得作为正式云端服务交给外部员工使用。
