/**
 * Shared MCP tool registration.
 * Registers all si-beaver tools onto a given McpServer instance.
 *
 * Two modes:
 * - "scoped": tools operate on a fixed project context (no project param exposed)
 * - "global": tools expose an optional project param (for stdio/multi-project clients)
 *
 * 工具定义单源：TOOL_CATALOG 定义一次（名称/描述/schema/handler），
 * 两种模式经 registerCatalog 从同一份目录注册——global 仅多注入 project 参数。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  defineWitem, decomposeWitem, updateWitemStatus,
  recordDecision, updateDecisionStatus,
  identifyRisk, updateRisk, registerTechDebt,
  recordKnowledge,
  linkNodes, getProjectState, getNodeContext,
  getRoadmap, witemProgress, decisionTrail, knowledgeTrail, knowledgeMap,
  KNOWLEDGE_TRAIL_RELATIONS, KNOWLEDGE_TRAIL_DEFAULT_DEPTH, KNOWLEDGE_TRAIL_MAX_DEPTH,
  staleItems, currentBlockers, recentActivity, fullTextSearch,
  batchOperations,
  BomBaselineInput, ConstraintSetInput, EvidenceReportInput, WaiverInput,
  type OperationContext,
} from '../index.js';
import type { ProjectManager } from '../projects/index.js';
import { camelToSnake, snakeToCamel } from '../api/transforms.js';
import {
  buildEvidenceScene, listConstraintSets, listGaps, reconcile, registerConstraintSet, reportEvidence, setBaseline, signWaiversByCondition,
} from '../gap/engine.js';
import { listProposals } from '../proposals/engine.js';
import { listExecutors, registerExecutor } from '../executor/engine.js';
import { WorkflowContract } from '@sibeaver/core';
import {
  checkWorkflowTemplateGates, getWorkflowTemplate, listWorkflowTemplates, registerWorkflowTemplate,
} from '../workflow/engine.js';
import {
  createClaim, getClaim, listClaims, narrowClaimBoundary,
  proposeClaimContractChange, releaseClaim, renewClaim, reportClaim, revokeClaim,
} from '../claims/engine.js';
import { buildContextPack } from '../operations/context-pack.js';

/** Wrap result: apply camelCase transform + JSON serialize for MCP text output */
function jsonResult(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(snakeToCamel(data), null, 2) }] };
}

// ── MCP 响应瘦身 ─────────────────────────────────────────────
// 写操作只回执确认字段（id/title/status），搜索截断 description——
// 每次 MCP 调用都进 agent 上下文，全量回显是最大的 token 浪费源；
// 全量对象按需经 get_node_context 获取。
// 注：瘦身作用于 jsonResult 已 camelCase 化的 text 数据，字段匹配按别名兼容两种形态。

/** 逻辑字段 → 候选键（camelCase 优先，兼容 snake_case 直调） */
const SLIM_FIELD_ALIASES: Array<[string, string[]]> = [
  ['id', ['id']],
  ['type', ['type']],
  ['title', ['title']],
  ['name', ['name']],
  ['status', ['status']],
  ['whyStatus', ['whyStatus', 'why_status']],
  ['relation', ['relation']],
  ['eventType', ['eventType', 'event_type']],
  ['sourceId', ['sourceId', 'source_id']],
  ['targetId', ['targetId', 'target_id']],
];

const SEARCH_FIELD_ALIASES: Array<[string, string[]]> = [
  ['id', ['id']],
  ['type', ['type']],
  ['title', ['title']],
  ['status', ['status']],
  ['whyStatus', ['whyStatus', 'why_status']],
  ['domain', ['domain']],
  ['confidence', ['confidence']],
  ['scope', ['scope']],
  ['createdAt', ['createdAt', 'created_at']],
];

function pickFields(node: Record<string, unknown>, aliases: Array<[string, string[]]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, candidates] of aliases) {
    for (const c of candidates) {
      if (node[c] !== undefined) {
        out[key] = node[c];
        break;
      }
    }
  }
  return out;
}

/** 节点/边/事件回执投影：只保留挑选字段 */
function slimNode(node: Record<string, unknown>): Record<string, unknown> {
  return pickFields(node, SLIM_FIELD_ALIASES);
}

/** 写操作信封瘦身：{entity, edges_created, event} → 全字段投影 */
export function slimEnvelope(result: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(result)) {
    if (Array.isArray(v)) {
      out[k] = v.map(item => (item && typeof item === 'object' ? slimNode(item as Record<string, unknown>) : item));
    } else if (v && typeof v === 'object') {
      out[k] = slimNode(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** 搜索结果投影：保留挑选所需字段，description 截断 */
function slimSearchNode(node: Record<string, unknown>): Record<string, unknown> {
  const out = pickFields(node, SEARCH_FIELD_ALIASES);
  const desc = node.description;
  if (typeof desc === 'string') {
    out.description = desc.length > 200 ? `${desc.slice(0, 200)}…` : desc;
  }
  return out;
}

export function slimSearchResult(result: any): any {
  if (Array.isArray(result)) return result.map(item => slimSearchNode(item as Record<string, unknown>));
  return { ...result, results: (result.results ?? []).map((item: unknown) => slimSearchNode(item as Record<string, unknown>)) };
}

/** 批量操作：每条结果的 result 信封瘦身，summary 保留 */
export function slimBatchResult(result: any): any {
  return {
    ...result,
    results: (result.results ?? []).map((item: any) => (
      item && typeof item === 'object' && item.result && typeof item.result === 'object'
        ? { ...item, result: slimEnvelope(item.result) }
        : item
    )),
  };
}

/**
 * 工具响应瘦身（作用于 jsonResult 信封内的 text JSON）：
 * 写操作 → slimEnvelope / slimBatchResult；搜索 → slimSearchResult。
 */
function slimToolResult(toolName: string, result: any): any {
  const content = Array.isArray(result?.content) ? result.content[0] : undefined;
  if (!content || typeof content.text !== 'string') return result;
  try {
    const data = JSON.parse(content.text);
    const slimmed = toolName === 'batch_operations' ? slimBatchResult(data) : slimEnvelope(data);
    content.text = JSON.stringify(snakeToCamel(slimmed), null, 2);
  } catch {
    // 非 JSON 文本——保持原样
  }
  return result;
}

function slimSearchToolResult(result: any): any {
  const content = Array.isArray(result?.content) ? result.content[0] : undefined;
  if (!content || typeof content.text !== 'string') return result;
  try {
    const data = JSON.parse(content.text);
    content.text = JSON.stringify(snakeToCamel(slimSearchResult(data)), null, 2);
  } catch {
    // 非 JSON 文本——保持原样
  }
  return result;
}

const SLIM_WRITE_TOOLS = new Set([
  'define_witem', 'decompose_witem', 'update_witem_status',
  'record_decision', 'update_decision_status',
  'identify_risk', 'update_risk', 'register_tech_debt',
  'record_knowledge',
  'link_nodes', 'batch_operations',
  'create_project', 'set_default_project',
]);

const SLIM_SEARCH_TOOLS = new Set(['search_nodes', 'full_text_search']);
const SLIM_STATE_TOOLS = new Set(['get_project_state']);
const SLIM_COCKPIT_TOOLS = new Set(['cockpit']);

/** 状态快照节点投影：保留概览字段，description 截断，去掉 content 全文，findings 只留前 3 条 */
function slimStateNode(node: Record<string, unknown>): Record<string, unknown> {
  const out = pickFields(node, [
    ['id', ['id']],
    ['type', ['type']],
    ['title', ['title']],
    ['status', ['status']],
    ['whyStatus', ['whyStatus', 'why_status']],
    ['priority', ['priority']],
    ['severity', ['severity']],
    ['likelihood', ['likelihood']],
    ['impact', ['impact']],
    ['horizon', ['horizon']],
    ['confidence', ['confidence']],
    ['domain', ['domain']],
    ['scope', ['scope']],
    ['parentId', ['parentId', 'parent_id']],
    ['createdAt', ['createdAt', 'created_at']],
    ['updatedAt', ['updatedAt', 'updated_at']],
  ]);
  for (const key of ['description'] as const) {
    const value = node[key];
    if (typeof value === 'string') {
      out[key] = value.length > 200 ? `${value.slice(0, 200)}…` : value;
    }
  }
  return out;
}

/** 项目状态快照瘦身：各列表按 slimStateNode 投影；requirements 与 open_requirements 重复，只留后者 + statistics */
export function slimProjectStateResult(result: any): any {
  const content = Array.isArray(result?.content) ? result.content[0] : undefined;
  if (!content || typeof content.text !== 'string') return result;
  try {
    const data = JSON.parse(content.text);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (Array.isArray(v)) {
        out[k] = v.map(item => (item && typeof item === 'object' ? slimStateNode(item as Record<string, unknown>) : item));
      } else {
        out[k] = v;
      }
    }
    if ('open_requirements' in out) {
      delete out.requirements;
    }
    content.text = JSON.stringify(snakeToCamel(out), null, 2);
  } catch {
    // 非 JSON 文本——保持原样
  }
  return result;
}

/** cockpit 投影：默认只回摘要（id/title/计数），详情走 current_blockers / get_node_context */
// @sibom r-mp8h — cockpit 返回摘要与 blockers 计数，不返回全量节点详情/空对象
export function slimCockpitResult(result: any): any {
  const content = Array.isArray(result?.content) ? result.content[0] : undefined;
  if (!content || typeof content.text !== 'string') return result;
  try {
    const data = JSON.parse(content.text);
    const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
    const witems = list(data.witems).map(item => slimStateNode(item as Record<string, unknown>));
    const requirements = list(data.requirements).map(item => slimStateNode(item as Record<string, unknown>));
    const blockers = list(data.blockers).map(item => {
      const blocker = item?.blocker ?? {};
      return {
        id: blocker.id,
        title: blocker.title,
        status: blocker.status,
        severity: blocker.severity,
        blocks: list(item?.blocks).length,
      };
    });
    const unverified = list(data.unverifiedClaims ?? data.unverified_claims);
    content.text = JSON.stringify(snakeToCamel({
      witems: { count: witems.length, items: witems },
      requirements: { count: requirements.length, items: requirements },
      blockers: { count: blockers.length, items: blockers },
      unverified_claims: { count: unverified.length, items: unverified.slice(0, 5) },
    }), null, 2);
  } catch {
    // 非 JSON 文本——保持原样
  }
  return result;
}

/** Wrap a tool handler with timing + error logging */
function logged<A extends Record<string, unknown>>(
  label: string,
  toolName: string,
  handler: (args: A) => Promise<any>,
): (args: A) => Promise<any> {
  return async (args: A) => {
    const start = Date.now();
    try {
      let result = await handler(args);
      if (SLIM_WRITE_TOOLS.has(toolName)) {
        result = slimToolResult(toolName, result);
      } else if (SLIM_SEARCH_TOOLS.has(toolName)) {
        result = slimSearchToolResult(result);
      } else if (SLIM_COCKPIT_TOOLS.has(toolName)) {
        result = slimCockpitResult(result);
      } else if (SLIM_STATE_TOOLS.has(toolName)) {
        result = slimProjectStateResult(result);
      }
      console.log(`[MCP] ${label} ${toolName} ${Date.now() - start}ms`);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[MCP] ${label} ${toolName} FAIL ${Date.now() - start}ms: ${msg}`);
      throw err;
    }
  };
}

// ============================================================
// 契约层 / Evidence 层 / GAP 层工具参数（与 REST 同源 schema）
// ============================================================

const BASELINE_SHAPE = {
  commit: z.string().describe('BOM 基线 commit（vibespec@master HEAD）'),
  requirements: z.array(z.object({
    key: z.string().describe('需求键（domain/req）'),
    title: z.string().describe('需求标题'),
    rules: z.array(z.object({
      id: z.string().describe('规则 ID（r-xxxx）'),
      title: z.string().describe('规则标题'),
      digest: z.string().optional().describe('判据正文摘要（判据变化进入探测）'),
    })).optional().describe('需求下的业务规则'),
    deps: z.array(z.string()).optional().describe('需求依赖（跨域规范化键）'),
  })).optional().describe('需求分区（非 draft）；缺省沿用旧基线'),
  draft_requirements: z.array(z.object({
    key: z.string().describe('draft 需求键'),
    title: z.string().describe('draft 需求标题'),
    rules: z.array(z.object({
      id: z.string(),
      title: z.string(),
      digest: z.string().optional(),
    })).optional().describe('draft 需求规则（仅身份投影，不参与对账）'),
  })).optional().describe('draft 身份投影分区；缺省沿用旧基线'),
  constraint_set_id: z.string().optional().describe('changed-key 重算引用的约束集版本；缺省=空集'),
};

const EVIDENCE_REPORT_SHAPE = {
  items: z.array(z.object({
    source_id: z.string().describe('证据源 ID：constraint:{id} / sibom-tags'),
    payload: z.unknown().describe('证据载荷（constraint: {matched,total} 或 {value}；sibom-tags: {rules:[{id,file,hash}]}，hash 为工作树内容指纹 r-ec7g）'),
    provenance: z.object({
      executor_id: z.string().describe('产生观测的执行者（harness 或外部工具）'),
      run_ref: z.string().describe('运行/会话引用，用于重放与归因'),
      claim_id: z.string().optional().describe('责任认领 ID；无认领的运行证据可省略，以 executor_id+run_ref 归因（r-re2b）'),
      service: z.string().optional().describe('观测针对的服务（运行证据来源，区别于 affectedFacts）'),
      host: z.string().optional().describe('观测产生的主机'),
      observed_at: z.string().optional().describe('观测产生时间（ISO），区别于 reported_at 上报时间'),
    }).describe('来源归因（r-ec1a/r-re2b）；控制面只记录不推断，不入约束 payload，不参与指纹'),
    reported_at: z.string().optional().describe('上报时间（ISO），缺省取服务器当前时间'),
    baseline_commit: z.string().optional().describe('观测对照的基线 commit，缺省取当前基线'),
  })).describe('证据项列表'),
  constraint_set_id: z.string().optional().describe('已注册约束集版本；含 constraint:{id} 项时必填'),
};

const CONSTRAINT_SET_SHAPE = {
  id: z.string().describe('调用方提供的版本号（注册后不可变）'),
  items: z.array(z.record(z.unknown())).describe('约束项列表'),
};

const WAIVER_SHAPE = {
  fingerprint: z.string().describe('差距条件指纹（evaluate_gap 行的 conditionFingerprint）'),
  reason: z.string().describe('豁免原因'),
  expires_at: z.string().nullable().optional().describe('过期时间（ISO）；null/缺省为永久'),
};

const CLAIM_FACT_TYPES = ['code', 'artifact', 'contract', 'service', 'host', 'config', 'runtime_contract'] as const;

const CLAIM_BOUNDARY_SHAPE = {
  fact_types: z.array(z.object({
    type: z.enum(CLAIM_FACT_TYPES),
    scopes: z.array(z.string().min(1)).min(1),
  })).min(1).describe('域级事实类型与可写范围'),
  read_only: z.array(z.string()).default([]),
  escalation: z.array(z.string()).default([]),
};

const CLAIM_PREAUTH_SHAPE = {
  autonomous_actions: z.array(z.string()).default([]),
  prohibited: z.array(z.string()).default([]),
  default_assumptions: z.array(z.string()).default([]),
  must_stop_conditions: z.array(z.string()).default([]),
};

const CLAIM_SESSION_SHAPE = {
  host: z.string().min(1),
  workspace: z.string().min(1),
  native_id: z.string().optional(),
};

const CLAIM_CHANGED_FACT_SHAPE = {
  type: z.enum(CLAIM_FACT_TYPES).optional(),
  path: z.string().min(1),
};

function parseBaseline(input: unknown) {
  const parsed = BomBaselineInput.safeParse(camelToSnake(input as Record<string, unknown>));
  if (!parsed.success) throw new Error(`基线参数无效：${parsed.error.message}`);
  return parsed.data;
}

function parseEvidenceReport(input: unknown) {
  const parsed = EvidenceReportInput.safeParse(camelToSnake(input as Record<string, unknown>));
  if (!parsed.success) throw new Error(`证据参数无效：${parsed.error.message}`);
  return parsed.data;
}

/** MCP 入参可能是 camelCase（规格形态），先规范化再走与 HTTP 同一份 zod 校验 */
function parseConstraintSet(input: unknown) {
  const parsed = ConstraintSetInput.safeParse(camelToSnake(input as Record<string, unknown>));
  if (!parsed.success) throw new Error(`约束集参数无效：${parsed.error.message}`);
  return parsed.data;
}

function parseWaiver(input: unknown) {
  const parsed = WaiverInput.safeParse(input);
  if (!parsed.success) throw new Error(`豁免参数无效：${parsed.error.message}`);
  return parsed.data;
}

// ============================================================
// Types
// ============================================================

export interface ScopedToolsOptions {
  mode: 'scoped';
  getContext: () => OperationContext;
  /** Expose project info tool showing current slug */
  slug: string;
  /** Access project metadata */
  getMetadata: () => Record<string, unknown>;
}

export interface GlobalToolsOptions {
  mode: 'global';
  manager: ProjectManager;
}

export type RegisterToolsOptions = ScopedToolsOptions | GlobalToolsOptions;

// ============================================================
// Registration
// ============================================================

export function registerTools(server: McpServer, opts: RegisterToolsOptions): void {
  if (opts.mode === 'global') {
    registerGlobalTools(server, opts.manager);
  } else {
    registerScopedTools(server, opts);
  }
}

/** Agent batch 白名单（r-mp2b）：需求投影只经 sibc bom sync 的 REST 路径；旧认知处置走 supersedes/outdated/deprecated，不硬删 */
const operationHandlers: Record<string, (ctx: OperationContext, input: any) => Promise<any>> = {
  define_witem: defineWitem,
  decompose_witem: decomposeWitem,
  update_witem_status: updateWitemStatus,
  record_decision: recordDecision,
  update_decision_status: updateDecisionStatus,
  identify_risk: identifyRisk,
  update_risk: updateRisk,
  register_tech_debt: registerTechDebt,
  record_knowledge: recordKnowledge,
  link_nodes: linkNodes,
};

// ============================================================
// 工具目录（单源）——scoped/global 共用
// ============================================================
// @sibom r-mp2b — MCP 工具面覆盖契约层（需求/规则查询与提案）、Evidence 层（查询/检索/上报）、GAP 层（差距/豁免/基线）、组织层（认领/边界/回传）与认知层（图谱读写）
// 需求定义/状态/验收写入不对 Agent 暴露（契约层工具面 = 查询与提案）；
// 需求投影只经 sibc bom sync 的 REST /operations 路径写入。
// delete_node 不对 Agent 暴露（r-dc3c/r-kn3c：旧认知不硬删、留痕，处置走 supersedes/outdated/deprecated）。

interface ToolDef {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  /** strict 对象（拒绝未知字段），经 registerTool 注册 */
  strict?: boolean;
  run: (ctx: OperationContext, args: any) => Promise<unknown>;
}

const TOOL_CATALOG: ToolDef[] = [
  // --- 目标 ---
  {
    name: 'define_witem',
    description: '定义一个项目目标',
    shape: {
      title: z.string().describe('目标标题'),
      description: z.string().optional().describe('详细描述'),
      horizon: z.enum(['short', 'medium', 'long']).describe('时间范围'),
      success_criteria: z.array(z.string()).optional().describe('成功标准'),
      priority: z.enum(['critical', 'high', 'medium', 'low']).describe('优先级'),
      parent_witem: z.string().optional().describe('父目标 ID'),
      tags: z.array(z.string()).optional().describe('标签'),
    },
    run: (ctx, args) => defineWitem(ctx, args),
  },
  {
    name: 'decompose_witem',
    description: '将目标分解为子目标',
    shape: {
      witem_id: z.string().describe('要分解的目标 ID'),
      sub_witems: z.array(z.object({
        title: z.string(), description: z.string().optional(),
        horizon: z.enum(['short', 'medium', 'long']),
        success_criteria: z.array(z.string()).optional(),
        priority: z.enum(['critical', 'high', 'medium', 'low']).optional(),
      })).optional().describe('子目标列表'),
    },
    run: (ctx, args) => decomposeWitem(ctx, args),
  },
  {
    name: 'update_witem_status',
    description: '更新目标状态',
    shape: {
      witem_id: z.string().describe('目标 ID'),
      new_status: z.enum(['active', 'achieved', 'abandoned', 'deferred']).describe('新状态'),
      reason: z.string().describe('变更原因'),
    },
    run: (ctx, args) => updateWitemStatus(ctx, args),
  },

  // --- 决策 ---
  {
    name: 'record_decision',
    description: '记录一个架构/设计决策',
    shape: {
      title: z.string().describe('决策标题'),
      context: z.string().describe('促使决策的情境'),
      rationale: z.string().describe('为什么这样决定'),
      alternatives_considered: z.array(z.object({
        option: z.string(), pros: z.array(z.string()).optional(),
        cons: z.array(z.string()).optional(), reason_rejected: z.string(),
      })).optional().describe('考虑过的备选方案'),
      consequences: z.array(z.string()).optional().describe('接受的代价'),
      related_witems: z.array(z.string()).optional().describe('关联目标'),
      supersedes: z.string().optional().describe('取代的旧决策 ID'),
      invalidation_trigger: z.string().nullable().optional().describe('失效触发条件（r-wc2b）：此 WHY 不再成立的条件；路径变更/基线前移决策必录，why lint 查存在性；与生命周期及 whyStatus 正交，不自行改状态'),
      risks_created: z.array(z.object({
        title: z.string(), description: z.string(),
        likelihood: z.enum(['low', 'medium', 'high']),
        impact: z.enum(['low', 'medium', 'high', 'critical']),
      })).optional().describe('此决策引入的风险'),
      tech_debt_created: z.array(z.object({
        title: z.string(), description: z.string(),
        severity: z.enum(['low', 'medium', 'high', 'critical']),
        affected_area: z.string(), cost_of_delay: z.string(),
      })).optional().describe('此决策引入的技术债'),
      tags: z.array(z.string()).optional().describe('标签'),
    },
    run: (ctx, args) => recordDecision(ctx, args),
  },
  {
    name: 'update_decision_status',
    description: '更新决策生命周期状态（兑现度回写：撤销/证伪置 failed）',
    shape: {
      decision_id: z.string().describe('决策 ID'),
      new_status: z.enum(['accepted', 'superseded', 'deprecated', 'failed']).describe('新状态'),
      reason: z.string().describe('变更原因'),
    },
    run: (ctx, args) => updateDecisionStatus(ctx, args),
  },

  // --- 差距 / 基线 / 证据 ---
  {
    name: 'evaluate_gap',
    description: '三方对账差距账单（违约/缺失/需求过时三型 + 在办 witem 标注 + 豁免）——判定仅由认知引擎统一计算',
    shape: {},
    run: (ctx) => listGaps(ctx),
  },
  {
    name: 'get_gap_baseline',
    description: '读取 GAP 基线：BOM commit + 需求/规则 + 约束快照（未设基线时返回 null）',
    shape: {},
    run: async (ctx) => {
      const baseline = await ctx.gap.getBaseline();
      return baseline ?? { bom_commit: null, bom: null, updated_at: null };
    },
  },
  {
    name: 'set_gap_baseline',
    description: '上报 BOM 快照作为 GAP 基线（requirements / draft_requirements 可分区分批上报）并重算差距',
    shape: BASELINE_SHAPE,
    run: (ctx, args) => setBaseline(ctx, parseBaseline(args)),
  },
  {
    name: 'report_evidence',
    description: '上报证据项（constraint:{id} / sibom-tags）并增量重算差距',
    shape: EVIDENCE_REPORT_SHAPE,
    run: (ctx, args) => reportEvidence(ctx, parseEvidenceReport(args)),
  },
  {
    name: 'get_evidence_scene',
    description: '按需求键聚合证据对照视图（文件 @sibom 标签与 unverified 新鲜度标注 / 约束运行结果 / sibs 节点）',
    shape: {
      requirement_key: z.string().describe('需求键（domain/req）'),
    },
    run: (ctx, args) => buildEvidenceScene(ctx, args.requirement_key),
  },
  {
    name: 'get_evidence_history',
    description: '按证据源 ID 追溯证据上报历史（append-only）',
    shape: {
      source_id: z.string().describe('证据源 ID：constraint:{id} / sibom-tags'),
    },
    run: (ctx, args) => ctx.gap.getEvidenceHistory(args.source_id),
  },
  {
    name: 'sign_gap_waiver',
    description: '按差距条件指纹签豁免（仅静默，不关闭差距；条件或证据源变化即失效）',
    shape: WAIVER_SHAPE,
    run: async (ctx, args) => {
      const input = parseWaiver(args);
      const count = await signWaiversByCondition(ctx, input.fingerprint, input.reason, input.expires_at ?? null);
      if (count === 0) throw new Error('无匹配的 open 差距行');
      return { ok: true, waived: count };
    },
  },
  {
    name: 'reconcile_gap',
    description: '按基线 + 显式约束集 + 证据重算差距账本（缺省空集，不复用上次版本）',
    shape: {
      constraint_set_id: z.string().optional().describe('约束集版本；缺省为空集（r-gd4d：不复用上一次的值）'),
    },
    run: (ctx, args) => reconcile(ctx, undefined, undefined, args.constraint_set_id),
  },
  {
    name: 'register_constraint_set',
    description: '注册版本化约束集（不可变；同 id 异内容拒绝）',
    shape: CONSTRAINT_SET_SHAPE,
    run: (ctx, args) => registerConstraintSet(ctx, parseConstraintSet(args)),
  },
  {
    name: 'list_constraint_sets',
    description: '列出已注册的约束集版本（只读）',
    shape: {},
    run: (ctx) => listConstraintSets(ctx),
  },

  // --- 责任认领（claims）---
  {
    name: 'list_claims',
    description: '列出责任认领（默认活跃）；按需求键互斥并携带边界声明与租约',
    shape: {
      status: z.enum(['active', 'released', 'revoked', 'expired', 'failed']).optional().describe('认领状态（缺省 active）'),
    },
    run: (ctx, args) => listClaims(ctx, args.status ?? 'active'),
  },
  {
    name: 'get_claim',
    description: '读取单个责任认领（边界声明、预授权、会话引用与租约状态）',
    shape: {
      claim_id: z.string().describe('认领 ID'),
    },
    run: (ctx, args) => getClaim(ctx, args.claim_id),
  },
  {
    name: 'create_claim',
    description: '按责任范围建立认领：边界声明随认领提交，按需求键先到先得',
    shape: {
      executor: z.string().describe('执行者标识'),
      requirement_keys: z.array(z.string()).min(1).describe('责任范围（需求键集合）'),
      domain: z.enum(['build', 'runtime']).default('build'),
      boundary: z.object(CLAIM_BOUNDARY_SHAPE),
      pre_authorization: z.object(CLAIM_PREAUTH_SHAPE).optional(),
      isolation_mode: z.enum(['worktree', 'workspace']),
      isolation_id: z.string().describe('隔离标识（worktree 路径 / 工作区 ID）'),
      session_ref: z.object(CLAIM_SESSION_SHAPE).optional(),
    },
    run: (ctx, args) => createClaim(ctx, {
      executor: args.executor,
      requirement_keys: args.requirement_keys,
      domain: args.domain,
      boundary: args.boundary,
      pre_authorization: args.pre_authorization,
      isolation_mode: args.isolation_mode,
      isolation_id: args.isolation_id,
      session_ref: args.session_ref,
    }),
  },
  {
    name: 'renew_claim',
    description: '续租责任认领（心跳）',
    shape: {
      claim_id: z.string().describe('认领 ID'),
      executor: z.string().describe('执行者标识'),
    },
    run: (ctx, args) => renewClaim(ctx, args.claim_id, { executor: args.executor }),
  },
  {
    name: 'release_claim',
    description: '释放责任认领，需求键回到可领取',
    shape: {
      claim_id: z.string().describe('认领 ID'),
      executor: z.string().describe('执行者标识'),
      reason: z.string().optional(),
    },
    run: (ctx, args) => releaseClaim(ctx, args.claim_id, {
      executor: args.executor,
      reason: args.reason,
    }),
  },
  {
    name: 'revoke_claim',
    description: '撤销责任认领（协作式停止，记录原因）；需求键回到可领取',
    shape: {
      claim_id: z.string().describe('认领 ID'),
      revoked_by: z.string().describe('撤销发起方'),
      reason: z.string().describe('撤销原因'),
    },
    run: (ctx, args) => revokeClaim(ctx, args.claim_id, {
      revoked_by: args.revoked_by,
      reason: args.reason,
    }),
  },
  {
    name: 'report_claim',
    description: '上报执行改动并做事实边界检查；越界即失败并记录证据',
    shape: {
      claim_id: z.string().describe('认领 ID'),
      executor: z.string().describe('执行者标识'),
      changed_facts: z.array(z.object(CLAIM_CHANGED_FACT_SHAPE)).describe('本次执行改变的事实集合'),
      incomplete_reason: z.string().optional(),
    },
    run: (ctx, args) => reportClaim(ctx, args.claim_id, {
      executor: args.executor,
      changed_facts: args.changed_facts,
      incomplete_reason: args.incomplete_reason,
    }),
  },
  {
    name: 'narrow_claim_boundary',
    description: '收窄认领的事实边界；放宽会被拒绝，须人确认',
    shape: {
      claim_id: z.string().describe('认领 ID'),
      executor: z.string().describe('执行者标识'),
      boundary: z.object(CLAIM_BOUNDARY_SHAPE).describe('收窄后的边界声明（必须是当前边界的子集）'),
    },
    run: (ctx, args) => narrowClaimBoundary(ctx, args.claim_id, {
      executor: args.executor,
      boundary: args.boundary,
    }),
  },
  {
    name: 'propose_claim_contract_change',
    description: '提交契约变更提案（契约子树写入只提案）；基线前移即人确认',
    strict: true,
    shape: {
      claim_id: z.string().describe('认领 ID'),
      proposer: z.string().describe('提案者（须为该认领执行者）'),
      summary: z.string().describe('变更摘要'),
      requirement_keys: z.array(z.string()).min(1).describe('受影响需求键（须在认领责任范围内）'),
      refs: z.array(z.object({
        path: z.string().min(1).describe('契约文件路径（BOM md / spec）'),
        commit: z.string().min(1).describe('承载变更的 git 提交'),
      }).strict()).min(1).describe('BOM/git 引用；提案正文不入控制面'),
    },
    run: (ctx, args) => {
      const { claim_id, ...input } = args;
      return proposeClaimContractChange(ctx, claim_id, input);
    },
  },
  {
    name: 'list_contract_proposals',
    description: '列出契约变更提案',
    shape: {
      status: z.enum(['proposed', 'confirmed', 'superseded']).optional().describe('按状态过滤'),
    },
    run: (ctx, args) => listProposals(ctx, args.status),
  },

  // --- 执行者 / 工作流模板 ---
  {
    name: 'register_executor',
    description: '注册/更新执行者画像（声明能力：harness、模型、并发度、隔离方式、可写范围）；纯记录，不路由模型',
    shape: {
      executor: z.string().describe('执行者标识'),
      harness: z.string().describe('harness 名称'),
      models: z.array(z.string()).describe('可用模型（仅记录，控制面不路由）'),
      concurrency: z.number().int().min(1).describe('可并行工作包数'),
      isolation_modes: z.array(z.enum(['worktree', 'workspace'])).min(1).describe('支持的隔离方式'),
      writable_scopes: z.array(z.string()).describe('声明可写的事实范围'),
    },
    run: (ctx, args) => registerExecutor(ctx, args),
  },
  {
    name: 'list_executors',
    description: '列出执行者画像（只读）',
    shape: {},
    run: (ctx) => listExecutors(ctx),
  },
  {
    name: 'register_workflow_template',
    description: '登记工作流模板引用并校验 contract 五类项；只持有引用，不执行 workflow',
    shape: {
      id: z.string().describe('模板 ID'),
      harness: z.string().describe('harness 名称（如 qoder-cli）'),
      format: z.string().describe('原生格式（如 qoder-workflow / yaml）'),
      path: z.string().describe('模板路径'),
      commit: z.string().describe('模板所在提交'),
      sha256: z.string().describe('模板内容 sha256（防漂移）'),
      contract: WorkflowContract.describe('工位/检查/门禁/证据引用/执行者类型'),
    },
    run: (ctx, args) => registerWorkflowTemplate(ctx, args),
  },
  {
    name: 'list_workflow_templates',
    description: '列出工作流模板引用（只读）',
    shape: {},
    run: (ctx) => listWorkflowTemplates(ctx),
  },
  {
    name: 'get_workflow_template',
    description: '读取单个工作流模板引用',
    shape: {
      id: z.string().describe('模板 ID'),
    },
    run: async (ctx, args) => {
      const template = await getWorkflowTemplate(ctx, args.id);
      if (!template) throw new Error(`工作流模板不存在：${args.id}`);
      return template;
    },
  },
  {
    name: 'check_workflow_template_gates',
    description: '核对模板必需门禁的证据是否已上报（只核对存在）',
    shape: {
      id: z.string().describe('模板 ID'),
    },
    run: async (ctx, args) => {
      const result = await checkWorkflowTemplateGates(ctx, args.id);
      if (!result) throw new Error(`工作流模板不存在：${args.id}`);
      return result;
    },
  },

  // --- 风险与技术债 ---
  {
    name: 'identify_risk',
    description: '识别一个项目风险',
    shape: {
      title: z.string().describe('风险标题'),
      description: z.string().describe('描述'),
      likelihood: z.enum(['low', 'medium', 'high']).describe('发生概率'),
      impact: z.enum(['low', 'medium', 'high', 'critical']).describe('影响程度'),
      trigger_conditions: z.array(z.string()).optional().describe('触发条件'),
      affected_witems: z.array(z.string()).optional().describe('受影响的目标 ID'),
      mitigation_strategy: z.string().optional().describe('缓解策略'),
      tags: z.array(z.string()).optional().describe('标签'),
    },
    run: (ctx, args) => identifyRisk(ctx, args),
  },
  {
    name: 'update_risk',
    description: '更新风险状态或评估',
    shape: {
      risk_id: z.string().describe('风险 ID'),
      new_status: z.enum(['identified', 'analyzing', 'mitigated', 'accepted', 'occurred', 'resolved']).optional(),
      likelihood: z.enum(['low', 'medium', 'high']).optional(),
      impact: z.enum(['low', 'medium', 'high', 'critical']).optional(),
      mitigation_strategy: z.string().optional(),
      reason: z.string().describe('更新原因'),
    },
    run: (ctx, args) => updateRisk(ctx, args),
  },
  {
    name: 'register_tech_debt',
    description: '注册一项技术债',
    shape: {
      title: z.string().describe('标题'),
      description: z.string().describe('描述'),
      severity: z.enum(['low', 'medium', 'high', 'critical']).describe('严重程度'),
      affected_area: z.string().describe('受影响区域'),
      cost_of_delay: z.string().describe('不处理的代价'),
      resolution_approach: z.string().optional().describe('解决方案'),
      caused_by: z.string().optional().describe('导致此债务的决策 ID'),
      blocks: z.array(z.string()).optional().describe('被此债务阻碍的节点 ID'),
      tags: z.array(z.string()).optional().describe('标签'),
    },
    run: (ctx, args) => registerTechDebt(ctx, args),
  },

  // --- 知识 ---
  {
    name: 'record_knowledge',
    description: '记录一条项目知识',
    shape: {
      title: z.string().describe('知识标题'),
      description: z.string().describe('知识内容'),
      domain: z.string().describe('所属领域'),
      confidence: z.enum(['low', 'medium', 'high']).optional().describe('确信程度'),
      source: z.string().describe('来源'),
      scope: z.enum(['project', 'domain']).optional().describe('知识范围：project=项目特定，domain=可跨项目复用的领域经验'),
      derived_from: z.array(z.string()).optional().describe('来源工作项 ID（witem），可选——知识可挂工作项留痕，也可独立沉淀'),
      invalidates: z.array(z.string()).optional().describe('被此知识取代的旧知识 ID'),
      invalidation_trigger: z.string().nullable().optional().describe('失效触发条件（r-wc2b）：此知识不再成立的条件；与生命周期及 whyStatus 正交，不自行改状态'),
      tags: z.array(z.string()).optional().describe('标签'),
    },
    run: (ctx, args) => recordKnowledge(ctx, args),
  },

  // --- 图操作 ---
  {
    name: 'link_nodes',
    description: '在两个节点之间建立语义关系',
    shape: {
      source_id: z.string().describe('源节点 ID'),
      target_id: z.string().describe('目标节点 ID'),
      relation: z.enum([
        'decomposes_into', 'spawns', 'produces', 'informs', 'creates',
        'addresses', 'blocks', 'relates_to', 'supersedes',
        'evidenced_by', 'derived_from', 'fulfills',
      ]).describe('关系类型'),
      annotation: z.string().optional().describe('关系说明'),
    },
    run: (ctx, args) => linkNodes(ctx, args),
  },
  {
    name: 'batch_operations',
    description: '批量执行多个操作（一次调用完成多项更新，部分失败不中断）；仅限白名单业务操作，需求写入与节点删除不在其中',
    shape: {
      operations: z.array(z.object({
        op: z.string().describe('操作名称，如 update_witem_status、record_knowledge 等（白名单见拒绝时回显）'),
        params: z.record(z.unknown()).describe('该操作的参数'),
      })).describe('要执行的操作列表，最多 50 个'),
    },
    run: (ctx, args) => batchOperations(ctx, args, operationHandlers),
  },

  // --- 读操作 ---
  {
    name: 'get_project_state',
    description: '获取项目认知状态快照',
    shape: {},
    run: (ctx) => getProjectState(ctx),
  },
  {
    name: 'cockpit',
    description: '驾驶舱视图：目标 + 进度 + 阻塞项 + 未验证认领',
    shape: {},
    run: async (ctx) => {
      const state = await getProjectState(ctx);
      const blockers = await currentBlockers(ctx);
      // @sibom r-ec7g — unverified 认领在驾驶舱显式呈现（行属性，不混入 blockers）
      const unverifiedClaims = (await ctx.gap.listClaimFreshness())
        .filter(record => record.unverified_since !== null)
        .map(record => ({ rule_id: record.rule_id, file: record.file, unverified_since: record.unverified_since }));
      return {
        witems: state.active_witems,
        requirements: state.requirements,
        blockers: blockers.blockers,
        unverified_claims: unverifiedClaims,
      };
    },
  },
  {
    name: 'get_node_context',
    description: '获取节点完整上下文',
    shape: {
      node_id: z.string().describe('节点 ID'),
      include_events: z.boolean().optional().describe('是否包含事件历史'),
    },
    run: (ctx, args) => getNodeContext(ctx, args.node_id, args.include_events ?? true),
  },
  {
    name: 'search_nodes',
    description: '全文搜索节点',
    shape: {
      query: z.string().describe('搜索关键词'),
    },
    run: (ctx, args) => ctx.nodes.search(args.query),
  },
  {
    name: 'get_roadmap',
    description: '获取目标路线图',
    shape: {
      root_witem: z.string().optional().describe('根目标 ID'),
      include_completed: z.boolean().optional().describe('是否包含已完成的目标'),
      max_depth: z.number().optional().describe('最大展开深度'),
    },
    run: (ctx, args) => getRoadmap(ctx, args),
  },
  {
    name: 'witem_progress',
    description: '获取活跃工作项进度',
    shape: {},
    run: (ctx) => witemProgress(ctx),
  },
  {
    name: 'decision_trail',
    description: '追溯决策链',
    shape: {
      node_id: z.string().describe('起始节点 ID'),
    },
    run: (ctx, args) => decisionTrail(ctx, args.node_id),
  },
  {
    name: 'knowledge_trail',
    description: '追溯知识链',
    shape: {
      node_id: z.string().describe('知识节点 ID'),
      max_depth: z.number().int().min(0).max(KNOWLEDGE_TRAIL_MAX_DEPTH).optional().describe(`最大深度，默认 ${KNOWLEDGE_TRAIL_DEFAULT_DEPTH}，上限 ${KNOWLEDGE_TRAIL_MAX_DEPTH}`),
      relations: z.array(z.enum([...KNOWLEDGE_TRAIL_RELATIONS])).optional().describe('限定关系类型'),
    },
    run: (ctx, args) => knowledgeTrail(ctx, args.node_id, {
      max_depth: args.max_depth,
      relations: args.relations,
    }),
  },
  {
    name: 'knowledge_map',
    description: '按领域查看知识图谱',
    shape: {
      domain: z.string().optional().describe('过滤领域'),
    },
    run: (ctx, args) => knowledgeMap(ctx, args.domain),
  },
  {
    name: 'stale_items',
    description: '查找长时间未更新的活跃节点',
    shape: {
      days: z.number().optional().describe('超过多少天视为过期，默认 7'),
    },
    run: (ctx, args) => staleItems(ctx, args.days),
  },
  {
    name: 'current_blockers',
    description: '查找阻塞项',
    shape: {},
    run: (ctx) => currentBlockers(ctx),
  },
  {
    name: 'recent_activity',
    description: '获取最近事件',
    shape: {
      limit: z.number().optional().describe('返回事件数量，默认 20'),
    },
    run: (ctx, args) => recentActivity(ctx, args.limit),
  },
  {
    name: 'full_text_search',
    description: '全文搜索所有节点',
    shape: {
      query: z.string().describe('搜索关键词'),
    },
    run: (ctx, args) => fullTextSearch(ctx, args.query),
  },
  // @sibom r-cx1a — 拉取式任务级上下文装配入口（task 或 requirement_key），不推送
  {
    name: 'context_pack',
    description: '任务级上下文指针单次装配（非穷尽）：选中规则/相关 WHY/open gap/活跃 claim/@sibom 锚点，每项带选择依据与状态；不含正文，正文经现有通道自取',
    shape: {
      task: z.string().optional().describe('任务描述（与 requirement_key 至少提供一个）'),
      requirement_key: z.string().optional().describe('需求键（domain/req）'),
      budget_tokens: z.number().int().min(200).max(8000).optional().describe('输出 token 预算，默认 3000；超限裁剪并标注'),
    },
    run: (ctx, args) => buildContextPack(ctx, args),
  },
];

/** 模式适配：schema 形态 + 上下文解析（scoped 固定项目 / global 按 project 参数） */
interface CatalogAdapter {
  shape: (def: ToolDef) => z.ZodRawShape;
  prepare: (args: any) => Promise<{ ctx: OperationContext; input: any }>;
  log: (name: string, handler: (args: any) => Promise<any>) => (args: any) => Promise<any>;
}

function registerCatalog(server: McpServer, adapter: CatalogAdapter): void {
  for (const def of TOOL_CATALOG) {
    const handler = adapter.log(def.name, async (args: any) => {
      const { ctx, input } = await adapter.prepare(args);
      return jsonResult(await def.run(ctx, input));
    });
    if (def.strict) {
      server.registerTool(def.name, {
        description: def.description,
        inputSchema: z.object(adapter.shape(def)).strict(),
      }, handler);
    } else {
      server.tool(def.name, def.description, adapter.shape(def), handler);
    }
  }
}

// ============================================================
// Scoped mode — tools bound to a single project
// ============================================================

function registerScopedTools(server: McpServer, opts: ScopedToolsOptions): void {
  const getCtx = opts.getContext;
  const slug = opts.slug;

  // --- 项目信息（scoped 专属）---
  server.tool('get_project_info', '获取当前绑定的项目信息', {}, logged(slug, 'get_project_info', async () => {
    return jsonResult({ slug, message: `此连接绑定项目 "${slug}"` });
  }));

  registerCatalog(server, {
    shape: def => def.shape,
    prepare: async (args) => ({ ctx: getCtx(), input: args }),
    log: (name, handler) => logged(slug, name, handler),
  });
}

// ============================================================
// Global mode — tools with optional project param (for stdio)
// ============================================================

function registerGlobalTools(server: McpServer, manager: ProjectManager): void {
  const projectParam = z.string().optional().describe('项目 slug（默认使用当前默认项目）');
  const log = (name: string, handler: (args: any) => Promise<any>) => logged('global', name, handler);

  async function ctx(project?: string) {
    const slug = project ?? await manager.getDefaultProject();
    return manager.getContext(slug);
  }

  // --- 项目管理（global 专属）---
  server.tool('list_projects', '列出所有项目', {}, log('list_projects', async () => {
    return jsonResult(await manager.listProjects());
  }));

  server.tool('create_project', '创建一个新项目', {
    slug: z.string().describe('项目标识符'),
    name: z.string().describe('项目显示名称'),
    description: z.string().optional().describe('项目描述'),
  }, log('create_project', async (args) => {
    return jsonResult(await manager.createProject(args));
  }));

  server.tool('set_default_project', '设置默认项目', {
    slug: z.string().describe('项目 slug'),
  }, log('set_default_project', async (args) => {
    await manager.setDefaultProject(args.slug);
    return { content: [{ type: 'text', text: `Default project set to "${args.slug}"` }] };
  }));

  server.tool('get_current_project', '获取当前默认项目', {}, log('get_current_project', async () => {
    const slug = await manager.getDefaultProject();
    const project = await manager.getProject(slug);
    return jsonResult({ slug, project });
  }));

  registerCatalog(server, {
    shape: def => ({ project: projectParam, ...def.shape }),
    prepare: async ({ project, ...args }: any) => ({ ctx: await ctx(project), input: args }),
    log,
  });
}