import type { OperationContext } from './context.js';
import type { CognitiveNode, DecisionNode, KnowledgeNode, RequirementNode } from '../nodes/types.js';
import { echoId, nodeIdMissHint } from '../nodes/id.js';

// ============================================================
// WHY 状态置位（r-dc6f）——与实体生命周期正交
// candidate：harness 写入默认；verified：控制面机械验收通过；confirmed：仅人写入
// ============================================================

export interface WhyConfirmInput {
  confirmed_by: string;
  baseline: string;
}

type WhyNode = DecisionNode | KnowledgeNode;

// failed = 被证伪转历史（r-dc3c），与 superseded/outdated/deprecated 同不参与权威置位
const STALE_STATUSES = new Set(['superseded', 'outdated', 'deprecated', 'failed']);

function isWhyNode(node: CognitiveNode): node is WhyNode {
  return node.type === 'decision' || node.type === 'knowledge';
}

// @sibom r-dc6f — 已确认仅由人写入（REST 端点），记录确认人与基线锚点；MCP 不暴露此操作
export async function confirmWhy(ctx: OperationContext, nodeId: string, input: WhyConfirmInput) {
  if (!input.confirmed_by?.trim()) throw new Error('缺少 confirmed_by：已确认必须记录确认人');
  if (!input.baseline?.trim()) throw new Error('缺少 baseline：已确认必须记录基线锚点 commit');
  return ctx.withTx(async (tx) => {
    const node = await tx.nodes.getById(nodeId);
    if (!node) throw new Error(`节点不存在：${echoId(nodeId)}${nodeIdMissHint(nodeId)}`);
    if (!isWhyNode(node)) {
      throw new Error(`节点类型不符：${echoId(nodeId)} 是 ${node.type}；WHY 确认只接受 decision/knowledge`);
    }
    const oldWhy = node.why_status ?? 'candidate';
    const updated: WhyNode = {
      ...node,
      why_status: 'confirmed',
      confirmed_by: input.confirmed_by,
      confirmed_baseline: input.baseline,
      updated_at: new Date().toISOString(),
    };
    await tx.nodes.update(updated);
    const event = await tx.events.emit({
      event_type: 'why.confirmed',
      operation: 'why_confirm',
      node_id: nodeId,
      node_type: node.type,
      payload: { confirmed_by: input.confirmed_by, baseline: input.baseline },
      diff: [{ field: 'why_status', old_value: oldWhy, new_value: 'confirmed' }],
    });
    return { node: updated, event };
  });
}

/**
 * 机械验收置位：需求键的差距全部关闭后，其关联 WHY（直连边 + 经 witem 二跳）
 * candidate → verified。只升不降；失效认知与已确认不动。返回置位节点 ID。
 */
// @sibom r-dc6f — 候选由控制面在机械验收通过后置为已验证；写入不自动成为权威
export async function verifyWhyForRequirementKeys(ctx: OperationContext, keys: string[]): Promise<string[]> {
  if (keys.length === 0) return [];
  const keySet = new Set(keys);
  const reqNodes = (await ctx.nodes.getByType('requirement')).filter(
    (n): n is RequirementNode => n.type === 'requirement' && n.source_detail !== null && keySet.has(n.source_detail),
  );
  const verified: string[] = [];
  const now = new Date().toISOString();

  const tryVerify = async (node: CognitiveNode | null): Promise<void> => {
    if (!node || !isWhyNode(node)) return;
    if (STALE_STATUSES.has(node.status)) return;
    if ((node.why_status ?? 'candidate') !== 'candidate') return;
    await ctx.withTx(async (tx) => {
      const updated: WhyNode = { ...node, why_status: 'verified', updated_at: now };
      await tx.nodes.update(updated);
      await tx.events.emit({
        event_type: 'why.verified',
        operation: 'reconcile_verify',
        node_id: node.id,
        node_type: node.type,
        payload: { requirement_keys: keys },
        diff: [{ field: 'why_status', old_value: 'candidate', new_value: 'verified' }],
      });
    });
    verified.push(node.id);
  };

  for (const reqNode of reqNodes) {
    for (const edge of await ctx.edges.getByNode(reqNode.id)) {
      const otherId = edge.source_id === reqNode.id ? edge.target_id : edge.source_id;
      const other = await ctx.nodes.getById(otherId);
      if (!other) continue;
      if (isWhyNode(other)) {
        await tryVerify(other);
      } else if (other.type === 'witem') {
        for (const wEdge of await ctx.edges.getByNode(other.id)) {
          const wOtherId = wEdge.source_id === other.id ? wEdge.target_id : wEdge.source_id;
          await tryVerify(await ctx.nodes.getById(wOtherId));
        }
      }
    }
  }
  return verified;
}