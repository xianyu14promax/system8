import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createMcpExpressApp, requireBearerAuth } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import {
  createMcpHandler,
  McpServer,
  OAuthError,
  OAuthErrorCode,
} from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { loadPeople, sha256 } from './auth.mjs';
import { getCapability, listCapabilities } from './capabilities.mjs';
import { searchKnowledge, syncKnowledgeIndex } from './knowledge.mjs';
import { getDb, memoryRead, memoryWrite, searchResults, syncResult } from './store.mjs';
import { initTokens, recordAudit, recordTokenFailure, verifyToken } from './tokens.mjs';
import { gcSessions } from './sessions.mjs';
import { DATA_DIR, RESULTS_DIR, ROOT } from './paths.mjs';
import { mountApiV1 } from './api.mjs';
import { convergeWorkConversations } from './work-convergence.mjs';
import { registerSubscriber, watch as watchRelay } from './event-relay.mjs';
import { deliveryMatch } from './subscribers/delivery-match.mjs';
import { automationSubscriber } from './automation.mjs';
import { createGatewayRouter } from './gateway-proxy.mjs';
import { completeUpload, getUpload, initUpload, writeUploadChunk } from './uploads.mjs';
import { currentVersionOf, versionSummaries } from './capability-catalog.mjs';
import {
  grantedCapability,
  myCapabilities,
  updateCheckFor,
} from './capability-service.mjs';
import {
  activeAcquisition,
  listInstallations,
  reportInstallation,
  reportVerification,
  createFeedback,
} from './capability-records.mjs';
import { listWorkspaces } from './workspaces.mjs';
import { submitFilesAsDelivery } from './delivery-submit.mjs';
import { buildWorkContext, renderContextForPrompt, renderContextHandoffMarkdown } from './context-builder.mjs';
import { postWorkNoticeMessage } from './chat.mjs';
import { conversationBelongsToWorkspace, mainConversationForWorkspace, recentWorkFeedback } from './chat-bridge.mjs';

import {
  getAuthorization,
} from './agent-clients.mjs';

const PORT = Number(process.env.CAPCLOUD_PORT ?? 8787);
const HOST = process.env.CAPCLOUD_HOST ?? '127.0.0.1';
const MCP_URL = new URL(`http://${HOST}:${PORT}/mcp`);

if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) && process.env.CAPCLOUD_ALLOW_INSECURE !== '1') {
  console.error(`[capcloud] refusing non-loopback bind ${HOST}: run behind TLS or set CAPCLOUD_ALLOW_INSECURE=1`);
  process.exit(1);
}

const people = loadPeople();
const peopleById = new Map(people.map((person) => [person.id, person]));
initTokens(people);

function ok(text, structuredContent) {
  return {
    content: [{ type: 'text', text }],
    ...(structuredContent ? { structuredContent } : {}),
  };
}

function fail(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function requireScope(person, scope) {
  if (!person.scopes.includes(scope)) {
    throw new Error(`permission denied: ${scope}`);
  }
}

/**
 * Tool 注册表：既是 MCP 服务端的真实注册来源，也是前端"工具与 MCP"页的数据来源。
 * 改一个地方，两边不会不一致。
 */
const TOOL_DEFS = [
  {
    name: 'whoami',
    title: 'Who am I',
    description: 'Return the authenticated person, team, and scopes.',
    inputSchema: z.object({}),
    run: ({ person }) => ok(JSON.stringify({ id: person.id, name: person.name, team: person.team, scopes: person.scopes }, null, 2)),
  },
  {
    name: 'authorization_check',
    title: 'Check client authorization',
    description: 'Check whether a connected Agent client is authorized for a scope or capability. The client key is claimed by the caller; this is not a cryptographic client identity check.',
    scope: 'result:read',
    inputSchema: z.object({
      client_key: z.string().min(1).max(80).describe('Adapter key: claude-code, codex, hermes, opencode, gemini-cli'),
      scope: z.string().optional().describe('Required client scope, e.g. agent:verify'),
      capability: z.string().optional().describe('Optional capability pack name'),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'result:read');
      const authorization = getAuthorization(person.id, input.client_key);
      const scopeOk = !input.scope || authorization.scopes.includes(input.scope);
      const capabilityOk = !input.capability || authorization.capabilities.length === 0 || authorization.capabilities.includes(input.capability);
      const allowed = authorization.state === 'active' && scopeOk && capabilityOk;
      return ok(JSON.stringify({
        client_key: input.client_key,
        state: authorization.state,
        allowed,
        scope: input.scope ?? null,
        capability: input.capability ?? null,
        scopes: authorization.scopes,
        capabilities: authorization.capabilities,
        valid_until: authorization.valid_until ?? null,
        can_delegate: authorization.can_delegate,
        identity: 'person-token',
        client_identity_verified: false,
        reason: allowed ? 'authorization active and scope/capability allowed' : `authorization ${authorization.state}${scopeOk ? '' : ' / scope denied'}${capabilityOk ? '' : ' / capability denied'}`,
      }, null, 2));
    },
  },
  {
    name: 'memory_read',
    title: 'Read personal memory',
    description: 'Read the authenticated person’s memory. Omit key to read all keys.',
    scope: 'memory:read',
    inputSchema: z.object({ key: z.string().optional().describe('Optional memory key') }),
    run: ({ person, input }) => {
      requireScope(person, 'memory:read');
      return ok(JSON.stringify(memoryRead(person.id, input.key), null, 2));
    },
  },
  {
    name: 'memory_write',
    title: 'Write personal memory',
    description: 'Write a key/value into the authenticated person’s memory. Other people cannot read it.',
    scope: 'memory:write',
    inputSchema: z.object({
      key: z.string().min(1).max(120),
      value: z.string().min(1).max(20000),
      tags: z.array(z.string()).optional(),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'memory:write');
      const payload = input.tags?.length ? JSON.stringify({ value: input.value, tags: input.tags }) : input.value;
      return ok(JSON.stringify(memoryWrite(person.id, input.key, payload), null, 2));
    },
  },
  {
    name: 'knowledge_search',
    title: 'Search knowledge base',
    description: 'Search company/team/person knowledge. Results are filtered by the token’s ACL before returning.',
    scope: 'knowledge:read',
    inputSchema: z.object({
      query: z.string().min(1).max(500),
      collection: z.string().optional().describe('Optional collection: company, team-content, team-sales, person-alice...'),
      mode: z.enum(['keyword', 'vector', 'hybrid']).optional().describe('keyword = FTS5, vector = local lexical vector, hybrid = RRF'),
      page: z.number().int().min(1).optional(),
      page_size: z.number().int().min(1).max(20).optional(),
      limit: z.number().int().min(1).max(10).optional(),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'knowledge:read');
      const result = searchKnowledge(person, input.query, {
        collection: input.collection ?? '',
        mode: input.mode ?? 'hybrid',
        page: input.page ?? 1,
        page_size: input.page_size ?? input.limit ?? 6,
        limit: input.limit ?? 6,
      });
      return ok(JSON.stringify({ ...result, person: person.id, team: person.team }, null, 2));
    },
  },
  {
    name: 'skill_list',
    title: 'List capability packs',
    description: 'List capability packs the authenticated person can use.',
    scope: 'skill:read',
    inputSchema: z.object({}),
    run: ({ person }) => {
      requireScope(person, 'skill:read');
      return ok(JSON.stringify(listCapabilities(person), null, 2));
    },
  },
  {
    name: 'skill_get',
    title: 'Get capability pack or skill',
    description: 'Get a capability pack manifest, instructions, checklist, and optionally one SKILL.md.',
    scope: 'skill:read',
    inputSchema: z.object({
      name: z.string().min(1).max(120),
      skill: z.string().optional().describe('Optional skill name inside the pack'),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'skill:read');
      return ok(JSON.stringify(getCapability(person, input.name, input.skill ?? ''), null, 2));
    },
  },
  {
    name: 'standard_get',
    title: 'Get acceptance standard',
    description: 'Get the acceptance checklist for a capability pack.',
    scope: 'skill:read',
    inputSchema: z.object({ name: z.string().optional().describe('Capability pack name; defaults to solo-to-team') }),
    run: ({ person, input }) => {
      requireScope(person, 'skill:read');
      const pack = getCapability(person, input.name ?? 'solo-to-team', '');
      return ok(JSON.stringify({ name: pack.name, version: pack.version, checklist: pack.checklist }, null, 2));
    },
  },
  {
    name: 'capability_acquired_list',
    title: 'List acquired capabilities',
    description: 'List capabilities the authenticated user has acquired. Shows the locked version, local install reports, verification state, and available updates. Capabilities the user has not acquired are not returned.',
    scope: 'skill:read',
    inputSchema: z.object({}),
    run: ({ person }) => {
      requireScope(person, 'skill:read');
      return ok(JSON.stringify(myCapabilities(person), null, 2));
    },
  },
  {
    name: 'capability_get',
    title: 'Get an acquired capability version',
    description: 'Return the full capability package (instructions, checklist, skills, dependencies, runtime compatibility, permissions, verification requirements) for the exact version the user acquired. Refuses versions the user has not acquired.',
    scope: 'skill:read',
    inputSchema: z.object({
      name: z.string().min(1).max(120).describe('Capability key, e.g. solo-to-team'),
      version: z.string().optional().describe('Optional version; must equal the acquired version'),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'skill:read');
      return ok(JSON.stringify(grantedCapability(person, input.name, input.version ?? null), null, 2));
    },
  },
  {
    name: 'capability_versions',
    title: 'List capability versions',
    description: 'List published versions of one capability with content hashes, publish times, release notes, and which version the user acquired. Metadata only; package content requires capability_get.',
    scope: 'skill:read',
    inputSchema: z.object({ name: z.string().min(1).max(120) }),
    run: ({ person, input }) => {
      requireScope(person, 'skill:read');
      return ok(JSON.stringify({
        capability_key: input.name,
        current_version: currentVersionOf(input.name)?.version ?? null,
        acquisition: activeAcquisition(person.id, input.name),
        versions: versionSummaries(input.name),
      }, null, 2));
    },
  },
  {
    name: 'capability_update_check',
    title: 'Check capability update',
    description: 'Compare the acquired version with the latest published version: skill changes, permission changes, dependency changes, runtime changes. Never updates anything by itself.',
    scope: 'skill:read',
    inputSchema: z.object({ name: z.string().min(1).max(120) }),
    run: ({ person, input }) => {
      requireScope(person, 'skill:read');
      const update = updateCheckFor(person, input.name, null);
      if (!update) throw new Error('capability not found');
      return ok(JSON.stringify(update, null, 2));
    },
  },
  {
    name: 'capability_report_installation',
    title: 'Report local installation',
    description: 'Report that the local Agent installed an acquired capability version on the user device. Only call after the user explicitly agreed to report. The cloud records what the Agent reports; it does not control the installation.',
    scope: 'result:sync',
    inputSchema: z.object({
      name: z.string().min(1).max(120),
      version: z.string().min(1).max(40),
      agent_id: z.string().min(1).max(120).describe('Runtime agent identifier, e.g. claude-code/my-laptop'),
      runtime: z.string().min(1).max(80),
      runtime_version: z.string().max(120).optional(),
      environment_id: z.string().max(200).optional(),
      installation_status: z.enum(['installed', 'failed', 'removed']).optional(),
      evidence: z.object({
        note: z.string().max(2000).optional(),
        install_path: z.string().max(500).optional(),
        command: z.string().max(1000).optional(),
        output: z.string().max(2000).optional(),
      }).optional(),
      user_confirmed: z.boolean().describe('Must be true: the user explicitly agreed to report this result'),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'result:sync');
      if (input.user_confirmed !== true) throw new Error('用户未确认回传：必须由用户明确同意后才能提交安装回报');
      const saved = reportInstallation(
        person.id,
        { ...input, capability_key: input.name },
        { reportedByAgent: true },
      );
      return ok(JSON.stringify(saved, null, 2));
    },
  },
  {
    name: 'capability_report_verification',
    title: 'Report capability verification',
    description: 'Report one verification result (structure, manifest, dependency, runtime, real_run, business) for an acquired version. Evidence is mandatory. A pass on one type never implies the others.',
    scope: 'result:sync',
    inputSchema: z.object({
      name: z.string().min(1).max(120),
      version: z.string().min(1).max(40),
      agent_id: z.string().min(1).max(120),
      runtime: z.string().min(1).max(80),
      runtime_version: z.string().max(120).optional(),
      verification_type: z.enum(['structure', 'manifest', 'dependency', 'runtime', 'real_run', 'business']),
      status: z.enum(['pass', 'fail', 'not_run']),
      failure_reason: z.string().max(2000).optional(),
      evidence_source: z.string().min(1).max(200).describe('Where the evidence lives, e.g. local artifact path, log file, command'),
      evidence: z.object({
        artifact_path: z.string().max(500).optional(),
        sha256: z.string().max(128).optional(),
        command: z.string().max(2000).optional(),
        output_excerpt: z.string().max(4000).optional(),
        note: z.string().max(2000).optional(),
      }),
      executed_at: z.string().max(60).optional(),
      user_confirmed: z.boolean().describe('Must be true: the user explicitly agreed to report this verification'),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'result:sync');
      if (input.user_confirmed !== true) throw new Error('用户未确认回传：必须由用户明确同意后才能提交验证记录');
      const saved = reportVerification(
        person.id,
        { ...input, capability_key: input.name },
        { reportedByAgent: true },
      );
      return ok(JSON.stringify(saved, null, 2));
    },
  },
  {
    name: 'capability_feedback',
    title: 'Submit capability feedback',
    description: 'Submit user-approved usage feedback, an issue report, or an improvement suggestion for an acquired capability version. Only call after the user explicitly agreed to send it.',
    scope: 'result:sync',
    inputSchema: z.object({
      name: z.string().min(1).max(120),
      version: z.string().min(1).max(40),
      kind: z.enum(['usage', 'installation', 'runtime', 'documentation', 'quality', 'suggestion', 'other', 'issue', 'improvement']),
      message: z.string().min(1).max(5000),
      rating: z.number().int().min(1).max(5).optional(),
      user_confirmed: z.boolean().describe('Must be true: the user explicitly agreed to send this feedback'),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'result:sync');
      if (input.user_confirmed !== true) throw new Error('用户未确认提交：必须由用户明确同意后才能提交反馈');
      const acquisition = activeAcquisition(person.id, input.name);
      if (!acquisition) throw new Error('尚未获取该能力，不能提交反馈');
      if (input.version !== acquisition.version) {
        throw new Error(`反馈版本 ${input.version} 与已获取版本 ${acquisition.version} 不一致`);
      }
      return ok(JSON.stringify(createFeedback(person.id, { ...input, capability_key: input.name, version: acquisition.version }), null, 2));
    },
  },
  {
    name: 'sync_result',
    title: 'Sync result to cloud',
    description: 'Employee-initiated result upload. Writes a result package; visibility is chosen by the employee.',
    scope: 'result:sync',
    inputSchema: z.object({
      run_id: z.string().min(1).max(80),
      task: z.string().min(1).max(500),
      agent: z.string().min(1).max(120),
      summary: z.string().max(5000).optional(),
      capability_pack: z.string().max(120).optional(),
      artifacts: z.array(z.object({
        name: z.string().min(1).max(200),
        content: z.string().max(1_000_000).optional().describe('Text artifact content, max 1MB'),
        sha256: z.string().optional(),
        size: z.number().int().optional(),
      })).max(20).optional(),
      acceptance: z.object({
        status: z.enum(['pass', 'fail', 'not_run']),
        checklist: z.array(z.string()).optional(),
        notes: z.string().max(2000).optional(),
      }).optional(),
      visibility: z.enum(['private', 'team', 'company']).optional(),
      notes: z.string().max(5000).optional(),
      finished_at: z.string().optional(),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'result:sync');
      return ok(JSON.stringify(syncResult(person, input), null, 2));
    },
  },
  {
    name: 'result_search',
    title: 'Search results',
    description: 'Search result packages visible to the authenticated person.',
    scope: 'result:read',
    inputSchema: z.object({
      query: z.string().max(300).optional(),
      limit: z.number().int().min(1).max(30).optional(),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'result:read');
      return ok(JSON.stringify(searchResults(person, input.query ?? '', input.limit ?? 10), null, 2));
    },
  },
  {
    name: 'work_list',
    title: '查看我在 System8 参与的工作',
    description: '列出当前员工在 System8 中有权限参与的工作（含私有、被邀请加入、团队公开的工作）。在本地 WorkBuddy / Claude Code 等客户端里先调 work_list 找到工作 id，再用 work_context 领取目标、规矩与资料，在本地干活后用 work_submit 交回产物。',
    scope: 'result:read',
    inputSchema: z.object({
      include_closed: z.boolean().optional().describe('是否包含已归档（closed）的工作，默认不包含'),
      status: z.string().optional().describe('可选状态过滤：draft / ready / active / submitted / closed'),
      limit: z.number().optional().describe('最多返回条数，默认 20'),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'result:read');
      const includeClosed = input.include_closed === true;
      const statusFilter = String(input.status || '').trim();
      const limit = Math.min(Math.max(Number(input.limit) || 20, 1), 100);
      const items = listWorkspaces(person.id)
        .filter((w) => (includeClosed || w.status !== 'closed') && (!statusFilter || w.status === statusFilter))
        .slice(0, limit)
        .map((w) => ({
          workspace_id: w.id,
          title: w.title,
          goal: w.goal,
          status: w.status,
          visibility: w.visibility,
          role: w.role,
          owner_name: w.owner_name,
          delivery_count: w.delivery_count,
          artifact_count: w.artifact_count,
          next_step: w.next_step ? { id: w.next_step.id, title: w.next_step.title } : null,
          updated_at: w.updated_at,
        }));
      return ok(JSON.stringify({ total: items.length, items }, null, 2));
    },
  },
  {
    name: 'work_context',
    title: '领取一件工作的上下文与规矩',
    description: '按当前员工的权限领取指定工作的完整上下文：工作目标与要求、绑定的能力包正文（instructions / checklist / SKILL）、相关知识与经验、显式输入材料、关联的客户与合同实时字段、最近真实执行记录与验收清单。返回可直接放进本地 AI 提示词的上下文正文。私有记忆只在私有工作且本人为负责人时注入。',
    scope: 'result:read',
    inputSchema: z.object({
      workspace_id: z.string().describe('工作 ID（来自 work_list）'),
      query: z.string().optional().describe('可选检索词，用于匹配更相关的知识库资料和经验'),
      client: z.string().optional().describe('本地 AI 客户端名称（如 WorkBuddy、Claude Code），用于在网页对话流显示领活动态'),
      record_activity: z.boolean().optional().describe('是否在网页对话流记录一条领活动态，默认 true'),
      chat_id: z.string().optional().describe('可选：指定回到哪条会话（从 work_context 返回值里的 chat_id 取得）；不传则用该工作的主会话'),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'result:read');
      const workspaceId = String(input.workspace_id || '').trim();
      if (!workspaceId) throw new Error('workspace_id 不能为空');
      const pack = buildWorkContext({
        person,
        workspaceId,
        query: input.query ?? '',
        includePrivateMemory: true,
      });
      const promptText = renderContextForPrompt(pack);
      const handoffText = renderContextHandoffMarkdown(pack);
      const clientName = String(input.client || '').trim().slice(0, 40) || '本地 AI';
      const requestedChatId = String(input.chat_id || '').trim();
      const targetConv = requestedChatId
        ? conversationBelongsToWorkspace(requestedChatId, workspaceId)
        : mainConversationForWorkspace(workspaceId);
      const chatId = targetConv?.id || '';
      if (input.record_activity !== false && chatId) {
        const bits = [
          pack.inputs.length ? `${pack.inputs.length} 项资料` : '',
          pack.knowledge.length ? `${pack.knowledge.length} 段知识` : '',
          pack.business.length ? '含合同与客户实时字段' : '',
        ].filter(Boolean).join('，') || '无附带资料';
        postWorkNoticeMessage(workspaceId, {
          authorName: clientName,
          chatId,
          kind: 'context_claim',
          meta: { kind: 'context_claim', client_label: clientName, chat_id: chatId },
          content: `${clientName}（${person.name}）领取了工作上下文（${bits}）`,
        });
      }
      const feedback = recentWorkFeedback(workspaceId, { limit: 8 });
      return ok(JSON.stringify({
        workspace: pack.workspace,
        chat_id: chatId,
        feedback,
        checklist: pack.capability?.checklist || '',
        knowledge_count: pack.knowledge.length,
        business_count: pack.business.length,
        context_text: promptText,
        handoff_markdown: handoffText,
      }, null, 2));
    },
  },
  {
    name: 'work_submit',
    title: '把本地做好的成果交回 System8 工作',
    description: '把本地 AI 做好的文本成果（报告 Markdown、代码、CSV、JSON、HTML 等）写回指定工作并提交一次正式交付：自动记录产物版本与 SHA256 哈希清单、写入工作交付记录并在网页这件工作的对话流里发出交付消息，供同事查看和验收。验收由他人判定（System8 铁律），本地 AI 自报 checklist 不会替代人工通过。若工作开启独立验证，需先通过验证再提交（或由负责人明确传 override_verification + override_note）。',
    scope: 'result:sync',
    inputSchema: z.object({
      workspace_id: z.string().describe('工作 ID（来自 work_list / work_context）'),
      chat_id: z.string().optional().describe('可选：把交付卡写回哪条会话（来自 work_context 返回值里的 chat_id）；不传则写该工作的主会话'),
      summary: z.string().describe('本次交付说明（一句话说清做了什么、交付了什么）'),
      files: z.array(z.object({
        name: z.string().describe('文件名，如 调研报告.md / main.py / data.csv'),
        content: z.string().describe('文件完整文本内容（UTF-8，单文件不超过 1MB）'),
      })).min(1).max(20).describe('本次要提交的文件列表（1～20 个）'),
      checklist: z.array(z.string()).optional().describe('交付自检清单（验收人通过时会逐项确认）；不传则自动生成 3 条基础清单'),
      notes: z.string().optional().describe('补充说明、本地验证结果或遗留问题'),
      acceptance_status: z.enum(['pass', 'fail', 'not_run']).optional().describe('本地自报检查状态，默认 not_run（如实自报）'),
      visibility: z.enum(['private', 'team', 'company']).optional().describe('交付可见范围，默认与该工作一致（不会低于工作的可见范围）'),
      client: z.string().optional().describe('来源客户端名称（如 WorkBuddy、Claude Code），显示在交付来源与对话动态里'),
      override_verification: z.boolean().optional().describe('未过独立验证门槛时是否明确覆盖（需负责人权限且必须填 override_note）'),
      override_note: z.string().optional().describe('覆盖独立验证的具体理由'),
    }),
    run: ({ person, input }) => {
      requireScope(person, 'result:sync');
      const workspaceId = String(input.workspace_id || '').trim();
      if (!workspaceId) throw new Error('workspace_id 不能为空');
      const summary = String(input.summary || '').trim();
      if (!summary) throw new Error('summary（交付说明）不能为空');
      const clientName = String(input.client || '').trim().slice(0, 60) || '本地 AI';
      // 先校验可见性与非只读角色（buildWorkContext 内部走真实 ACL：不可见抛 404）
      buildWorkContext({ person, workspaceId, includePrivateMemory: false });
      const requestedChatId = String(input.chat_id || '').trim();
      if (requestedChatId && !conversationBelongsToWorkspace(requestedChatId, workspaceId)) {
        throw new Error('chat_id 不属于这件工作；请用 work_context 返回的 chat_id，或不传让它写回主会话');
      }

      let outcome;
      try {
        outcome = submitFilesAsDelivery({
          person,
          workspaceId,
          chatId: requestedChatId || '',
          files: input.files,
          summary,
          checklist: input.checklist,
          notes: input.notes ?? '',
          acceptanceStatus: input.acceptance_status ?? 'not_run',
          visibility: input.visibility || 'private',
          clientName,
          allowReopenClosed: false, // 外部 MCP 对已关闭工作仍按原行为报 WORKSPACE_CLOSED
        });
      } catch (error) {
        const code = error?.body?.error?.code || error?.code || '';
        if (code && String(code).startsWith('VERIFICATION_')) {
          throw new Error(`${error.message}（系统已保护产物草稿并入库，可联系负责人开启验证协作后完成独立验证，或确认覆盖理由后用 override_verification=true + override_note 重试）`);
        }
        throw error;
      }
      const result = outcome.raw;
      const fileSummaries = outcome.files;
      const manifestSha = outcome.manifestSha256;
      // 交付卡由 submitWorkspace → postDeliveryToChat 写进会话流（meta.kind='delivery'，按 delivery_id 幂等），这里不再重复写通知
      return ok(JSON.stringify({
        result_id: result.result_id,
        run_id: result.run_id,
        workspace_id: workspaceId,
        chat_id: outcome.chatId || requestedChatId || (mainConversationForWorkspace(workspaceId)?.id || ''),
        visibility: result.visibility,
        verification: result.verification,
        delivery_id: result.delivery?.id || '',
        files: fileSummaries,
        manifest_sha256: manifestSha,
        message: result.message || '交付已提交到 System8，等待同事验收。',
      }, null, 2));
    },
  },
];

const TOOL_REGISTRY = TOOL_DEFS.map(({ name, title, description, scope }) => ({ name, title, description, scope }));

function registerTools(server, person) {
  const register = server.registerTool.bind(server);
  server.registerTool = (name, config, handler) => register(name, config, async (...args) => {
    try {
      const result = await handler(...args);
      recordAudit(person.id, person.tokenId ?? null, name, !result?.isError, result?.isError ? 'tool returned error' : '');
      return result;
    } catch (error) {
      recordAudit(person.id, person.tokenId ?? null, name, false, error instanceof Error ? error.message : String(error));
      throw error;
    }
  });

  for (const tool of TOOL_DEFS) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: tool.inputSchema },
      async (input) => {
        try {
          return await tool.run({ person, input: input ?? {} });
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    );
  }
}

const buildServer = (ctx) => {
  const personId = ctx.authInfo?.clientId;
  const person = personId ? peopleById.get(personId) : undefined;
  if (!person) throw new Error('unknown authenticated person');
  const server = new McpServer({ name: 'capcloud', version: '0.2.0' });
  const authScopes = Array.isArray(ctx.authInfo?.scopes) ? ctx.authInfo.scopes : person.scopes;
  registerTools(server, { ...person, scopes: authScopes, tokenId: ctx.authInfo?.tokenId });
  return server;
};

const RATE_LIMIT = Number(process.env.CAPCLOUD_RATE_LIMIT ?? 120);
const rateWindows = new Map();

function checkRateLimit(token) {
  const key = sha256(token);
  const now = Date.now();
  const window = rateWindows.get(key);
  if (!window || window.resetAt <= now) {
    rateWindows.set(key, { count: 1, resetAt: now + 60_000 });
    return;
  }
  window.count += 1;
  if (window.count > RATE_LIMIT) {
    throw new OAuthError(OAuthErrorCode.TooManyRequests, `rate limit exceeded: max ${RATE_LIMIT} requests per minute per token`);
  }
}

const verifier = {
  async verifyAccessToken(token) {
    try {
      checkRateLimit(token);
    } catch (error) {
      recordTokenFailure(token);
      throw error;
    }
    const verified = verifyToken(token);
    const person = verified ? peopleById.get(verified.personId) : undefined;
    if (!verified || !person) {
      recordTokenFailure(token);
      throw new OAuthError(OAuthErrorCode.InvalidToken, 'unknown, revoked, or expired token');
    }
    return {
      token,
      clientId: person.id,
      scopes: verified.scopes,
      expiresAt: Math.floor(new Date(verified.expiresAt).getTime() / 1000),
      resource: MCP_URL,
      tokenId: verified.tokenId,
    };
  },
};

const handler = createMcpHandler(buildServer);
const app = createMcpExpressApp();
const auth = requireBearerAuth({ verifier, expectedResource: MCP_URL });
const nodeHandler = toNodeHandler(handler);

function apiPerson(req, res) {
  const personId = req.auth?.clientId;
  const person = personId ? peopleById.get(personId) : undefined;
  if (!person) {
    res.status(401).json({ error: 'unknown authenticated person' });
    return null;
  }
  return person;
}

function legacyScope(scope) {
  return (req, res, next) => {
    if (!req.auth?.scopes?.includes(scope)) {
      return res.status(403).json({ error: `scope required: ${scope}` });
    }
    next();
  };
}

// 兼容旧 CLI 路径：Bearer Token 直连上传。响应结构与既有测试保持字节级一致。
app.post('/api/uploads/init', auth, legacyScope('result:sync'), express.json({ limit: '2mb' }), (req, res) => {
  const person = apiPerson(req, res);
  if (!person) return;
  const outcome = initUpload(person, req.body ?? {});
  res.status(outcome.status).json(outcome.json);
});

app.put(
  '/api/uploads/:uploadId/files/:fileId',
  auth,
  legacyScope('result:sync'),
  express.raw({ type: 'application/octet-stream', limit: '50mb' }),
  (req, res) => {
    const person = apiPerson(req, res);
    if (!person) return;
    const outcome = writeUploadChunk(person, req.params.uploadId, req.params.fileId, req.body, req.query.offset);
    res.status(outcome.status).json(outcome.json);
  },
);

app.get('/api/uploads/:uploadId', auth, legacyScope('result:sync'), (req, res) => {
  const person = apiPerson(req, res);
  if (!person) return;
  const outcome = getUpload(person, req.params.uploadId);
  res.status(outcome.status).json(outcome.json);
});

app.post('/api/uploads/:uploadId/complete', auth, legacyScope('result:sync'), (req, res) => {
  const person = apiPerson(req, res);
  if (!person) return;
  const outcome = completeUpload(person, req.params.uploadId, req.auth?.tokenId ?? null);
  res.status(outcome.status).json(outcome.json);
});

const indexStats = syncKnowledgeIndex();
console.error(`[capcloud] knowledge index: ${indexStats.docs} docs / ${indexStats.chunks} chunks`);

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'capcloud', version: '0.3.0' });
});
app.use('/gw', createGatewayRouter());
app.all('/mcp', auth, (req, res) => void nodeHandler(req, res, req.body));

mountApiV1(app, { peopleById, toolRegistry: TOOL_REGISTRY, mcpUrl: MCP_URL.href });

// 启动时幂等收敛存量 Work ↔ 1:1 会话绑定（仅写库内缺失关系，不搬消息、不碰未变更行），需在 app.listen 与 relay 启动前执行。
try {
  const convergenceStats = convergeWorkConversations();
  console.error(`[capcloud] work-conversation convergence: ${JSON.stringify(convergenceStats)}`);
} catch (error) {
  console.error(`[capcloud] work-conversation convergence failed: ${error instanceof Error ? error.message : String(error)}`);
}

// 启动时按最新诚实口径全量重算存量交付投影（幂等），避免旧投影残留“已验证/已执行”假阳性。
try {
  const wsIds = getDb().prepare('SELECT id FROM workspaces').all();
  for (const row of wsIds) deliveryMatch.reconcile(row.id, 0);
  console.error(`[capcloud] delivery projections reconciled on startup: ${wsIds.length}`);
} catch (error) {
  console.error(`[capcloud] delivery projection startup reconcile skipped: ${error instanceof Error ? error.message : String(error)}`);
}

// 浏览器前端：生产构建产物 single-origin 提供，避免 CORS 与跨站 cookie 问题。
const WEB_DIST = process.env.CAPCLOUD_WEB_DIST
  ? path.resolve(process.env.CAPCLOUD_WEB_DIST)
  : path.join(ROOT, 'web', 'dist');
if (fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
  app.use(express.static(WEB_DIST, { index: false, maxAge: '1h' }));
  app.get(/^\/(?!api|mcp|health).*/, (_req, res) => {
    res.sendFile(path.join(WEB_DIST, 'index.html'));
  });
  console.error(`[capcloud] web ui: ${WEB_DIST}`);
} else {
  console.error(`[capcloud] web ui not built yet: ${WEB_DIST}`);
}

const server = app.listen(PORT, HOST, () => {
  console.error(`[capcloud] listening on ${MCP_URL.href}`);
  console.error(`[capcloud] health: http://${HOST}:${PORT}/health`);
  try {
    gcSessions();
  } catch (error) {
    console.error(`[capcloud] session gc: ${error instanceof Error ? error.message : String(error)}`);
  }
});

// 目录接口在并发下会排队数秒；Node 默认 keepAliveTimeout=5s 会先关掉空闲连接，
// 浏览器/Playwright 在积压后才复用该套接字，触发 ECONNRESET。把服务端 keep-alive
// 抬到 65s（仍远低于 headersTimeout），让慢请求期间连接保持可用。
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

// 事件派发器随服务常驻：delivery-match 订阅者消费工作事件，实时重算交付投影。
// 之前 relay 只有独立 CLI，服务进程里没人跑，投影表一直是空的。
if (process.env.CAPCLOUD_RELAY_DISABLED !== '1') {
  registerSubscriber(deliveryMatch);
  registerSubscriber(automationSubscriber);
  const relayInterval = Number(process.env.CAPCLOUD_RELAY_INTERVAL_MS ?? 1500);
  watchRelay({
    intervalMs: Number.isFinite(relayInterval) ? Math.max(300, relayInterval) : 1500,
    onCycle: (report) => {
      if (report?.error) console.error(`[capcloud] relay: ${report.error}`);
    },
  });
  console.error('[capcloud] event relay: delivery-match + automation-rules 常驻订阅已启动');
}

export { TOOL_REGISTRY, app };
