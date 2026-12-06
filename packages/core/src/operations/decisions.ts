import { ulid } from 'ulidx';
import type { OperationContext } from './context.js';
import type { DecisionNode } from '../nodes/types.js';
import type { Edge } from '../edges/types.js';
import { validateRelation } from '../edges/types.js';
import type { NodeType } from '../nodes/types.js';
import { describeTransitionRejection, isValidTransition, DECISION_TRANSITIONS } from '../lifecycle/machines.js';
import { echoId, nodeIdMissHint } from '../nodes/id.js';

// ============================================================
// record_decision — 记录决策
// ============================================================

export interface RecordDecisionInput {
  title: string;
  context: string;
  rationale: string;
  alternatives_considered?: {
    option: string;
    pros?: string[];
    cons?: string[];
    reason_rejected: string;
  }[];
  consequences?: string[];
  related_witems?: string[];
  supersedes?: string;
  // 失效触发（r-wc2b）：写入方可选提供，缺省 null；路径决策（含备选）应记录，why lint 校验存在性
  invalidation_trigger?: string | null;
  risks_created?: {
    title: string;
    description: string;
    likelihood: 'low' | 'medium' | 'high';
    impact: 'low' | 'medium' | 'high' | 'critical';
  }[];
  tech_debt_created?: {
    title: string;
    description: string;
    severity: 'low' | 'medium' | 'high' | 'critical';
    affected_area: string;
    cost_of_delay: string;
  }[];
  tags?: string[];
}

export async function recordDecision(ctx: OperationContext, input: RecordDecisionInput) {
  return ctx.withTx(async (tx) => {
    // 锚点可选：决策可独立沉淀，不强制挂 witem（witem 是人建的临时任务实体）；无锚即悬空、仍可全文检索
    const now = new Date().toISOString();

    const decision: DecisionNode = {
      id: ulid(),
      type: 'decision',
      title: input.title,
      description: '',
      status: 'accepted',
      tags: input.tags ?? [],
      created_at: now,
      updated_at: now,
      metadata: {},
      context: input.context,
      rationale: input.rationale,
      alternatives_considered: (input.alternatives_considered ?? []).map(a => ({
        option: a.option,
        pros: a.pros ?? [],
        cons: a.cons ?? [],
        reason_rejected: a.reason_rejected,
      })),
      consequences: input.consequences ?? [],
      superseded_by: null,
      // @sibom r-dc6f — MCP 写入一律候选，不自动成为权威
      why_status: 'candidate',
      confirmed_by: null,
      confirmed_baseline: null,
      // @sibom r-wc2b — 失效触发直接取写入方输入存储，不改生命周期/whyStatus
      invalidation_trigger: input.invalidation_trigger ?? null,
    };

    await tx.nodes.insert(decision);
    const edges_created: Edge[] = [];
    const risks_created: any[] = [];
    const tech_debt_created: any[] = [];

    // 关联工作项：ID 须完整 ULID，且关系必须允许 decision → 目标类型
    for (const witemId of input.related_witems ?? []) {
      const witem = await tx.nodes.getById(witemId);
      if (!witem) throw new Error(`关联工作项不存在：${echoId(witemId)}${nodeIdMissHint(witemId)}`);
      if (witem.type !== 'witem' || !validateRelation('relates_to', 'decision', witem.type as NodeType)) {
        throw new Error(`关联工作项类型不符：${echoId(witemId)} 是 ${witem.type}；related_witems 只接受 witem 类型节点`);
      }
      const edge: Edge = {
        id: ulid(), source_id: decision.id, target_id: witemId,
        relation: 'relates_to', weight: null, annotation: null, created_at: now,
      };
      await tx.edges.insert(edge);
      edges_created.push(edge);
    }

    // 取代旧决策
    if (input.supersedes) {
      const oldDecision = await tx.nodes.getById(input.supersedes);
      if (!oldDecision) throw new Error(`被取代决策不存在：${echoId(input.supersedes)}${nodeIdMissHint(input.supersedes)}`);
      if (oldDecision.type !== 'decision' || !validateRelation('supersedes', oldDecision.type as NodeType, 'decision')) {
        throw new Error(`被取代决策类型不符：${echoId(input.supersedes)} 是 ${oldDecision.type}；supersedes 只接受 decision 类型节点`);
      }
      const updated = {
        ...oldDecision as DecisionNode,
        status: 'superseded' as const,
        superseded_by: decision.id,
        updated_at: now,
      };
      await tx.nodes.update(updated);

      const edge: Edge = {
        id: ulid(), source_id: decision.id, target_id: input.supersedes,
        relation: 'supersedes', weight: null, annotation: null, created_at: now,
      };
      await tx.edges.insert(edge);
      edges_created.push(edge);
    }

    // 创建风险
    for (const r of input.risks_created ?? []) {
      const risk = {
        id: ulid(), type: 'risk' as const, title: r.title,
        description: r.description, status: 'identified' as const,
        tags: [], created_at: now, updated_at: now, metadata: {},
        likelihood: r.likelihood, impact: r.impact,
        mitigation_strategy: null, trigger_conditions: [],
      };
      await tx.nodes.insert(risk);
      risks_created.push(risk);

      const edge: Edge = {
        id: ulid(), source_id: decision.id, target_id: risk.id,
        relation: 'creates', weight: null, annotation: null, created_at: now,
      };
      await tx.edges.insert(edge);
      edges_created.push(edge);
    }

    // 创建技术债
    for (const td of input.tech_debt_created ?? []) {
      const techDebt = {
        id: ulid(), type: 'tech_debt' as const, title: td.title,
        description: td.description, status: 'identified' as const,
        tags: [], created_at: now, updated_at: now, metadata: {},
        severity: td.severity, affected_area: td.affected_area,
        cost_of_delay: td.cost_of_delay, resolution_approach: null,
      };
      await tx.nodes.insert(techDebt);
      tech_debt_created.push(techDebt);

      const edge: Edge = {
        id: ulid(), source_id: decision.id, target_id: techDebt.id,
        relation: 'creates', weight: null, annotation: null, created_at: now,
      };
      await tx.edges.insert(edge);
      edges_created.push(edge);
    }

    const event = await tx.events.emit({
      event_type: 'decision.recorded',
      operation: 'record_decision',
      node_id: decision.id,
      node_type: 'decision',
      payload: {
        title: input.title,
        supersedes: input.supersedes ?? null,
        risks_created: risks_created.length,
        tech_debt_created: tech_debt_created.length,
      },
    });

    return { decision, risks_created, tech_debt_created, edges_created, event };
  });
}

// ============================================================
// update_decision_status — 决策生命周期兑现度回写
// ============================================================

export interface UpdateDecisionStatusInput {
  decision_id: string;
  new_status: 'accepted' | 'superseded' | 'deprecated' | 'failed';
  reason: string;
}

export async function updateDecisionStatus(ctx: OperationContext, input: UpdateDecisionStatusInput) {
  return ctx.withTx(async (tx) => {
    const node = await tx.nodes.getById(input.decision_id);
    if (!node) throw new Error(`决策不存在：${echoId(input.decision_id)}${nodeIdMissHint(input.decision_id)}`);
    if (node.type !== 'decision') throw new Error(`决策类型不符：${echoId(input.decision_id)} 是 ${node.type}；需要 decision 类型节点`);

    const oldStatus = node.status;
    if (!isValidTransition(DECISION_TRANSITIONS, oldStatus, input.new_status)) {
      throw new Error(describeTransitionRejection(DECISION_TRANSITIONS, oldStatus, input.new_status));
    }

    const updated: DecisionNode = {
      ...node as DecisionNode,
      status: input.new_status,
      updated_at: new Date().toISOString(),
    };
    await tx.nodes.update(updated);

    const event = await tx.events.emit({
      event_type: 'decision.superseded',
      operation: 'update_decision_status',
      node_id: input.decision_id,
      node_type: 'decision',
      payload: { reason: input.reason },
      diff: [{ field: 'status', old_value: oldStatus, new_value: input.new_status }],
      context: input.reason,
    });

    return { decision: updated, event };
  });
}
