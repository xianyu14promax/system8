import crypto from 'node:crypto';
import { getDb } from './store.mjs';
import { gatewayError } from './gateway.mjs';
import './gateway-assets.mjs';

/**
 * 本地加密备份：快照只存本机受控目录的数据库里，下载得到的是加密信封。
 * - 使用 scrypt 派生密钥 + AES-256-GCM；接口不回传明文 Key。
 * - 恢复只恢复本地服务的供应商 / 模型组 / 资产 / 设置，不改任何客户端配置文件。
 */

const BACKUP_FORMAT = 'system8-gateway-backup-v1';

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

getDb().exec(`
  CREATE TABLE IF NOT EXISTS gateway_backups (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL DEFAULT '',
    filename TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT NOT NULL,
    summary_json TEXT NOT NULL DEFAULT '{}',
    blob TEXT NOT NULL,
    created_by TEXT,
    created_at TEXT NOT NULL
  );
`);

function parseJson(text, fallback) {
  if (!text) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function requirePassphrase(value) {
  const passphrase = String(value ?? '');
  if (passphrase.length < 4) throw gatewayError(400, 'BACKUP_PASSPHRASE_REQUIRED', '备份口令至少 4 个字符');
  if (passphrase.length > 200) throw gatewayError(400, 'BACKUP_PASSPHRASE_INVALID', '备份口令过长');
  return passphrase;
}

function encryptPayload(payload, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: BACKUP_FORMAT,
    kdf: 'scrypt',
    cipher: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    created_at: nowIso(),
  };
}

function decryptEnvelope(blobText, passphrase) {
  let envelope;
  try { envelope = JSON.parse(String(blobText ?? '')); } catch {
    throw gatewayError(400, 'BACKUP_INVALID', '备份文件不是合法 JSON');
  }
  if (!envelope || envelope.format !== BACKUP_FORMAT) throw gatewayError(400, 'BACKUP_INVALID', '不是 System8 网关备份文件');
  if (envelope.kdf !== 'scrypt' || envelope.cipher !== 'aes-256-gcm') throw gatewayError(400, 'BACKUP_INVALID', '不支持的备份加密格式');
  try {
    const key = crypto.scryptSync(passphrase, Buffer.from(envelope.salt, 'base64'), 32);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw gatewayError(400, 'BACKUP_DECRYPT_FAILED', '备份口令不对，或文件被改动过，无法解密');
  }
}

function collectPayload() {
  const db = getDb();
  return {
    format: BACKUP_FORMAT,
    exported_at: nowIso(),
    providers: db.prepare('SELECT * FROM gateway_providers ORDER BY created_at ASC').all(),
    groups: db.prepare('SELECT * FROM gateway_groups ORDER BY created_at ASC').all(),
    assets: db.prepare('SELECT * FROM gateway_assets ORDER BY created_at ASC').all(),
    asset_syncs: db.prepare('SELECT * FROM gateway_asset_syncs').all(),
    settings: db.prepare('SELECT key_policy, disable_on_auth_error FROM gateway_settings WHERE id = 1').all(),
  };
}

function summarizePayload(payload) {
  return {
    providers: payload.providers?.length ?? 0,
    groups: payload.groups?.length ?? 0,
    assets: payload.assets?.length ?? 0,
    synced_outputs: payload.asset_syncs?.length ?? 0,
  };
}

function publicSnapshot(row, includeBlob = false) {
  const base = {
    id: row.id,
    label: row.label,
    filename: row.filename,
    size: row.size,
    sha256: row.sha256,
    summary: parseJson(row.summary_json, { providers: 0, groups: 0, assets: 0, synced_outputs: 0 }),
    created_by: row.created_by ?? null,
    created_at: row.created_at,
  };
  if (includeBlob) base.blob = row.blob;
  return base;
}

export function listBackups() {
  return getDb().prepare('SELECT * FROM gateway_backups ORDER BY created_at DESC LIMIT 40').all().map((row) => publicSnapshot(row, true));
}

export function createBackup(personId, input = {}) {
  const passphrase = requirePassphrase(input.passphrase);
  const label = String(input.label ?? '').trim().slice(0, 80) || '网关加密备份';
  const payload = collectPayload();
  const summary = summarizePayload(payload);
  const envelope = encryptPayload(payload, passphrase);
  const blob = JSON.stringify(envelope);
  const digest = crypto.createHash('sha256').update(blob).digest('hex');
  const id = makeId('bak');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const filename = `system8-gateway-backup-${stamp}.s8backup.json`;
  getDb().prepare(`INSERT INTO gateway_backups (id, label, filename, size, sha256, summary_json, blob, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, label, filename, Buffer.byteLength(blob, 'utf8'), digest, JSON.stringify(summary), blob, personId, nowIso(),
  );
  const row = getDb().prepare('SELECT * FROM gateway_backups WHERE id = ?').get(id);
  return publicSnapshot(row, true);
}

export function getBackup(id) {
  const row = getDb().prepare('SELECT * FROM gateway_backups WHERE id = ?').get(String(id ?? ''));
  if (!row) throw gatewayError(404, 'BACKUP_NOT_FOUND', '备份快照不存在');
  return publicSnapshot(row, true);
}

export function deleteBackup(id) {
  const row = getDb().prepare('SELECT id FROM gateway_backups WHERE id = ?').get(String(id ?? ''));
  if (!row) throw gatewayError(404, 'BACKUP_NOT_FOUND', '备份快照不存在');
  getDb().prepare('DELETE FROM gateway_backups WHERE id = ?').run(id);
  return { ok: true, id };
}

function restorePayload(payload, mode) {
  if (!payload || typeof payload !== 'object' || payload.format !== BACKUP_FORMAT) throw gatewayError(400, 'BACKUP_INVALID', '备份内容格式不对');
  const providers = Array.isArray(payload.providers) ? payload.providers : [];
  const groups = Array.isArray(payload.groups) ? payload.groups : [];
  const assets = Array.isArray(payload.assets) ? payload.assets : [];
  const assetSyncs = Array.isArray(payload.asset_syncs) ? payload.asset_syncs : [];
  const settings = Array.isArray(payload.settings) ? payload.settings : [];
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    if (mode === 'replace') {
      db.prepare('DELETE FROM gateway_asset_syncs').run();
      db.prepare('DELETE FROM gateway_assets').run();
      db.prepare('DELETE FROM gateway_groups').run();
      db.prepare('DELETE FROM gateway_providers').run();
    }
    const upsertProvider = db.prepare(`INSERT INTO gateway_providers
      (id, name, protocol, base_url, keys_json, models_json, enabled, key_policy, rpm_limit, input_price, output_price, models_checked_at, created_by, created_at, updated_at, accounts_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, protocol=excluded.protocol, base_url=excluded.base_url,
        keys_json=excluded.keys_json, models_json=excluded.models_json, enabled=excluded.enabled, key_policy=excluded.key_policy,
        rpm_limit=excluded.rpm_limit, input_price=excluded.input_price, output_price=excluded.output_price,
        models_checked_at=excluded.models_checked_at, created_by=excluded.created_by, created_at=excluded.created_at,
        updated_at=excluded.updated_at, accounts_json=excluded.accounts_json`);
    for (const row of providers) {
      if (!row?.id || !row?.name || !row?.base_url) continue;
      upsertProvider.run(
        String(row.id), String(row.name), String(row.protocol || 'chat'), String(row.base_url),
        typeof row.keys_json === 'string' ? row.keys_json : JSON.stringify(row.keys_json ?? []),
        typeof row.models_json === 'string' ? row.models_json : JSON.stringify(row.models_json ?? []),
        row.enabled ? 1 : 0, String(row.key_policy || 'sticky'), Number(row.rpm_limit ?? 0), Number(row.input_price ?? 0),
        Number(row.output_price ?? 0), row.models_checked_at ?? null, row.created_by ?? null, String(row.created_at || nowIso()),
        String(row.updated_at || nowIso()),
        typeof row.accounts_json === 'string' ? row.accounts_json : JSON.stringify(row.accounts_json ?? []),
      );
    }
    const upsertGroup = db.prepare(`INSERT INTO gateway_groups (id, name, strategy, sticky, hidden, members_json, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, strategy=excluded.strategy, sticky=excluded.sticky, hidden=excluded.hidden,
        members_json=excluded.members_json, created_by=excluded.created_by, created_at=excluded.created_at, updated_at=excluded.updated_at`);
    for (const row of groups) {
      if (!row?.id || !row?.name) continue;
      upsertGroup.run(
        String(row.id), String(row.name), String(row.strategy || 'sequential'), String(row.sticky || 'session'), row.hidden ? 1 : 0,
        typeof row.members_json === 'string' ? row.members_json : JSON.stringify(row.members_json ?? []),
        row.created_by ?? null, String(row.created_at || nowIso()), String(row.updated_at || nowIso()),
      );
    }
    const upsertAsset = db.prepare(`INSERT INTO gateway_assets (id, kind, name, slug, description, config_json, content, enabled, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, name=excluded.name, slug=excluded.slug, description=excluded.description,
        config_json=excluded.config_json, content=excluded.content, enabled=excluded.enabled, created_by=excluded.created_by,
        created_at=excluded.created_at, updated_at=excluded.updated_at`);
    for (const row of assets) {
      if (!row?.id || !row?.kind || !row?.name) continue;
      upsertAsset.run(
        String(row.id), String(row.kind), String(row.name), String(row.slug || 'item'), String(row.description ?? ''),
        typeof row.config_json === 'string' ? row.config_json : JSON.stringify(row.config_json ?? {}),
        String(row.content ?? ''), row.enabled ? 1 : 0, row.created_by ?? null,
        String(row.created_at || nowIso()), String(row.updated_at || nowIso()),
      );
    }
    const upsertSync = db.prepare(`INSERT INTO gateway_asset_syncs (asset_id, client_key, target_path, detail, written_json, written_sha256, synced_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(asset_id, client_key) DO UPDATE SET target_path=excluded.target_path, detail=excluded.detail,
        written_json=excluded.written_json, written_sha256=excluded.written_sha256, synced_at=excluded.synced_at`);
    for (const row of assetSyncs) {
      if (!row?.asset_id || !row?.client_key) continue;
      upsertSync.run(
        String(row.asset_id), String(row.client_key), row.target_path ?? null, String(row.detail ?? ''),
        String(row.written_json ?? '{}'), String(row.written_sha256 ?? ''), String(row.synced_at || nowIso()),
      );
    }
    for (const row of settings) {
      if (!row || typeof row !== 'object') continue;
      const policy = ['sticky', 'rotate'].includes(row.key_policy) ? row.key_policy : null;
      if (policy || row.disable_on_auth_error !== undefined) {
        const current = db.prepare('SELECT * FROM gateway_settings WHERE id = 1').get();
        if (current) {
          db.prepare('UPDATE gateway_settings SET key_policy = ?, disable_on_auth_error = ?, updated_at = ? WHERE id = 1')
            .run(policy ?? current.key_policy, row.disable_on_auth_error === undefined ? current.disable_on_auth_error : (row.disable_on_auth_error ? 1 : 0), nowIso());
        }
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { providers: providers.length, groups: groups.length, assets: assets.length, asset_syncs: assetSyncs.length };
}

export function restoreBackup(input = {}, personId = null) {
  const passphrase = requirePassphrase(input.passphrase);
  const mode = input.mode === 'replace' ? 'replace' : 'merge';
  let blob = input.blob;
  if (input.snapshot_id) {
    const row = getDb().prepare('SELECT * FROM gateway_backups WHERE id = ?').get(String(input.snapshot_id));
    if (!row) throw gatewayError(404, 'BACKUP_NOT_FOUND', '备份快照不存在');
    if (input.blob) blob = input.blob;
    else {
      const digest = crypto.createHash('sha256').update(row.blob).digest('hex');
      if (digest !== row.sha256) throw gatewayError(400, 'BACKUP_CORRUPTED', '本机快照校验不一致，拒绝恢复');
      blob = row.blob;
    }
  }
  if (!blob) throw gatewayError(400, 'BACKUP_REQUIRED', '选择本机快照或导入备份文件');
  const payload = decryptEnvelope(typeof blob === 'string' ? blob : JSON.stringify(blob), passphrase);
  const restored = restorePayload(payload, mode);
  return { ok: true, mode, restored, restored_by: personId ?? null, restored_at: nowIso() };
}