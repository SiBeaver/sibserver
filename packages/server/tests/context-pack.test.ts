import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestDb } from '../../core/tests/helpers/test-db.js';
import { OperationContext, type CognitiveNode, type Edge } from '@sibeaver/core';
import { setBaseline, reportEvidence, listGaps, signWaiversByCondition } from '../src/gap/engine.js';
import { createClaim } from '../src/claims/engine.js';
import { buildContextPack } from '../src/operations/context-pack.js';
import { registerTools } from '../src/mcp/tools.js';

const NOW = '2026-12-06T06:00:00.000Z';
const uid = (prefix: string): string => prefix.padEnd(26, '0');

const base = { description: '', tags: [], created_at: NOW, updated_at: NOW, metadata: {} };

function reqNode(id: string, key: string, title: string): CognitiveNode {
  return {
    ...base, id: uid(id), type: 'requirement', title, status: 'accepted',
    priority: 'medium', source: 'vibespec', source_detail: key, acceptance: null,
  };
}
function witemNode(id: string, title: string): CognitiveNode {
  return {
    ...base, id: uid(id), type: 'witem', title, status: 'active',
    horizon: 'short', success_criteria: [], priority: 'high',
  };
}
function decisionNode(id: string, title: string, status: 'accepted' | 'superseded' = 'accepted'): CognitiveNode {
  return {
    ...base, id: uid(id), type: 'decision', title, status,
    context: 'c', rationale: 'r', alternatives_considered: [], consequences: [], superseded_by: null,
  };
}
function knowledgeNode(id: string, title: string): CognitiveNode {
  return {
    ...base, id: uid(id), type: 'knowledge', title, status: 'established',
    domain: 'test', confidence: 'high', source: 'test', scope: 'project',
    valid_until: null, content: '', parent_id: null, pinned: false, sort_order: 0,
  };
}
function edge(id: string, source: string, target: string, relation: Edge['relation']): Edge {
  return { id: uid(id), source_id: uid(source), target_id: uid(target), relation, weight: null, annotation: null, created_at: NOW };
}

const REQUIREMENTS = [
  {
    key: 'dom/req-a', title: 'Context Assembly',
    rules: [{ id: 'r-aaaa', title: '规则A1' }, { id: 'r-bbbb', title: '规则A2' }],
    deps: ['dom/req-b'],
  },
  { key: 'dom/req-b', title: '需求B', rules: [{ id: 'r-cccc', title: '规则B1' }] },
];
const DRAFTS = [{ key: 'dom/draft-x', title: '草案X', rules: [{ id: 'r-dddd', title: '草案规则' }] }];

describe('上下文装配 context_pack', () => {
  let ctx: OperationContext;
  let close: () => Promise<void>;

  async function seed(): Promise<void> {
    await setBaseline(ctx, { commit: 'bbb2222', requirements: REQUIREMENTS, draft_requirements: DRAFTS }, NOW);
    await ctx.nodes.insert(reqNode('01REQA', 'dom/req-a', 'Context Assembly'));
    await ctx.nodes.insert(reqNode('01REQB', 'dom/req-b', '需求B'));
    await ctx.nodes.insert(witemNode('01WITEM', '工作项W'));
    await ctx.nodes.insert(decisionNode('01DECDIRECT', '直连决策'));
    await ctx.nodes.insert(decisionNode('01DECHOP', '两跳决策'));
    await ctx.nodes.insert(knowledgeNode('01KNOW', 'Pack Knowledge'));
    await ctx.nodes.insert(decisionNode('01DECSTALE', '已取代决策', 'superseded'));
    await ctx.edges.insert(edge('01E1', '01DECDIRECT', '01REQA', 'relates_to'));
    await ctx.edges.insert(edge('01E2', '01WITEM', '01REQA', 'fulfills'));
    await ctx.edges.insert(edge('01E3', '01DECHOP', '01WITEM', 'relates_to'));
    await ctx.edges.insert(edge('01E4', '01KNOW', '01WITEM', 'informs'));
    await ctx.edges.insert(edge('01E5', '01DECSTALE', '01REQA', 'relates_to'));
  }

  beforeEach(async () => {
    const t = await createTestDb();
    ctx = new OperationContext(t.sql, 'default');
    close = t.close;
  });

  afterEach(async () => { await close(); });

  it('需求键模式：deps 闭包 + 图遍历（直连与二跳）+ 动态状态 + 锚点，失效认知不入选', async () => {
    await seed();
    await createClaim(ctx, {
      executor: 't', requirement_keys: ['dom/req-a'], domain: 'build',
      boundary: { fact_types: [{ type: 'code', scopes: ['src/'] }] },
      isolation_mode: 'workspace', isolation_id: 'test',
    });
    await reportEvidence(ctx, {
      items: [{ source_id: 'sibom-tags', payload: { rules: [{ id: 'r-aaaa', file: 'src/a.ts' }] }, provenance: { executor_id: 'ctx-pack-test', run_ref: 'test-run' } }],
    }, NOW);

    const pack = await buildContextPack(ctx, { requirement_key: 'dom/req-a' });

    expect(pack.non_exhaustive).toBe(true);
    expect(pack.selection_scope).toContain('deps');
    expect(pack.baseline_commit).toBe('bbb2222');
    expect(pack.requirements.map(r => r.key).sort()).toEqual(['dom/req-a', 'dom/req-b']);
    expect(pack.rules.map(r => r.id).sort()).toEqual(['r-aaaa', 'r-bbbb', 'r-cccc']);
    expect(pack.rules.find(r => r.id === 'r-cccc')?.reason).toBe('deps 1 跳');

    expect(pack.why.map(w => w.id).sort()).toEqual([uid('01DECDIRECT'), uid('01DECHOP'), uid('01KNOW')].sort());
    expect(pack.why.find(w => w.id === uid('01DECDIRECT'))?.reason).toContain('relates_to 边直连');
    expect(pack.why.find(w => w.id === uid('01KNOW'))?.reason).toContain('经 witem');
    expect(pack.why.find(w => w.id === uid('01DECDIRECT'))?.status).toBe('accepted');
    expect(pack.why.some(w => w.id === uid('01DECSTALE'))).toBe(false);

    expect(pack.gaps.length).toBe(2);
    expect(pack.gaps.every(g => g.kind === 'absence' && !g.waived)).toBe(true);
    expect(pack.gaps.every(g => g.status === 'open' && g.reason === '需求键精确匹配' && g.source === 'gap-ledger')).toBe(true);
    expect(pack.claims.length).toBe(1);
    expect(pack.claims[0].executor).toBe('t');
    expect(pack.claims[0].source).toBe('claim-ledger');
    expect(pack.anchors.length).toBe(1);
    expect(pack.anchors[0].rule_id).toBe('r-aaaa');
    expect(pack.anchors[0].file).toBe('src/a.ts');
    expect(pack.anchors[0].source).toBe('sibom-tags');
    expect(pack.anchors[0].reason).toContain('sibom-tags');

    const text = JSON.stringify(pack);
    expect(text).not.toContain('digest');
    expect(text).not.toContain('rationale');
    expect(pack.truncated).toBe(false);
    expect(pack.budget.estimated_tokens).toBeLessThanOrEqual(pack.budget.limit_tokens);
  });

  it('waived gap 标注 waived 但仍入选（豁免仅静默不关闭）', async () => {
    await seed();
    const ledger = await listGaps(ctx);
    const row = ledger.gaps.find(g => g.requirement_key === 'dom/req-a');
    expect(row).toBeDefined();
    await signWaiversByCondition(ctx, row!.condition_fingerprint, '测试豁免', null);
    const pack = await buildContextPack(ctx, { requirement_key: 'dom/req-a' });
    expect(pack.gaps.find(g => g.id === row!.id)?.waived).toBe(true);
  });

  it('任务描述模式：全文入口命中需求键转图遍历', async () => {
    await seed();
    const pack = await buildContextPack(ctx, { task: 'context' });
    const seedReq = pack.requirements.find(r => r.key === 'dom/req-a');
    expect(seedReq?.reason).toBe('全文入口匹配');
    expect(pack.rules.map(r => r.id).sort()).toEqual(['r-aaaa', 'r-bbbb', 'r-cccc']);
  });

  it('任务描述模式：无需求命中时直命 WHY，选择为空仍回有效信封', async () => {
    await seed();
    const pack = await buildContextPack(ctx, { task: 'pack knowledge' });
    expect(pack.requirements.length).toBe(0);
    expect(pack.rules.length).toBe(0);
    expect(pack.why.some(w => w.id === uid('01KNOW') && w.reason === '全文直接命中')).toBe(true);
    expect(pack.non_exhaustive).toBe(true);
  });

  it('预算超限：分级裁剪并标注，种子键规则保留', async () => {
    await seed();
    const pack = await buildContextPack(ctx, { requirement_key: 'dom/req-a', budget_tokens: 200 });
    expect(pack.truncated).toBe(true);
    expect(pack.trim_notes.length).toBeGreaterThan(0);
    expect(pack.budget.limit_tokens).toBe(200);
    expect(pack.why.length).toBe(0);
    expect(pack.rules.some(r => r.id === 'r-aaaa')).toBe(true);
    expect(pack.rules.some(r => r.id === 'r-cccc')).toBe(false);
  });

  it('预算硬上限：gap 行进入裁剪级，裁剪后不超预算', async () => {
    await seed();
    const pack = await buildContextPack(ctx, { requirement_key: 'dom/req-a', budget_tokens: 400 });
    expect(pack.budget.estimated_tokens).toBeLessThanOrEqual(400);
    expect(pack.truncated).toBe(true);
  });

  it('deps 只展开 1 跳：传递依赖不卷入', async () => {
    await setBaseline(ctx, {
      commit: 'ccc3333',
      requirements: [
        { key: 'dom/req-a', title: 'A', rules: [{ id: 'r-aaaa', title: 'A1' }], deps: ['dom/req-b'] },
        { key: 'dom/req-b', title: 'B', rules: [{ id: 'r-bbbb', title: 'B1' }], deps: ['dom/req-c'] },
        { key: 'dom/req-c', title: 'C', rules: [{ id: 'r-cccc', title: 'C1' }] },
      ],
      draft_requirements: [],
    }, NOW);
    const pack = await buildContextPack(ctx, { requirement_key: 'dom/req-a' });
    expect(pack.requirements.map(r => r.key).sort()).toEqual(['dom/req-a', 'dom/req-b']);
    expect(pack.rules.some(r => r.id === 'r-cccc')).toBe(false);
    expect(pack.selection_scope).toContain('deps 1 跳');
  });

  it('输入校验回显判据：缺输入 / 键不在基线 / draft 不参与', async () => {
    await expect(buildContextPack(ctx, {})).rejects.toThrow(/至少提供一个/);
    await seed();
    await expect(buildContextPack(ctx, { requirement_key: 'dom/nonexistent' })).rejects.toThrow(/不在基线/);
    await expect(buildContextPack(ctx, { requirement_key: 'dom/draft-x' })).rejects.toThrow(/draft/);
  });

  it('无基线拒绝并给出自纠路径', async () => {
    await expect(buildContextPack(ctx, { requirement_key: 'dom/req-a' })).rejects.toThrow(/无 GAP 基线/);
  });

  it('过期租约认领不入选', async () => {
    await seed();
    await ctx.claims.insertClaim({
      id: uid('01CLAIM'), executor: 't', requirement_keys: ['dom/req-a'], domain: 'build',
      baseline_commit: 'bbb2222',
      boundary: { fact_types: [{ type: 'code', scopes: ['src/'] }], read_only: [], escalation: [] },
      pre_authorization: null, isolation_mode: 'workspace', isolation_id: 'test', session_ref: null,
      status: 'active', lease_expires_at: '2020-01-01T00:00:00.000Z', heartbeat_at: '2020-01-01T00:00:00.000Z',
      created_at: NOW, released_at: null, revoked_reason: null,
    });
    const pack = await buildContextPack(ctx, { requirement_key: 'dom/req-a' });
    expect(pack.claims.length).toBe(0);
  });

  it('MCP 注册：context_pack 经目录注册，输出 camelCase 信封', async () => {
    await seed();
    type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>;
    const handlers: Record<string, Handler> = {};
    const fakeServer = {
      tool: (...args: unknown[]): void => { handlers[args[0] as string] = args[args.length - 1] as Handler; },
      registerTool: (...args: unknown[]): void => { handlers[args[0] as string] = args[args.length - 1] as Handler; },
    };
    registerTools(fakeServer as unknown as Parameters<typeof registerTools>[0], {
      mode: 'scoped', getContext: () => ctx, slug: 'smoke', getMetadata: () => ({}),
    });
    expect(handlers['context_pack']).toBeDefined();
    const res = await handlers['context_pack']({ requirement_key: 'dom/req-a' });
    const data = JSON.parse(res.content[0].text) as Record<string, unknown>;
    expect(data.nonExhaustive).toBe(true);
    expect(data.baselineCommit).toBe('bbb2222');
    expect(Array.isArray(data.rules)).toBe(true);
  });
});