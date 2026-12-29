import {
  CLIENT_TOKEN_ENV,
  clientReadback,
  connectClient,
  disconnectClient,
  getConnectionRecord,
  getAuthorization,
  listAdapters,
  listAuthorizations,
  listConnectionRecords,
  persistTokenEnv,
  previewClient,
  probeCapabilitiesWithToken,
  recordConnection,
  requireClientAuthorization,
  revokeAuthorization,
  rollbackClient,
  scanClients,
  upsertAuthorization,
  verifyWithToken,
} from './agent-clients.mjs';
import { recordAudit, verifyToken } from './tokens.mjs';
import { getDb } from './store.mjs';
import { emitEvent } from './events.mjs';

function statusOf(item, record) {
  if (!item.installed && !item.config_exists) return 'not_installed';
  if (item.system8.conflict) return 'conflict';
  if (!item.system8.configured) {
    if (record?.status === 'disconnected') return 'disconnected';
    return item.installed ? 'installed' : 'config_only';
  }
  if (record?.status === 'error' && record?.last_error) return 'error';
  const sameFile = Boolean(record?.config_sha256 && item.config_sha256 && record.config_sha256 === item.config_sha256);
  if (record?.verify_ok === 1 && sameFile) return 'verified';
  return record?.status === 'configured' ? 'configured' : 'config_written';
}

export function mountAgentConnectRoutes(api, { requireScope, csrf, fail, wrap, mcpUrl }) {
  api.get('/agent-clients', requireScope('result:read'), wrap(async (req, res) => {
    const force = String(req.query?.force ?? '') === '1';
    const scanned = await scanClients({ force });
    const records = new Map(listConnectionRecords(req.person.id).map((row) => [row.client_key, row]));
    res.json({
      data: {
        mcp_url: mcpUrl,
        token_env: CLIENT_TOKEN_ENV,
        adapters: listAdapters(),
        items: scanned.map((item) => {
          const record = records.get(item.key) ?? null;
          return {
            ...item,
            status: statusOf(item, record),
            authorization: getAuthorization(req.person.id, item.key),
            connection: record ? {
              status: record.status,
              connected_at: record.connected_at,
              backup_path: record.backup_path,
              config_sha256: record.config_sha256,
              last_verified_at: record.last_verified_at,
              verify_ok: record.verify_ok == null ? null : Boolean(record.verify_ok),
              verify_detail: record.verify_detail,
              last_error: record.last_error,
            } : null,
          };
        }),
      },
    });
  }));

  // 将已签发给本人的 Agent Token 持久化到 Windows 用户环境变量，避免客户端重新登录后读不到令牌。
  api.post('/agent-clients/token-env', requireScope('result:sync'), csrf, wrap(async (req, res) => {
    const token = String(req.body?.token ?? '').trim();
    if (!token) throw fail(400, 'TOKEN_REQUIRED', '需要一枚 Agent Token');
    const verified = verifyToken(token);
    if (!verified) throw fail(401, 'TOKEN_INVALID', 'Token 无效、已撤销或已过期');
    if (verified.personId !== req.person.id) throw fail(403, 'TOKEN_IDENTITY_MISMATCH', '只能持久化当前登录人的 Token');
    const outcome = await persistTokenEnv(token);
    recordAudit(req.person.id, req.session.tokenId, 'agent.token_env', true, outcome.env_var);
    res.json({ data: outcome });
  }));

  api.get('/agent-clients/:key', requireScope('result:read'), wrap((req, res) => {
    const record = getConnectionRecord(req.person.id, req.params.key);
    res.json({ data: { preview: previewClient(req.params.key, mcpUrl), connection: record, authorization: getAuthorization(req.person.id, req.params.key) } });
  }));

  api.get('/agent-authorizations', requireScope('result:read'), wrap((req, res) => {
    res.json({ data: { items: listAuthorizations(req.person.id) } });
  }));

  api.put('/agent-clients/:key/authorization', requireScope('result:sync'), csrf, wrap((req, res) => {
    const beforeAuth = getAuthorization(req.person.id, req.params.key);
    const before = beforeAuth?.row
      ? {
          scopes: beforeAuth.scopes,
          data_scopes: beforeAuth.data_scopes,
          capabilities: beforeAuth.capabilities,
          state: beforeAuth.state,
        }
      : null;
    const db = getDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const outcome = upsertAuthorization(req.person.id, req.params.key, req.body ?? {});
      emitEvent({
        eventType: 'agent_client.authorized',
        workspaceId: '',
        recipient: { type: 'agent_client', id: req.params.key },
        sender: { type: 'user', id: req.person.id, name: req.person.name ?? req.person.id },
        correlationId: req.params.key,
        payload: {
          client_key: req.params.key,
          actor: req.person.id,
          actor_name: req.person.name ?? req.person.id,
          before,
          after: {
            scopes: outcome.scopes,
            data_scopes: outcome.data_scopes,
            capabilities: outcome.capabilities,
            state: outcome.state,
          },
        },
      });
      db.exec('COMMIT');
      recordAudit(req.person.id, req.session.tokenId, 'agent.authorize', true, `${req.params.key} ${outcome.scopes.join(',')}`);
      res.json({ data: outcome });
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }));

  api.post('/agent-clients/:key/authorization/revoke', requireScope('result:sync'), csrf, wrap((req, res) => {
    const outcome = revokeAuthorization(req.person.id, req.params.key);
    recordAudit(req.person.id, req.session.tokenId, 'agent.authorization.revoke', true, req.params.key);
    res.json({ data: outcome });
  }));

  api.post('/agent-clients/:key/connect', requireScope('result:sync'), csrf, wrap((req, res) => {
    if (req.body?.confirm !== true) throw fail(400, 'CONFIRM_REQUIRED', '写入客户端配置需要显式确认');
    const outcome = connectClient(req.params.key, mcpUrl);
    const record = recordConnection(req.person.id, req.params.key, {
      status: 'configured',
      config_path: outcome.file,
      backup_path: outcome.backup_path,
      config_sha256: outcome.config_sha256,
      verify_ok: false,
      last_verified_at: null,
      verify_detail: null,
      last_error: null,
    });
    recordAudit(req.person.id, req.session.tokenId, 'agent.connect', true, `${req.params.key} ${outcome.file}`);
    res.status(201).json({ data: { ...outcome, connection: record } });
  }));

  api.post('/agent-clients/:key/disconnect', requireScope('result:sync'), csrf, wrap((req, res) => {
    const outcome = disconnectClient(req.params.key);
    const record = recordConnection(req.person.id, req.params.key, {
      status: 'disconnected',
      config_path: outcome.file,
      config_sha256: outcome.config_sha256,
      verify_ok: false,
      last_error: null,
    });
    recordAudit(req.person.id, req.session.tokenId, 'agent.disconnect', true, req.params.key);
    res.json({ data: { ...outcome, connection: record } });
  }));

  api.post('/agent-clients/:key/rollback', requireScope('result:sync'), csrf, wrap((req, res) => {
    const outcome = rollbackClient(req.params.key, req.body?.backup_path);
    const record = recordConnection(req.person.id, req.params.key, {
      status: 'rolled_back',
      config_path: outcome.file,
      config_sha256: outcome.config_sha256,
      verify_ok: false,
      last_error: null,
    });
    recordAudit(req.person.id, req.session.tokenId, 'agent.rollback', true, `${req.params.key} ${outcome.restored_from}`);
    res.json({ data: { ...outcome, connection: record } });
  }));

  // 真实 MCP 调用：token 只在本次请求内存中使用，不回写、不落日志。
  api.post('/agent-clients/:key/verify', requireScope('result:read'), csrf, wrap(async (req, res) => {
    const token = String(req.body?.token ?? '').trim();
    if (!token) throw fail(400, 'TOKEN_REQUIRED', '验证需要一枚可用的 Agent Token');
    requireClientAuthorization(req.person.id, req.params.key, 'agent:verify');
    const outcome = await verifyWithToken(mcpUrl, token);
    if (outcome.ok && outcome.identity?.id !== req.person.id) {
      throw fail(409, 'IDENTITY_MISMATCH', `这枚 Token 属于 ${outcome.identity?.id ?? '未知身份'}，与当前登录人 ${req.person.id} 不一致`);
    }
    const record = recordConnection(req.person.id, req.params.key, {
      status: outcome.ok ? 'verified' : 'error',
      last_verified_at: new Date().toISOString(),
      verify_ok: outcome.ok,
      verify_detail: outcome.ok
        ? `whoami=${outcome.identity.id} tools=${outcome.tool_count}`
        : String(outcome.error ?? '').slice(0, 800),
      last_error: outcome.ok ? null : String(outcome.error ?? '').slice(0, 300),
    });
    recordAudit(req.person.id, req.session.tokenId, 'agent.verify', outcome.ok, req.params.key);
    res.json({ data: { ...outcome, connection: record } });
  }));

  api.post('/agent-clients/:key/capabilities/probe', requireScope('result:read'), csrf, wrap(async (req, res) => {
    const token = String(req.body?.token ?? '').trim();
    if (!token) throw fail(400, 'TOKEN_REQUIRED', '获取能力包需要一枚可用的 Agent Token');
    requireClientAuthorization(req.person.id, req.params.key, 'agent:verify');
    const outcome = await probeCapabilitiesWithToken(mcpUrl, token);
    recordAudit(req.person.id, req.session.tokenId, 'agent.capabilities.probe', outcome.ok, req.params.key);
    res.json({ data: outcome });
  }));

  api.post('/agent-clients/:key/readback', requireScope('result:read'), csrf, wrap(async (req, res) => {
    const token = String(req.body?.token ?? '').trim();
    requireClientAuthorization(req.person.id, req.params.key, 'agent:readback');
    const outcome = await clientReadback(req.params.key, token, mcpUrl);
    res.json({ data: outcome });
  }));
}
