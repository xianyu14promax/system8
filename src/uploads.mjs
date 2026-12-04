import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sha256 } from './auth.mjs';
import { recordResult } from './store.mjs';
import { recordAudit } from './tokens.mjs';
import { DATA_DIR, RESULTS_DIR } from './paths.mjs';
import { normalizeFileName, normalizeRunId, resolveRunDir, resolveWithin } from './safe-paths.mjs';

const UPLOAD_ROOT = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_ROOT, { recursive: true });

const uploads = new Map();

function safeRel(value) {
  const raw = String(value ?? '');
  if (!raw || raw.includes('\0') || raw !== raw.trim()) throw new Error(`invalid file path: ${value}`);
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new Error(`control character in file path rejected: ${value}`);
  if (path.posix.isAbsolute(raw) || path.win32.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || raw.includes(':')) {
    throw new Error(`absolute file path rejected: ${value}`);
  }
  // 拒绝编码后的路径分隔符/点号路径，避免调用方用 %2e%2e 重新定义根目录。
  if (/%(?:2e|2f|5c)/i.test(raw)) throw new Error(`encoded path rejected: ${value}`);
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new Error(`invalid file path encoding: ${value}`);
  }
  if (decoded.includes('\0') || decoded.includes('..') || /%(?:2e|2f|5c)/i.test(decoded)) {
    throw new Error(`encoded path rejected: ${value}`);
  }
  const rel = path.posix.normalize(raw.replaceAll('\\', '/'));
  const segments = rel.split('/');
  if (!rel || segments.some((part) => !part || part === '.' || part === '..' || part.endsWith('.'))) {
    throw new Error(`invalid file path: ${value}`);
  }
  for (const part of segments) normalizeFileName(part, '文件路径段');
  return rel;
}

function fail(status, message, extra = {}) {
  return { status, json: { error: message, ...extra } };
}

/**
 * 两段式上传（init → chunk → complete）。MCP Bearer 和浏览器会话共用同一份逻辑，
 * 权限检查在调用方完成，这里只认 person 与上传会话归属。
 */
export function initUpload(person, body = {}) {
  let runId;
  try {
    runId = normalizeRunId(body.run_id);
  } catch (error) {
    return fail(400, error instanceof Error ? error.message : String(error));
  }
  if (!['private', 'team', 'company'].includes(body.visibility ?? 'private')) {
    return fail(400, 'visibility must be private, team, or company');
  }
  if (!Array.isArray(body.files) || body.files.length === 0 || body.files.length > 200) {
    return fail(400, 'files must be an array of 1..200');
  }

  const uploadId = `up_${crypto.randomBytes(12).toString('hex')}`;
  const dir = path.join(UPLOAD_ROOT, uploadId);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const seenPaths = new Set();
    const files = body.files.map((file, index) => {
      const rel = safeRel(file.path);
      if (seenPaths.has(rel.toLowerCase())) throw new Error(`duplicate file path: ${rel}`);
      seenPaths.add(rel.toLowerCase());
      const size = Number(file.size);
      if (!Number.isInteger(size) || size < 0) throw new Error(`invalid size for ${rel}`);
      const fileId = `f${index}`;
      const tempPath = path.join(dir, `${fileId}.part`);
      if (size === 0) fs.writeFileSync(tempPath, '');
      return {
        fileId,
        path: rel,
        size,
        sha256: String(file.sha256 ?? ''),
        mime: String(file.mime ?? 'application/octet-stream'),
        received: 0,
        tempPath,
      };
    });
    uploads.set(uploadId, {
      id: uploadId,
      personId: person.id,
      runId,
      task: String(body.task ?? ''),
      agent: String(body.agent ?? ''),
      summary: String(body.summary ?? ''),
      capabilityPack: String(body.capability_pack ?? 'solo-to-team@0.2.0'),
      acceptance: body.acceptance ?? { status: 'not_run', checklist: [] },
      visibility: body.visibility ?? 'private',
      notes: String(body.notes ?? ''),
      files,
      createdAt: new Date().toISOString(),
    });
    return {
      status: 201,
      json: {
        upload_id: uploadId,
        run_id: runId,
        files: files.map((file) => ({
          file_id: file.fileId,
          path: file.path,
          size: file.size,
          sha256: file.sha256,
          received: 0,
        })),
      },
    };
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    return fail(400, error instanceof Error ? error.message : String(error));
  }
}

function ownedSession(person, uploadId) {
  const session = uploads.get(uploadId);
  if (!session) return { error: fail(404, 'upload session not found') };
  if (session.personId !== person.id) return { error: fail(403, 'upload belongs to another person') };
  return { session };
}

export function writeUploadChunk(person, uploadId, fileId, chunk, offsetRaw) {
  const { session, error } = ownedSession(person, uploadId);
  if (error) return error;
  const file = session.files.find((item) => item.fileId === fileId);
  if (!file) return fail(404, 'file not found in upload session');
  if (!Buffer.isBuffer(chunk)) return fail(400, 'raw application/octet-stream body required');
  const offset = Number(offsetRaw ?? 0);
  if (!Number.isInteger(offset) || offset !== file.received) {
    return fail(409, 'offset mismatch', { expected_offset: file.received });
  }
  if (file.received + chunk.length > file.size) {
    return fail(400, 'chunk exceeds declared file size');
  }
  fs.appendFileSync(file.tempPath, chunk);
  file.received += chunk.length;
  return {
    status: 200,
    json: { file_id: file.fileId, received: file.received, size: file.size, done: file.received === file.size },
  };
}

export function getUpload(person, uploadId) {
  const { session, error } = ownedSession(person, uploadId);
  if (error) return error;
  return {
    status: 200,
    json: {
      upload_id: session.id,
      run_id: session.runId,
      files: session.files.map((file) => ({
        file_id: file.fileId,
        path: file.path,
        size: file.size,
        received: file.received,
        done: file.received === file.size,
      })),
    },
  };
}

export function completeUpload(person, uploadId, tokenId = null) {
  const { session, error } = ownedSession(person, uploadId);
  if (error) return error;

  for (const file of session.files) {
    if (file.received !== file.size) {
      return fail(409, 'upload incomplete', { file_id: file.fileId, received: file.received, size: file.size });
    }
    const actual = fs.existsSync(file.tempPath) ? sha256(fs.readFileSync(file.tempPath)) : '';
    if (!actual || (file.sha256 && actual !== file.sha256)) {
      return fail(422, 'file hash mismatch', { file_id: file.fileId, expected: file.sha256, actual });
    }
    file.actualSha256 = actual;
  }

  const base = resolveRunDir(person.id, session.runId);
  fs.mkdirSync(base, { recursive: true });
  const artifacts = [];
  const moves = [];
  let committed = false;
  try {
    for (const file of session.files) {
      const target = resolveWithin(base, file.path, '文件路径');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const backup = `${target}.pre-${session.id}`;
      const hadPrevious = fs.existsSync(target);
      if (hadPrevious) {
        fs.rmSync(backup, { force: true });
        fs.renameSync(target, backup);
      }
      try {
        fs.renameSync(file.tempPath, target);
      } catch (moveError) {
        if (hadPrevious && fs.existsSync(backup)) fs.renameSync(backup, target);
        throw moveError;
      }
      moves.push({ target, backup: hadPrevious ? backup : null, tempPath: file.tempPath });
      artifacts.push({
        name: file.path,
        sha256: file.actualSha256,
        size: file.size,
        mime: file.mime,
        kind: 'file',
        path: path.relative(RESULTS_DIR, target).replaceAll('\\', '/'),
        source_path: file.path,
        upload_status: 'complete',
      });
    }

    const manifestSha256 = sha256(JSON.stringify(artifacts));

    const payload = {
      run_id: session.runId,
      person_id: person.id,
      person_name: person.name,
      team: person.team,
      task: session.task,
      agent: session.agent,
      summary: session.summary,
      capability_pack: session.capabilityPack,
      artifacts,
      manifest_sha256: manifestSha256,
      acceptance: session.acceptance,
      visibility: session.visibility,
      notes: session.notes,
      finished_at: new Date().toISOString(),
      uploaded_via: 'http-upload',
    };
    const id = recordResult(person, payload);
    committed = true;
    recordAudit(person.id, tokenId, 'uploads.complete', true, `${session.runId} ${artifacts.length} files`);
    fs.rmSync(path.join(UPLOAD_ROOT, session.id), { recursive: true, force: true });
    uploads.delete(session.id);
    return {
      status: 200,
      json: {
        id,
        run_id: session.runId,
        visibility: session.visibility,
        artifacts,
        path: `data/results/${person.id}/${session.runId}`,
      },
    };
  } catch (err) {
    if (err?.code === 'PATH_REJECTED') return fail(400, err.message);
    return fail(500, err instanceof Error ? err.message : String(err));
  } finally {
    if (committed) {
      for (const move of moves) {
        if (move.backup) fs.rmSync(move.backup, { force: true });
      }
    } else {
      for (const move of [...moves].reverse()) {
        try {
          if (fs.existsSync(move.target)) {
            fs.mkdirSync(path.dirname(move.tempPath), { recursive: true });
            fs.renameSync(move.target, move.tempPath);
          }
        } catch {
          fs.rmSync(move.target, { force: true });
        }
        try {
          if (move.backup && fs.existsSync(move.backup)) fs.renameSync(move.backup, move.target);
        } catch {
          // 旧文件恢复失败时保留 .pre 备份，供人工处理。
        }
      }
    }
  }
}

export function activeUploadCount() {
  return uploads.size;
}
