import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestDb } from '../../core/tests/helpers/test-db.js';
import { SCHEMA_SQL } from '../../core/src/storage/db.js';
import {
  OperationContext, recordDecision, recordKnowledge, defineWitem,
  confirmWhy, type CognitiveNode, type Sql,
} from '@sibeaver/core';
import { setBaseline, reportEvidence } from '../src/gap/engine.js';
import { createHonoApp } from '../src/api/server.js';
import { registerTools } from '../src/mcp/tools.js';
import type { ProjectManager } from '../src/projects/manager.js';

const NOW = '2026-12-06T07:00:00.000Z';
const uid = (prefix: string): string => prefix.padEnd(26, '0');

function schemaSqlSansVector(): string {
  return SCHEMA_SQL.split('\n').filter(l => !/^\s*CREATE EXTENSION/i.test(l)).join('\n');
}

function reqNode(id: string, key: string): CognitiveNode {
  return {
    id: uid(id), type: 'requirement', title: '需求', description: '', tags: [],
    created_at: NOW, updated_at: NOW, metadata: {}, status: 'accepted',
    priority: 'medium', source: 'vibespec', source_detail: key, acceptance: null,
  };
}
function witemNode(id: string): CognitiveNode {
  return {
    id: uid(id), type: 'witem', title: '工作项', description: '', tags: [],
    created_at: NOW, updated_at: NOW, metadata: {}, status: 'active',
    horizon: 'short', success_criteria: [], priority: 'high',
  };
}
function edge(id: string, source: string, target: string, relation: 'relates_to' | 'fulfills') {
  return { id: uid(id), source_id: uid(source), target_id: uid(target), relation, weight: null, annotation: null, created_at: NOW };
}

describe('WHY 状态分级（r-dc6f）', () => {
  let sql: Sql;
  let ctx: OperationContext;
  let close: () => Promise<void>;
  let app: ReturnType<typeof createHonoApp>;

  beforeEach(async () => {
    const db = await createTestDb();
    sql = db.sql;
    ctx = new OperationContext(db.sql, 'default');
    close = db.close;
    app = createHonoApp({ getContext: () => ctx } as unknown as ProjectManager);
  });

  afterEach(async () => { await close(); });

  it('MCP 写入一律候选：决策与知识默认 candidate，确认字段为空', async () => {
    const d = await recordDecision(ctx, { title: '决策', context: 'c', rationale: 'r' });
    expect(d.decision.why_status).toBe('candidate');
    expect(d.decision.confirmed_by).toBeNull();
    expect(d.decision.confirmed_baseline).toBeNull();
    const k = await recordKnowledge(ctx, { title: '知识', description: 'd', domain: 'test', source: 's' });
    expect(k.knowledge.why_status).toBe('candidate');
  });

  it('confirmWhy：已确认记录确认人与基线锚点，留审计事件', async () => {
    const d = await recordDecision(ctx, { title: '决策', context: 'c', rationale: 'r' });
    const res = await confirmWhy(ctx, d.decision.id, { confirmed_by: 'yondql', baseline: 'abc1234' });
    expect(res.node.why_status).toBe('confirmed');
    expect(res.node.confirmed_by).toBe('yondql');
    expect(res.node.confirmed_baseline).toBe('abc1234');
    expect(res.node.status).toBe('accepted');
    const events = await ctx.eventStore.getByNode(d.decision.id);
    expect(events.some(e => e.event_type === 'why.confirmed')).toBe(true);
  });

  it('confirmWhy 校验回显：缺确认人 / 缺基线 / 类型不符', async () => {
    const d = await recordDecision(ctx, { title: '决策', context: 'c', rationale: 'r' });
    await expect(confirmWhy(ctx, d.decision.id, { confirmed_by: '', baseline: 'x' })).rejects.toThrow(/confirmed_by/);
    await expect(confirmWhy(ctx, d.decision.id, { confirmed_by: 'x', baseline: '' })).rejects.toThrow(/baseline/);
    const w = await defineWitem(ctx, { title: 'w', horizon: 'short', priority: 'high' });
    await expect(confirmWhy(ctx, w.witem.id, { confirmed_by: 'x', baseline: 'y' })).rejects.toThrow(/类型不符/);
  });

  it('REST why-confirm：决策与知识端点仅人写入路径，camelCase 回执', async () => {
    const d = await recordDecision(ctx, { title: '决策', context: 'c', rationale: 'r' });
    const res = await app.request(`/default/api/v1/decisions/${d.decision.id}/why-confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmedBy: 'yondql', baseline: 'abc1234' }),
    });
    expect(res.status).toBe(200);
    const data = await res.json() as { node: { whyStatus: string; confirmedBy: string; confirmedBaseline: string } };
    expect(data.node.whyStatus).toBe('confirmed');
    expect(data.node.confirmedBy).toBe('yondql');
    expect(data.node.confirmedBaseline).toBe('abc1234');

    const k = await recordKnowledge(ctx, { title: '知识', description: 'd', domain: 'test', source: 's' });
    const kres = await app.request(`/default/api/v1/knowledge/${k.knowledge.id}/why-confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmedBy: 'yondql', baseline: 'abc1234' }),
    });
    expect(kres.status).toBe(200);

    const bad = await app.request(`/default/api/v1/decisions/${d.decision.id}/why-confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmedBy: 'yondql' }),
    });
    expect(bad.status).toBe(400);
  });

  it('机械验收置位：键差距全关闭 → 关联 WHY candidate→verified；已确认与失效认知不动', async () => {
    await setBaseline(ctx, {
      commit: 'ddd4444',
      requirements: [{ key: 'dom/req-x', title: 'X', rules: [{ id: 'r-xxxx', title: '规则' }] }],
      draft_requirements: [],
    }, NOW);
    await ctx.nodes.insert(reqNode('01REQX', 'dom/req-x'));
    await ctx.nodes.insert(witemNode('01WITEMX'));
    await ctx.edges.insert(edge('01EF', '01WITEMX', '01REQX', 'fulfills'));

    const candidate = await recordDecision(ctx, { title: '候选决策', context: 'c', rationale: 'r' });
    const confirmed = await recordDecision(ctx, { title: '已确认决策', context: 'c', rationale: 'r' });
    await confirmWhy(ctx, confirmed.decision.id, { confirmed_by: 'yondql', baseline: 'ddd4444' });
    const stale = await recordDecision(ctx, { title: '失效决策', context: 'c', rationale: 'r' });
    await ctx.nodes.update({ ...(stale.decision), status: 'superseded' });
    const failed = await recordDecision(ctx, { title: '证伪决策', context: 'c', rationale: 'r' });
    await ctx.nodes.update({ ...(failed.decision), status: 'failed' });
    const knowledge = await recordKnowledge(ctx, { title: '直连知识', description: 'd', domain: 'test', source: 's' });

    await ctx.edges.insert(edge('01EC', candidate.decision.id, '01WITEMX', 'relates_to'));
    await ctx.edges.insert(edge('01EK', confirmed.decision.id, '01WITEMX', 'relates_to'));
    await ctx.edges.insert(edge('01ES', stale.decision.id, '01WITEMX', 'relates_to'));
    await ctx.edges.insert(edge('01EX', failed.decision.id, '01WITEMX', 'relates_to'));
    await ctx.edges.insert(edge('01ED', knowledge.knowledge.id, '01REQX', 'relates_to'));

    await reportEvidence(ctx, {
      items: [{ source_id: 'sibom-tags', payload: { rules: [{ id: 'r-xxxx', file: 'src/x.ts' }] }, provenance: { executor_id: 'why-test', run_ref: 'test-run' } }],
    }, NOW);

    const after = await ctx.nodes.getById(candidate.decision.id);
    expect(after?.type === 'decision' && after.why_status).toBe('verified');
    const kAfter = await ctx.nodes.getById(knowledge.knowledge.id);
    expect(kAfter?.type === 'knowledge' && kAfter.why_status).toBe('verified');
    const cAfter = await ctx.nodes.getById(confirmed.decision.id);
    expect(cAfter?.type === 'decision' && cAfter.why_status).toBe('confirmed');
    const sAfter = await ctx.nodes.getById(stale.decision.id);
    expect(sAfter?.type === 'decision' && sAfter.why_status).toBe('candidate');
    const fAfter = await ctx.nodes.getById(failed.decision.id);
    expect(fAfter?.type === 'decision' && fAfter.why_status).toBe('candidate');
    const events = await ctx.eventStore.getByNode(candidate.decision.id);
    expect(events.some(e => e.event_type === 'why.verified')).toBe(true);
  });

  it('迁移 A：存量 accepted/established 回填 verified，其余 candidate；幂等且不误改新候选', async () => {
    const legacyDecision = await recordDecision(ctx, { title: '存量决策', context: 'c', rationale: 'r' });
    const legacyKnowledge = await recordKnowledge(ctx, { title: '存量知识', description: 'd', domain: 'test', source: 's' });
    const failedDecision = await recordDecision(ctx, { title: '失败决策', context: 'c', rationale: 'r' });
    await ctx.nodes.update({ ...failedDecision.decision, status: 'failed' });
    const tentativeKnowledge = await recordKnowledge(ctx, { title: '试探知识', description: 'd', domain: 'test', source: 's' });
    await ctx.nodes.update({ ...tentativeKnowledge.knowledge, status: 'tentative' });

    for (const id of [legacyDecision.decision.id, legacyKnowledge.knowledge.id, failedDecision.decision.id, tentativeKnowledge.knowledge.id]) {
      await sql`UPDATE nodes SET data = data - 'why_status' - 'confirmed_by' - 'confirmed_baseline' WHERE id = ${id}`;
    }
    await sql.unsafe(schemaSqlSansVector());

    const ld = await ctx.nodes.getById(legacyDecision.decision.id);
    expect(ld?.type === 'decision' && ld.why_status).toBe('verified');
    const lk = await ctx.nodes.getById(legacyKnowledge.knowledge.id);
    expect(lk?.type === 'knowledge' && lk.why_status).toBe('verified');
    const fd = await ctx.nodes.getById(failedDecision.decision.id);
    expect(fd?.type === 'decision' && fd.why_status).toBe('candidate');
    const tk = await ctx.nodes.getById(tentativeKnowledge.knowledge.id);
    expect(tk?.type === 'knowledge' && tk.why_status).toBe('candidate');

    const fresh = await recordDecision(ctx, { title: '迁移后新决策', context: 'c', rationale: 'r' });
    await sql.unsafe(schemaSqlSansVector());
    const freshAfter = await ctx.nodes.getById(fresh.decision.id);
    expect(freshAfter?.type === 'decision' && freshAfter.why_status).toBe('candidate');
    const ldAgain = await ctx.nodes.getById(legacyDecision.decision.id);
    expect(ldAgain?.type === 'decision' && ldAgain.why_status).toBe('verified');
  });

  it('MCP 检索瘦身保留 whyStatus 标注', async () => {
    await recordKnowledge(ctx, { title: 'WhySearch Target', description: 'd', domain: 'test', source: 's' });
    type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>;
    const handlers: Record<string, Handler> = {};
    const fakeServer = {
      tool: (...args: unknown[]): void => { handlers[args[0] as string] = args[args.length - 1] as Handler; },
      registerTool: (...args: unknown[]): void => { handlers[args[0] as string] = args[args.length - 1] as Handler; },
    };
    registerTools(fakeServer as unknown as Parameters<typeof registerTools>[0], {
      mode: 'scoped', getContext: () => ctx, slug: 'smoke', getMetadata: () => ({}),
    });
    const res = await handlers['full_text_search']({ query: 'whysearch' });
    const data = JSON.parse(res.content[0].text) as { results: Array<{ whyStatus?: string }> };
    expect(data.results.length).toBeGreaterThan(0);
    expect(data.results[0].whyStatus).toBe('candidate');
  });

  it('invalidationTrigger：写入方提供经 REST camelCase 返回，缺省 null（r-wc2b）', async () => {
    const d = await recordDecision(ctx, {
      title: '路径决策', context: 'c', rationale: 'r',
      alternatives_considered: [{ option: '备选', reason_rejected: '成本高' }],
      invalidation_trigger: '基线前移使备选更优时失效',
    });
    const res = await app.request(`/default/api/v1/nodes/${d.decision.id}`);
    expect(res.status).toBe(200);
    const data = await res.json() as { node: { invalidationTrigger: string | null; whyStatus: string; status: string } };
    expect(data.node.invalidationTrigger).toBe('基线前移使备选更优时失效');
    // 与生命周期 / whyStatus 正交
    expect(data.node.whyStatus).toBe('candidate');
    expect(data.node.status).toBe('accepted');

    const k = await recordKnowledge(ctx, {
      title: '知识', description: 'd', domain: 'test', source: 's',
      invalidation_trigger: '上游升级时失效',
    });
    const kres = await app.request(`/default/api/v1/nodes/${k.knowledge.id}`);
    const kdata = await kres.json() as { node: { invalidationTrigger: string | null } };
    expect(kdata.node.invalidationTrigger).toBe('上游升级时失效');

    // 缺省 null；列表端点同样 camelCase
    const plain = await recordDecision(ctx, { title: '无触发', context: 'c', rationale: 'r' });
    const list = await app.request('/default/api/v1/nodes?type=decision');
    const rows = await list.json() as Array<{ id: string; invalidationTrigger: string | null }>;
    expect(rows.find(r => r.id === plain.decision.id)?.invalidationTrigger).toBeNull();
    expect(rows.find(r => r.id === d.decision.id)?.invalidationTrigger).toBe('基线前移使备选更优时失效');
  });
});