import {
  addProviderAccount,
  addProviderKey,
  connectGatewayAgent,
  createGroup,
  createProvider,
  deleteGroup,
  deleteProvider,
  disconnectGatewayAgent,
  discoverProviderModels,
  gatewayTokenHint,
  getGatewayOverview,
  listGatewayRequests,
  listGroups,
  listProviders,
  previewGatewayAgent,
  previewGatewayDisconnect,
  removeProviderAccount,
  removeProviderKey,
  rotateGatewayToken,
  setProviderEnabled,
  testProvider,
  updateGatewaySettings,
  updateGroup,
  updateProvider,
  updateProviderAccount,
} from './gateway.mjs';
import {
  createAsset,
  deleteAsset,
  listAssets,
  syncAsset,
  unsyncAsset,
  updateAsset,
} from './gateway-assets.mjs';
import {
  createBackup,
  deleteBackup,
  listBackups,
  restoreBackup,
} from './gateway-backup.mjs';
import { recordAudit } from './tokens.mjs';

export function mountGatewayRoutes(api, { requireScope, csrf, wrap, gatewayUrl }) {
  api.get('/gateway/overview', requireScope('result:read'), wrap(async (req, res) => {
    res.json({ data: await getGatewayOverview(req.person.id, gatewayUrl) });
  }));

  api.get('/gateway/requests', requireScope('result:read'), wrap((req, res) => {
    const limit = Number(req.query?.limit ?? 30);
    res.json({ data: { items: listGatewayRequests({ limit, personId: req.person.id }) } });
  }));

  api.get('/gateway/providers', requireScope('result:read'), wrap((_req, res) => {
    res.json({ data: { items: listProviders() } });
  }));

  api.post('/gateway/providers', requireScope('result:sync'), csrf, wrap((req, res) => {
    const provider = createProvider(req.person.id, req.body ?? {});
    recordAudit(req.person.id, req.session.tokenId, 'gateway.provider.create', true, `${provider.id} ${provider.name}`);
    res.status(201).json({ data: provider });
  }));

  api.put('/gateway/providers/:id', requireScope('result:sync'), csrf, wrap((req, res) => {
    const provider = updateProvider(req.params.id, req.body ?? {});
    recordAudit(req.person.id, req.session.tokenId, 'gateway.provider.update', true, `${provider.id} ${provider.name}`);
    res.json({ data: provider });
  }));

  api.delete('/gateway/providers/:id', requireScope('result:sync'), csrf, wrap((req, res) => {
    const outcome = deleteProvider(req.params.id);
    recordAudit(req.person.id, req.session.tokenId, 'gateway.provider.delete', true, req.params.id);
    res.json({ data: outcome });
  }));

  api.post('/gateway/providers/:id/enabled', requireScope('result:sync'), csrf, wrap((req, res) => {
    const provider = setProviderEnabled(req.params.id, req.body?.enabled === true);
    recordAudit(req.person.id, req.session.tokenId, 'gateway.provider.enabled', true, `${provider.id} ${provider.enabled}`);
    res.json({ data: provider });
  }));

  api.post('/gateway/providers/:id/keys', requireScope('result:sync'), csrf, wrap((req, res) => {
    const provider = addProviderKey(req.params.id, req.body?.api_key);
    recordAudit(req.person.id, req.session.tokenId, 'gateway.provider.key.add', true, provider.id);
    res.status(201).json({ data: provider });
  }));

  api.delete('/gateway/providers/:id/keys/:keyId', requireScope('result:sync'), csrf, wrap((req, res) => {
    const provider = removeProviderKey(req.params.id, req.params.keyId);
    recordAudit(req.person.id, req.session.tokenId, 'gateway.provider.key.remove', true, `${provider.id} ${req.params.keyId}`);
    res.json({ data: provider });
  }));

  api.post('/gateway/providers/:id/models/discover', requireScope('result:sync'), csrf, wrap(async (req, res) => {
    const outcome = await discoverProviderModels(req.params.id);
    recordAudit(req.person.id, req.session.tokenId, 'gateway.provider.models', true, `${req.params.id} count=${outcome.count}`);
    res.json({ data: outcome });
  }));

  api.post('/gateway/providers/:id/test', requireScope('result:sync'), csrf, wrap(async (req, res) => {
    const outcome = await testProvider(req.params.id, req.body ?? {});
    recordAudit(req.person.id, req.session.tokenId, 'gateway.provider.test', true, `${req.params.id} status=${outcome.http_status} ok=${outcome.ok}`);
    res.json({ data: outcome });
  }));

  api.post('/gateway/providers/:id/accounts', requireScope('result:sync'), csrf, wrap((req, res) => {
    const provider = addProviderAccount(req.params.id, req.body ?? {});
    recordAudit(req.person.id, req.session.tokenId, 'gateway.provider.account.add', true, `${provider.id} accounts=${provider.account_count}`);
    res.status(201).json({ data: provider });
  }));

  api.patch('/gateway/providers/:id/accounts/:accountId', requireScope('result:sync'), csrf, wrap((req, res) => {
    const provider = updateProviderAccount(req.params.id, req.params.accountId, req.body ?? {});
    recordAudit(req.person.id, req.session.tokenId, 'gateway.provider.account.update', true, `${provider.id} ${req.params.accountId}`);
    res.json({ data: provider });
  }));

  api.delete('/gateway/providers/:id/accounts/:accountId', requireScope('result:sync'), csrf, wrap((req, res) => {
    const provider = removeProviderAccount(req.params.id, req.params.accountId);
    recordAudit(req.person.id, req.session.tokenId, 'gateway.provider.account.remove', true, `${provider.id} ${req.params.accountId}`);
    res.json({ data: provider });
  }));

  /* ---------- 模型组 ---------- */
  api.get('/gateway/groups', requireScope('result:read'), wrap((_req, res) => {
    res.json({ data: { items: listGroups() } });
  }));

  api.post('/gateway/groups', requireScope('result:sync'), csrf, wrap((req, res) => {
    const group = createGroup(req.person.id, req.body ?? {});
    recordAudit(req.person.id, req.session.tokenId, 'gateway.group.create', true, `${group.id} ${group.name}`);
    res.status(201).json({ data: group });
  }));

  api.put('/gateway/groups/:id', requireScope('result:sync'), csrf, wrap((req, res) => {
    const group = updateGroup(req.params.id, req.body ?? {});
    recordAudit(req.person.id, req.session.tokenId, 'gateway.group.update', true, `${group.id} ${group.name}`);
    res.json({ data: group });
  }));

  api.delete('/gateway/groups/:id', requireScope('result:sync'), csrf, wrap((req, res) => {
    const outcome = deleteGroup(req.params.id);
    recordAudit(req.person.id, req.session.tokenId, 'gateway.group.delete', true, req.params.id);
    res.json({ data: outcome });
  }));

  /* ---------- 共享资产：MCP / Prompt / Skill ---------- */
  api.get('/gateway/assets', requireScope('result:read'), wrap((_req, res) => {
    res.json({ data: listAssets() });
  }));

  api.post('/gateway/assets', requireScope('result:sync'), csrf, wrap((req, res) => {
    const asset = createAsset(req.person.id, req.body ?? {});
    recordAudit(req.person.id, req.session.tokenId, 'gateway.asset.create', true, `${asset.id} ${asset.kind} ${asset.name}`);
    res.status(201).json({ data: asset });
  }));

  api.put('/gateway/assets/:id', requireScope('result:sync'), csrf, wrap((req, res) => {
    const asset = updateAsset(req.params.id, req.body ?? {});
    recordAudit(req.person.id, req.session.tokenId, 'gateway.asset.update', true, `${asset.id} ${asset.name}`);
    res.json({ data: asset });
  }));

  api.delete('/gateway/assets/:id', requireScope('result:sync'), csrf, wrap((req, res) => {
    const outcome = deleteAsset(req.params.id);
    recordAudit(req.person.id, req.session.tokenId, 'gateway.asset.delete', true, req.params.id);
    res.json({ data: outcome });
  }));

  api.post('/gateway/assets/:id/sync', requireScope('result:sync'), csrf, wrap((req, res) => {
    const outcome = syncAsset(req.params.id, req.body ?? {});
    recordAudit(req.person.id, req.session.tokenId, 'gateway.asset.sync', true, `${req.params.id} ${req.body?.clients?.join(',') ?? 'all'}`);
    res.json({ data: outcome });
  }));

  api.post('/gateway/assets/:id/unsync', requireScope('result:sync'), csrf, wrap((req, res) => {
    const outcome = unsyncAsset(req.params.id, req.body ?? {});
    recordAudit(req.person.id, req.session.tokenId, 'gateway.asset.unsync', true, `${req.params.id} ${req.body?.client ?? 'all'}`);
    res.json({ data: outcome });
  }));

  /* ---------- 加密备份 ---------- */
  api.get('/gateway/backups', requireScope('result:read'), wrap((_req, res) => {
    res.json({ data: { items: listBackups() } });
  }));

  api.post('/gateway/backups', requireScope('result:sync'), csrf, wrap((req, res) => {
    const snapshot = createBackup(req.person.id, req.body ?? {});
    recordAudit(req.person.id, req.session.tokenId, 'gateway.backup.create', true, `${snapshot.id} size=${snapshot.size}`);
    res.status(201).json({ data: snapshot });
  }));

  api.delete('/gateway/backups/:id', requireScope('result:sync'), csrf, wrap((req, res) => {
    const outcome = deleteBackup(req.params.id);
    recordAudit(req.person.id, req.session.tokenId, 'gateway.backup.delete', true, req.params.id);
    res.json({ data: outcome });
  }));

  api.post('/gateway/backups/restore', requireScope('result:sync'), csrf, wrap((req, res) => {
    const outcome = restoreBackup(req.body ?? {}, req.person.id);
    recordAudit(req.person.id, req.session.tokenId, 'gateway.backup.restore', true, `${outcome.mode} ${JSON.stringify(outcome.restored)}`);
    res.json({ data: outcome });
  }));

  api.post('/gateway/settings', requireScope('result:sync'), csrf, wrap((req, res) => {
    const settings = updateGatewaySettings(req.body ?? {});
    const { gateway_token: _token, ...safe } = settings;
    recordAudit(req.person.id, req.session.tokenId, 'gateway.settings.update', true, `key_policy=${safe.key_policy}`);
    res.json({ data: { ...safe, token_hint: gatewayTokenHint() } });
  }));

  api.post('/gateway/token/rotate', requireScope('result:sync'), csrf, wrap((req, res) => {
    const hint = rotateGatewayToken();
    recordAudit(req.person.id, req.session.tokenId, 'gateway.token.rotate', true, hint);
    res.json({ data: { token_hint: hint } });
  }));

  api.get('/gateway/agents/:key/preview', requireScope('result:read'), wrap((req, res) => {
    res.json({ data: previewGatewayAgent(req.person.id, req.params.key, gatewayUrl, { model: req.query?.model ?? '' }) });
  }));

  api.post('/gateway/agents/:key/connect', requireScope('result:sync'), csrf, wrap((req, res) => {
    const outcome = connectGatewayAgent(req.person.id, req.params.key, gatewayUrl, req.body ?? {});
    recordAudit(req.person.id, req.session.tokenId, 'gateway.agent.connect', true, `${outcome.key} ${outcome.model}`);
    res.status(201).json({ data: outcome });
  }));

  api.get('/gateway/agents/:key/disconnect-preview', requireScope('result:read'), wrap((req, res) => {
    res.json({ data: previewGatewayDisconnect(req.person.id, req.params.key) });
  }));

  api.post('/gateway/agents/:key/disconnect', requireScope('result:sync'), csrf, wrap((req, res) => {
    const outcome = disconnectGatewayAgent(req.person.id, req.params.key, req.body ?? {});
    recordAudit(req.person.id, req.session.tokenId, 'gateway.agent.disconnect', true, outcome.key);
    res.json({ data: outcome });
  }));
}