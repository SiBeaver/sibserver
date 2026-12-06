import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestDb } from '../../core/tests/helpers/test-db.js';
import { SCHEMA_SQL } from '../../core/src/storage/db.js';
import { OperationContext } from '@sibeaver/core';
import {
  setBaseline, reportEvidence, reconcile, listGaps, listConstraintSets, buildEvidenceScene,
  fingerprint, signWaiversByCondition, registerConstraintSet,
} from '../src/gap/engine.js';
import { camelToSnake, snakeToCamel } from '../src/api/transforms.js';
import { createSiBeaverApp } from '../src/api/server.js';
import { registerTools } from '../src/mcp/tools.js';
import {
  BomBaselineInput, EvidenceReportInput,
  type BomConstraint, type BomSnapshot, type EvidenceProvenance,
} from '@sibeaver/core';

const NOW = '2026-07-28T02:00:00.000Z';
const LATER = '2026-07-28T03:00:00.000Z';
/** 既有上报测试的缺省归因（内部 snake_case）；显式 provenance 优先 */
const TEST_PROVENANCE: EvidenceProvenance = { executor_id: 'gap-test', run_ref: 'test-run' };

function schemaSqlSansVector(): string {
  return SCHEMA_SQL.split('\n').filter(l => !/^\s*CREATE EXTENSION/i.test(l)).join('\n');
}

function bomV1(): BomSnapshot {
  return {
    commit: 'aaa1111',
    requirements: [
      {
        key: 'dom/req-a',
        title: '需求A',
        rules: [
          { id: 'r-aaaa', title: '认证生效' },
          { id: 'r-bbbb', title: '日志完整' },
        ],
      },
      {
        key: 'dom/req-b',
        title: '需求B',
        rules: [{ id: 'r-cccc', title: '文档齐备' }],
      },
    ],
    draft_requirements: [],
  };
}

function constraintsV1(): BomConstraint[] {
  return [
    {
      id: 'c1',
      title: '认证中间件',
      dimension: 'security',
      severity: 'critical',
      description: '',
      condition: { evidence_type: 'code_pattern', scope: 'src/', pattern: 'auth', operator: 'present_in_all' },
      requirement_key: 'dom/req-a',
    },
  ];
}

describe('Gap 引擎三方对账', () => {
  let ctx: OperationContext;
  let close: () => Promise<void>;
  let dbSql: { unsafe: (query: string) => Promise<unknown> };
  let currentSetId: string | null;

  /** 注册约束集并设为当前对账版本（内容哈希作 id：内容变即新版本） */
  const registerSet = async (constraints: BomConstraint[]): Promise<string> => {
    const id = `cs-${fingerprint(constraints).slice(0, 12)}`;
    await registerConstraintSet(ctx, { id, items: constraints });
    currentSetId = id;
    return id;
  };

  /** 推进基线：只含 BOM；约束集独立注册并作为 changed-key 重算输入 */
  const baseline = async (
    bom: BomSnapshot, now: string, constraints: BomConstraint[] = constraintsV1(),
  ) => {
    await registerSet(constraints);
    return setBaseline(ctx, {
      commit: bom.commit,
      requirements: bom.requirements,
      draft_requirements: bom.draft_requirements,
      constraint_set_id: currentSetId ?? undefined,
    }, now);
  };

  const report = async (
    items: Array<Omit<EvidenceReportInput['items'][number], 'provenance'> & { provenance?: EvidenceProvenance }>,
    now: string,
  ) =>
    reportEvidence(ctx, {
      items: items.map(it => ({ ...it, provenance: it.provenance ?? TEST_PROVENANCE })),
      ...(currentSetId ? { constraint_set_id: currentSetId } : {}),
    }, now);

  const reconcileAll = async (now: string) =>
    reconcile(ctx, undefined, now, currentSetId ?? undefined);

  beforeEach(async () => {
    const t = await createTestDb();
    ctx = new OperationContext(t.sql, 'default');
    dbSql = t.sql as unknown as typeof dbSql;
    close = t.close;
    currentSetId = null;
  });

  afterEach(async () => { await close(); });

  it('未设基准时 reconcile 报错，listGaps 返回空账单', async () => {
    await expect(reconcile(ctx)).rejects.toThrow(/未设基准/);
    const ledger = await listGaps(ctx);
    expect(ledger.bom_commit).toBeNull();
    expect(ledger.gaps).toEqual([]);
  });

  it('约束集独立注册：注册与证据上报都不推进基线，基线只含 BOM', async () => {
    const r0 = await setBaseline(ctx, { commit: 'c1', requirements: [] }, NOW);
    expect(r0.changed_keys).toEqual([]);
    const baseline0 = await ctx.gap.getBaseline();
    expect(baseline0?.bom).not.toHaveProperty('constraints');
    const setId = await registerSet(constraintsV1());
    // 注册约束集不推进基线
    expect((await ctx.gap.getBaseline())?.bom_commit).toBe('c1');
    // 证据上报也不推进基线（r-vb2b）
    await report([{ source_id: 'constraint:c1', payload: { matched: 2, total: 5 } }], NOW);
    expect((await ctx.gap.getBaseline())?.bom_commit).toBe('c1');
    const ledger = await listGaps(ctx);
    expect(ledger.constraint_set_id).toBe(setId);
  });

  it('规则无人认领输出缺失型（固定 medium），约束无证据不误报违约', async () => {
    await baseline(bomV1(), NOW);
    const ledger = await listGaps(ctx);
    expect(ledger.bom_commit).toBe('aaa1111');
    expect(ledger.summary.violation).toBe(0);
    // 三条规则无人认领 + 约束 c1 无证据一条
    expect(ledger.summary.absence).toBe(4);
    const c1 = ledger.gaps.find(g => g.source_ref === 'c1');
    expect(c1?.kind).toBe('absence');
    expect(c1?.detail).toContain('no pattern evidence');
    expect(c1?.evidence_source).toBe('constraint:c1');
    const rAaaa = ledger.gaps.find(g => g.source_ref === 'r-aaaa');
    expect(rAaaa?.kind).toBe('absence');
    expect(rAaaa?.detail).toContain('@sibom');
    expect(rAaaa?.evidence_source).toBe('sibom-tags:r-aaaa');
    // 需求已无优先级：严重度固定 medium
    expect(rAaaa?.severity).toBe('medium');
  });

  it('证据违约输出 violation，附期望 vs 实际', async () => {
    await baseline(bomV1(), NOW);
    await report([{ source_id: 'constraint:c1', payload: { matched: 2, total: 5 } }], LATER);
    const ledger = await listGaps(ctx);
    const c1 = ledger.gaps.find(g => g.source_ref === 'c1');
    expect(c1?.kind).toBe('violation');
    expect(c1?.evidence_source).toBe('constraint:c1');
    expect(c1?.detail).toContain('期望');
    expect(c1?.detail).toContain('2/5');
    // 旧缺失行已被证据变化驱动消失
    expect(ledger.gaps.filter(g => g.source_ref === 'c1')).toHaveLength(1);
  });

  it('差距消失的唯一路径：证据满足条件（规则被认领）', async () => {
    await baseline(bomV1(), NOW);
    await report([
      { source_id: 'constraint:c1', payload: { matched: 5, total: 5 } },
      { source_id: 'sibom-tags', payload: { rules: [{ id: 'r-aaaa', file: 'src/a.ts' }, { id: 'r-bbbb', file: 'src/a.ts' }] } },
    ], LATER);
    const ledger = await listGaps(ctx);
    expect(ledger.gaps.find(g => g.source_ref === 'c1')).toBeUndefined();
    expect(ledger.gaps.find(g => g.source_ref === 'r-aaaa')).toBeUndefined();
    expect(ledger.gaps.find(g => g.source_ref === 'r-bbbb')).toBeUndefined();
    // req-b 的规则仍无人认领
    expect(ledger.gaps.find(g => g.source_ref === 'r-cccc')?.kind).toBe('absence');
    // 留痕：resolved 行仍在全量账本中
    const all = await ctx.gap.getAllRows();
    expect(all.filter(r => r.status === 'resolved').length).toBeGreaterThan(0);
  });

  it('需求过时检测：需求键失配可发现（约束 / sibs 节点 / 在办 witem / @sibom 悬空）', async () => {
    const bom = bomV1();
    const constraints = constraintsV1();
    constraints.push({
      id: 'c-gone',
      title: '孤儿约束',
      dimension: 'quality',
      severity: 'low',
      description: '',
      condition: { evidence_type: 'code_pattern', scope: 'x/', pattern: 'y', operator: 'present' },
      requirement_key: 'dom/gone',
    });
    await ctx.nodes.insert({
      id: 'req-node-1', type: 'requirement', title: '幽灵需求', description: '', status: 'proposed',
      tags: [], created_at: NOW, updated_at: NOW, metadata: {},
      priority: 'medium', source: 'specs-md', source_detail: 'dom/ghost', acceptance: null,
    });
    await ctx.nodes.insert({
      id: 'witem-1', type: 'witem', title: '在办单', description: '', status: 'active',
      tags: [], created_at: NOW, updated_at: NOW, metadata: {},
      horizon: 'short', success_criteria: [], priority: 'high',
    });
    await ctx.edges.insert({
      id: 'e1', source_id: 'witem-1', target_id: 'req-node-1', relation: 'fulfills',
      weight: null, annotation: null, created_at: NOW,
    });
    await baseline(bom, NOW, constraints);
    await report([
      { source_id: 'sibom-tags', payload: { rules: [{ id: 'r-zzzz', file: 'src/x.ts' }] } },
    ], LATER);
    const ledger = await listGaps(ctx);
    const stale = ledger.gaps.filter(g => g.kind === 'staleness');
    expect(stale.map(g => g.requirement_key).sort()).toEqual(['(global)', 'dom/ghost', 'dom/ghost', 'dom/gone'].sort());
    expect(stale.find(g => g.source_ref === 'c-gone')?.evidence_source).toBe('constraint:c-gone');
    expect(stale.find(g => g.source_ref === 'witem-1')?.evidence_source).toBe('witem:witem-1');
    const staleSibom = stale.find(g => g.source_ref === '@sibom:r-zzzz');
    expect(staleSibom).toBeTruthy();
    expect(staleSibom?.detail).toContain('src/x.ts');
    expect(staleSibom?.severity).toBe('medium');
  });

  it('已废弃 requirement 节点不报需求过时，活跃节点仍报', async () => {
    await ctx.nodes.insert({
      id: 'req-deprecated', type: 'requirement', title: '旧域需求', description: '', status: 'deprecated',
      tags: [], created_at: NOW, updated_at: NOW, metadata: {},
      priority: 'medium', source: 'vibespec', source_detail: 'old-domain/ghost', acceptance: null,
    });
    await ctx.nodes.insert({
      id: 'req-active', type: 'requirement', title: '失键需求', description: '', status: 'in_execution',
      tags: [], created_at: NOW, updated_at: NOW, metadata: {},
      priority: 'medium', source: 'vibespec', source_detail: 'dom/ghost', acceptance: null,
    });
    await baseline(bomV1(), NOW);
    const ledger = await listGaps(ctx);
    const stale = ledger.gaps.filter(g => g.kind === 'staleness' && g.source_ref === 'req-deprecated' || g.source_ref === 'req-active');
    expect(stale.find(g => g.source_ref === 'req-deprecated')).toBeUndefined();
    expect(stale.find(g => g.source_ref === 'req-active')).toBeTruthy();
  });

  it('witem 标注：创建在办 witem 后差距不消失，附在办标记', async () => {
    await ctx.nodes.insert({
      id: 'req-node-a', type: 'requirement', title: '需求A', description: '', status: 'in_execution',
      tags: [], created_at: NOW, updated_at: NOW, metadata: {},
      priority: 'high', source: 'specs-md', source_detail: 'dom/req-a', acceptance: null,
    });
    await ctx.nodes.insert({
      id: 'witem-a', type: 'witem', title: '弥合A', description: '', status: 'active',
      tags: [], created_at: NOW, updated_at: NOW, metadata: {},
      horizon: 'short', success_criteria: [], priority: 'high',
    });
    await ctx.edges.insert({
      id: 'e-a', source_id: 'witem-a', target_id: 'req-node-a', relation: 'fulfills',
      weight: null, annotation: null, created_at: NOW,
    });
    await baseline(bomV1(), NOW);
    const ledger = await listGaps(ctx);
    const reqAGaps = ledger.gaps.filter(g => g.requirement_key === 'dom/req-a');
    expect(reqAGaps.length).toBeGreaterThan(0);
    for (const g of reqAGaps) {
      expect(g.in_progress_witem).toEqual({ id: 'witem-a', title: '弥合A' });
    }
    const reqBGap = ledger.gaps.find(g => g.requirement_key === 'dom/req-b');
    expect(reqBGap?.in_progress_witem).toBeNull();
  });

  it('豁免：指纹不变静默标记，过期或指纹变化重新报', async () => {
    await baseline(bomV1(), NOW);
    let ledger = await listGaps(ctx);
    const c1 = ledger.gaps.find(g => g.source_ref === 'c1')!;
    await ctx.gap.upsertWaiver({
      fingerprint: fingerprint({ condition_fingerprint: c1.condition_fingerprint, evidence_source: c1.evidence_source }),
      reason: '第一期冻结', expires_at: null, created_at: NOW,
    });
    ledger = await listGaps(ctx);
    expect(ledger.gaps.find(g => g.source_ref === 'c1')?.waiver?.reason).toBe('第一期冻结');
    expect(ledger.summary.waived).toBe(1);

    // 过期豁免失效
    await ctx.gap.upsertWaiver({
      fingerprint: fingerprint({ condition_fingerprint: c1.condition_fingerprint, evidence_source: c1.evidence_source }),
      reason: '已过期', expires_at: '2020-01-01T00:00:00.000Z', created_at: NOW,
    });
    ledger = await listGaps(ctx);
    expect(ledger.gaps.find(g => g.source_ref === 'c1')?.waiver).toBeNull();

    // 重新签一份有效豁免，验证判定依据变化后失效
    await ctx.gap.upsertWaiver({
      fingerprint: fingerprint({ condition_fingerprint: c1.condition_fingerprint, evidence_source: c1.evidence_source }),
      reason: '重新豁免', expires_at: null, created_at: NOW,
    });

    // 约束判定变化 → 注册新约束集版本并全量重算 → 指纹变化 → 旧豁免不再命中（基线不动）
    const constraints2 = constraintsV1();
    (constraints2[0].condition as { pattern: string }).pattern = 'auth-v2';
    await registerSet(constraints2);
    await reconcileAll(LATER);
    ledger = await listGaps(ctx);
    const c1v2 = ledger.gaps.find(g => g.source_ref === 'c1')!;
    expect(c1v2.condition_fingerprint).not.toBe(c1.condition_fingerprint);
    expect(c1v2.waiver).toBeNull();
    expect((await ctx.gap.getBaseline())?.bom_commit).toBe('aaa1111');
  });

  it('增量重算：基准前移仅 rebase diff 涉及的需求键，旧行作废留痕', async () => {
    await baseline(bomV1(), NOW);
    const before = await ctx.gap.getOpenRows();
    const reqARowIds = before.filter(r => r.requirement_key === 'dom/req-a').map(r => r.id).sort();

    const bom2 = bomV1();
    bom2.commit = 'bbb2222';
    bom2.requirements[1].rules.push({ id: 'r-cccc2', title: '新增规则' });
    const result = await baseline(bom2, LATER);
    expect(result.changed_keys).toEqual(['dom/req-b']);
    expect(result.superseded).toBe(1);

    const after = await ctx.gap.getOpenRows();
    // req-a 的行未被触碰（同 id 同 detected_at）
    const reqARowsAfter = after.filter(r => r.requirement_key === 'dom/req-a');
    expect(reqARowsAfter.map(r => r.id).sort()).toEqual(reqARowIds);
    expect(reqARowsAfter.every(r => r.detected_at === NOW)).toBe(true);
    expect(reqARowsAfter.every(r => r.bom_commit === 'aaa1111')).toBe(true);
    // req-b 旧行作废留痕，新行锚新基准
    const all = await ctx.gap.getAllRows();
    expect(all.filter(r => r.requirement_key === 'dom/req-b' && r.status === 'superseded')).toHaveLength(1);
    const reqBOpen = after.filter(r => r.requirement_key === 'dom/req-b');
    expect(reqBOpen).toHaveLength(2);
    expect(reqBOpen.every(r => r.bom_commit === 'bbb2222')).toBe(true);
  });

  it('基线前移删除需求键时，旧差距作废且不再按新基线开账', async () => {
    const baseConstraint = constraintsV1()[0];
    const reqBConstraint = {
      ...baseConstraint,
      id: 'c2',
      title: 'B 约束',
      requirement_key: 'dom/req-b',
    };
    await baseline(bomV1(), NOW, [baseConstraint, reqBConstraint]);
    const before = await listGaps(ctx);
    expect(before.gaps.some(g => g.requirement_key === 'dom/req-b')).toBe(true);

    // 残留 requirement 节点：证明 excludeKeys 真正阻止 stale-node 重新开账
    await ctx.nodes.insert({
      id: 'req-b-node', type: 'requirement', title: '需求B', description: '',
      status: 'accepted', priority: 'medium', tags: [],
      created_at: NOW, updated_at: NOW, metadata: {},
      source: 'vibespec', source_detail: 'dom/req-b', acceptance: null,
    } as any);

    const bom2 = bomV1();
    bom2.commit = 'ccc3333';
    bom2.requirements = bom2.requirements.filter(r => r.key !== 'dom/req-b');
    const result = await baseline(bom2, LATER, [baseConstraint, reqBConstraint]);
    expect(result.changed_keys).toContain('dom/req-b');

    const after = await listGaps(ctx);
    const reqBGaps = after.gaps.filter(g => g.requirement_key === 'dom/req-b');
    // stale-node 被修剪；stale-constraint 保留并标 hygiene（r-gd3c / r-gl9i）
    expect(reqBGaps.some(g => g.evidence_source.startsWith('node:'))).toBe(false);
    expect(reqBGaps.find(g => g.evidence_source === 'constraint:c2')?.hygiene).toBe(true);
    const all = await ctx.gap.getAllRows();
    expect(all.filter(r => r.requirement_key === 'dom/req-b' && r.status === 'superseded').length).toBeGreaterThan(0);

    // 节点按 sync 语义 deprecated 后，全量对账仍不重开 stale-node；约束过时保留
    const node = await ctx.nodes.getById('req-b-node');
    await ctx.nodes.update({ ...node!, status: 'deprecated', updated_at: '2026-07-28T04:00:00.000Z' } as any);
    await reconcileAll('2026-07-28T04:00:00.000Z');
    const afterReconcile = await listGaps(ctx);
    expect(afterReconcile.gaps.some(g => g.requirement_key === 'dom/req-b' && g.evidence_source.startsWith('node:'))).toBe(false);
    expect(afterReconcile.gaps.some(g => g.requirement_key === 'dom/req-b' && g.evidence_source === 'constraint:c2')).toBe(true);
  });

  it('global 差距标记为 hygiene，并计入摘要', async () => {
    const globalConstraint = {
      ...constraintsV1()[0],
      id: 'g1',
      title: '全局约束',
      requirement_key: undefined,
    };
    await baseline(bomV1(), NOW, [globalConstraint]);
    const ledger = await listGaps(ctx);
    const globalGap = ledger.gaps.find(gap => gap.requirement_key === '(global)');
    expect(globalGap).toBeDefined();
    expect(globalGap?.hygiene).toBe(true);
    expect(ledger.summary.hygiene).toBeGreaterThan(0);
  });

  it('证据指纹不变不重算（skipped），变化才触发', async () => {
    await baseline(bomV1(), NOW);
    const r1 = await report([{ source_id: 'constraint:c1', payload: { matched: 2, total: 5 } }], LATER);
    expect(r1.accepted).toBe(1);
    const r2 = await report([{ source_id: 'constraint:c1', payload: { matched: 2, total: 5 } }], LATER);
    expect(r2.accepted).toBe(0);
    expect(r2.skipped).toBe(1);
    expect(r2.inserted + r2.refreshed + r2.resolved).toBe(0);
  });

  it('gap 账本派生性：全量对账幂等，可由基准 + 证据集完全重建', async () => {
    await baseline(bomV1(), NOW);
    await report([{ source_id: 'constraint:c1', payload: { matched: 2, total: 5 } }], LATER);
    const first = await ctx.gap.getOpenRows();
    const again = await reconcileAll(LATER);
    expect(again.inserted).toBe(0);
    expect(again.resolved).toBe(0);
    expect(again.refreshed).toBe(0);
    const second = await ctx.gap.getOpenRows();
    expect(second.map(r => r.id).sort()).toEqual(first.map(r => r.id).sort());
  });

  it('账单证据年龄：有证据行带 evidence_reported_at，无证据行为 null', async () => {
    await baseline(bomV1(), NOW);
    await report([{ source_id: 'constraint:c1', payload: { matched: 2, total: 5 }, reported_at: LATER }], LATER);
    let ledger = await listGaps(ctx);
    expect(ledger.gaps.find(g => g.source_ref === 'c1')?.evidence_reported_at).toBe(LATER);
    // sibom-tags 未上报 → 规则行无证据 → null
    expect(ledger.gaps.find(g => g.source_ref === 'r-aaaa')?.evidence_reported_at).toBeNull();

    // 上报 sibom-tags 后未认领规则行带证据年龄（认领证据的时点）
    await report([{ source_id: 'sibom-tags', payload: { rules: [{ id: 'r-aaaa', file: 'src/a.ts' }] }, reported_at: LATER }], LATER);
    ledger = await listGaps(ctx);
    expect(ledger.gaps.find(g => g.source_ref === 'r-cccc')?.evidence_reported_at).toBe(LATER);
  });

  it('已退役 bom-tags 证据不参与对账，也不进入对照视图', async () => {
    await baseline(bomV1(), NOW);
    await report([
      { source_id: 'bom-tags', payload: { tags: [{ key: 'dom/gone', file: 'src/a.ts' }] } },
      { source_id: 'sibom-tags', payload: { rules: [] } },
    ], LATER);

    const ledger = await listGaps(ctx);
    expect(ledger.gaps.find(g => g.evidence_source.startsWith('@bom:'))).toBeUndefined();
    const scene = await buildEvidenceScene(ctx, 'dom/gone');
    expect(scene.files).toEqual([]);
  });

  it('对照视图证据聚合：files / runs / sibs_nodes 按需求键过滤', async () => {
    await ctx.nodes.insert({
      id: 'req-node-a', type: 'requirement', title: '需求A', description: '', status: 'in_execution',
      tags: [], created_at: NOW, updated_at: NOW, metadata: {},
      priority: 'high', source: 'specs-md', source_detail: 'dom/req-a', acceptance: null,
    });
    await ctx.nodes.insert({
      id: 'dec-1', type: 'decision', title: '技术选型', description: '', status: 'accepted',
      tags: [], created_at: NOW, updated_at: NOW, metadata: {},
      context: '', rationale: '', alternatives_considered: [], consequences: [],
    });
    await ctx.edges.insert({
      id: 'e-d1', source_id: 'dec-1', target_id: 'req-node-a', relation: 'addresses',
      weight: null, annotation: null, created_at: NOW,
    });
    await baseline(bomV1(), NOW);
    await report([
      { source_id: 'constraint:c1', payload: { matched: 5, total: 5 }, reported_at: LATER },
      { source_id: 'sibom-tags', payload: { rules: [
        { id: 'r-aaaa', file: 'src/a.ts' },
        { id: 'r-bbbb', file: 'src/a2.ts' },
        { id: 'r-cccc', file: 'src/b.ts' },
      ] } },
    ], LATER);

    const scene = await buildEvidenceScene(ctx, 'dom/req-a');
    expect(scene.requirement_key).toBe('dom/req-a');
    expect(scene.files.map(f => f.path).sort()).toEqual(['src/a.ts', 'src/a2.ts']);
    expect(scene.files[0].sibom_tag).toBe('@sibom r-aaaa');
    // runs：仅约束 c1（pass），验收项证据已退役
    expect(scene.runs).toHaveLength(1);
    expect(scene.runs[0].result).toBe('pass');
    expect(scene.runs[0].reported_at).toBe(LATER);
    // sibs_nodes：需求节点 + 相邻 decision
    expect(scene.sibs_nodes.map(n => n.id).sort()).toEqual(['dec-1', 'req-node-a']);

    // 无任何证据的键 → 空结构不报错
    const empty = await buildEvidenceScene(ctx, 'dom/nothing');
    expect(empty.files).toEqual([]);
    expect(empty.runs).toEqual([]);
    expect(empty.sibs_nodes).toEqual([]);
  });

  // ── r-gl3c：身份三元组 ────────────────────────────────────

  it('r-gl3c：同一差距重复 reconcile 落回同一行，不重复开账', async () => {
    await baseline(bomV1(), NOW);
    await report([{ source_id: 'constraint:c1', payload: { matched:2, total: 5 } }], LATER);
    const first = await ctx.gap.getOpenRows();
    const again = await reconcileAll(LATER);
    expect(again.inserted).toBe(0);
    const second = await ctx.gap.getOpenRows();
    expect(second).toHaveLength(first.length);
    expect(second.map(r => r.id).sort()).toEqual(first.map(r => r.id).sort());
  });

  it('r-gl3c：不同证据源同 kind 同 key 各自成行', async () => {
    const bom = bomV1();
    const constraints = constraintsV1();
    constraints.push({
      id: 'c2',
      title: '第二约束',
      dimension: 'quality',
      severity: 'medium',
      description: '',
      condition: { evidence_type: 'code_pattern', scope: 'y/', pattern: 'z', operator: 'present' },
      requirement_key: 'dom/req-a',
    });
    await baseline(bom, NOW, constraints);
    const rows = await ctx.gap.getOpenRows();
    const c1 = rows.find(r => r.source_ref === 'c1');
    const c2 = rows.find(r => r.source_ref === 'c2');
    expect(c1?.kind).toBe('absence');
    expect(c2?.kind).toBe('absence');
    expect(c1?.evidence_source).toBe('constraint:c1');
    expect(c2?.evidence_source).toBe('constraint:c2');
    expect(c1?.id).not.toBe(c2?.id);
  });

  // ── r-gd7g：豁免与差距绑定 ────────────────────────────────

  it('r-gd7g：证据源变化 → 豁免指纹变 → 该行重新提醒', async () => {
    const bom = bomV1();
    const constraints = constraintsV1();
    constraints.push({
      id: 'c2',
      title: '第二约束',
      dimension: 'quality',
      severity: 'medium',
      description: '',
      condition: { evidence_type: 'code_pattern', scope: 'y/', pattern: 'z', operator: 'present' },
      requirement_key: 'dom/req-a',
    });
    await baseline(bom, NOW, constraints);
    let ledger = await listGaps(ctx);
    const c1 = ledger.gaps.find(g => g.source_ref === 'c1')!;
    const c2 = ledger.gaps.find(g => g.source_ref === 'c2')!;
    // 对两行（同 key 同 kind 不同证据源）签豁免：按 condition_fingerprint 反查只命中各自的 evidence_source 键
    await signWaiversByCondition(ctx, c1.condition_fingerprint, '冻结 c1', null);
    await signWaiversByCondition(ctx, c2.condition_fingerprint, '冻结 c2', null);
    ledger = await listGaps(ctx);
    expect(ledger.gaps.find(g => g.source_ref === 'c1')?.waiver?.reason).toBe('冻结 c1');
    expect(ledger.gaps.find(g => g.source_ref === 'c2')?.waiver?.reason).toBe('冻结 c2');

    // c1 证据源不变但 condition 变化（约束判定变化）→ 新约束集版本 + 全量重算 → 指纹变 → 豁免失效
    const constraints2 = constraintsV1();
    constraints2.push(constraints[1]);
    (constraints2[0].condition as { pattern: string }).pattern = 'auth-v3';
    await registerSet(constraints2);
    await reconcileAll(LATER);
    ledger = await listGaps(ctx);
    const c1v2 = ledger.gaps.find(g => g.source_ref === 'c1')!;
    expect(c1v2.condition_fingerprint).not.toBe(c1.condition_fingerprint);
    expect(c1v2.waiver).toBeNull();
    // 约束集版本变化：判定依据含集合哈希，全部约束行豁免统一失效（spec · GapRow.conditionFingerprint）
    expect(ledger.gaps.find(g => g.source_ref === 'c2')?.waiver).toBeNull();
  });

  it('r-gd7g：直接构造不同 evidence_source 的差距行 → 旧豁免不命中', async () => {
    await baseline(bomV1(), NOW);
    const ledger = await listGaps(ctx);
    const c1 = ledger.gaps.find(g => g.source_ref === 'c1')!;
    await signWaiversByCondition(ctx, c1.condition_fingerprint, '冻结', null);
    // 同 condition_fingerprint 但不同 evidence_source 的行（构造）→ 豁免键不同 → waiver null
    await ctx.gap.insertRow({
      id: 'manual-row-1', requirement_key: 'dom/req-a', kind: 'absence',
      title: '构造行', detail: 'x', severity: 'medium', source_ref: 'c1',
      evidence_source: 'constraint:c-other',
      bom_commit: 'aaa1111', constraint_set_id: null, constraint_set_hash: null,
      condition_fingerprint: c1.condition_fingerprint,
      evidence_fingerprint: null, status: 'open', detected_at: NOW,
      resolved_at: null, superseded_at: null,
    });
    const ledger2 = await listGaps(ctx);
    expect(ledger2.gaps.find(g => g.source_ref === 'c1' && g.evidence_source === 'constraint:c1')?.waiver?.reason).toBe('冻结');
    expect(ledger2.gaps.find(g => g.id === 'manual-row-1')?.waiver).toBeNull();
  });

  // ── r-gl5e：增量演化 ──────────────────────────────────────

  it('r-gl5e：只报 constraint:c1 证据 → 其他键差距行 unaffected，无全量刷新副作用', async () => {
    await baseline(bomV1(), NOW);
    const before = await ctx.gap.getOpenRows();
    const reqBIds = before.filter(r => r.requirement_key === 'dom/req-b').map(r => r.id).sort();
    const r = await report([{ source_id: 'constraint:c1', payload: { matched: 2, total: 5 } }], LATER);
    // 只重算 constraint:c1 命中键：c1 缺失→违约（resolved 1 + inserted 1）；规则认领行不在范围（unchanged 0）
    expect(r.resolved).toBe(1);
    expect(r.inserted).toBe(1);
    expect(r.refreshed).toBe(0);
    expect(r.unchanged).toBe(0);
    // dom/req-b 行完全未动
    const after = await ctx.gap.getOpenRows();
    const reqBAfter = after.filter(r => r.requirement_key === 'dom/req-b');
    expect(reqBAfter.map(r => r.id).sort()).toEqual(reqBIds);
    expect(reqBAfter.every(r => r.detected_at === NOW)).toBe(true);
  });

  it('r-gl5e：仅 sibom-tags 证据变化 → 重算全部规则认领，约束行不动', async () => {
    await baseline(bomV1(), NOW);
    const before = await ctx.gap.getOpenRows();
    const c1Row = before.find(r => r.source_ref === 'c1')!;
    const r = await report([{ source_id: 'sibom-tags', payload: { rules: [{ id: 'r-aaaa', file: 'src/a.ts' }] } }], LATER);
    // r-aaaa 认领后缺失行 resolved；r-bbbb/r-cccc 仍在；c1 不在重算范围，行完全未动
    expect(r.resolved).toBe(1);
    expect(r.inserted).toBe(0);
    const after = await ctx.gap.getOpenRows();
    expect(after.find(x => x.source_ref === 'r-aaaa')).toBeUndefined();
    expect(after.find(x => x.source_ref === 'r-bbbb')?.kind).toBe('absence');
    const c1After = after.find(x => x.source_ref === 'c1')!;
    expect(c1After.id).toBe(c1Row.id);
    expect(c1After.detected_at).toBe(NOW);
  });

  // ── r-el3c：证据按契约版本组织 ────────────────────────────

  it('r-el3c：上报证据带 baseline_commit → 历史留痕可见两条（含旧版）', async () => {
    await baseline(bomV1(), NOW);
    await report([{ source_id: 'constraint:c1', payload: { matched: 2, total: 5 }, baseline_commit: 'aaa1111' }], LATER);
    const bom2 = bomV1();
    bom2.commit = 'bbb2222';
    await baseline(bom2, LATER);
    await report([{ source_id: 'constraint:c1', payload: { matched: 1, total: 5 }, baseline_commit: 'bbb2222' }], LATER);
    const history = await ctx.gap.getEvidenceHistory('constraint:c1');
    expect(history).toHaveLength(2);
    // 倒序：最新在前
    expect(history[0].baseline_commit).toBe('bbb2222');
    expect(history[1].baseline_commit).toBe('aaa1111');
    expect(history[1].payload).toEqual({ matched: 2, total: 5 });
  });

  // ── r-vb4d：sibserver 持有基线指针，分区合并 ──────────────

  it('r-vb4d：同 commit 分区合并幂等；约束集注册不推进基线；commit 前移只 rebase 变更键', async () => {
    const r0 = await baseline(bomV1(), NOW);
    expect(r0.superseded).toBe(0);

    // 同 commit 只报 requirements 分区 → 幂等合并，无变化
    const r1 = await setBaseline(ctx, { commit: 'aaa1111', requirements: bomV1().requirements }, LATER);
    expect(r1.changed_keys).toEqual([]);
    expect(r1.superseded).toBe(0);
    expect(r1.inserted).toBe(0);
    const countAfterFirst = (await ctx.gap.getAllRows()).length;

    const r2 = await setBaseline(ctx, { commit: 'aaa1111', requirements: bomV1().requirements }, LATER);
    expect(r2.inserted).toBe(0);
    expect(r2.superseded).toBe(0);
    expect((await ctx.gap.getAllRows()).length).toBe(countAfterFirst);

    // 新约束集版本注册 + 重算 → 基线指针不动、旧行不 supersede（覆盖刷新而已）
    const newConstraints = constraintsV1();
    (newConstraints[0].condition as { pattern: string }).pattern = 'auth-v9';
    const setId2 = await registerSet(newConstraints);
    const rr = await reconcileAll(LATER);
    expect(rr.constraint_set_id).toBe(setId2);
    expect((await ctx.gap.getBaseline())?.bom_commit).toBe('aaa1111');
    expect((await ctx.gap.getAllRows()).filter(r => r.status === 'superseded')).toHaveLength(0);

    // commit 前移、requirements 沿用旧值 → 指针前移，但无变更键即无 supersede
    const r3 = await setBaseline(ctx, { commit: 'ccc3333', constraint_set_id: setId2 }, LATER);
    expect(r3.changed_keys).toEqual([]);
    expect(r3.superseded).toBe(0);
    expect((await ctx.gap.getBaseline())?.bom_commit).toBe('ccc3333');
  });

  // ── r-vb6f：账本可由基线与证据重建 ────────────────────────

  it('r-vb6f：清空差距账本后由基线 + 约束集 + 证据重建，账本身份一致', async () => {
    await baseline(bomV1(), NOW);
    await report([
      { source_id: 'constraint:c1', payload: { matched: 2, total: 5 } },
      { source_id: 'sibom-tags', payload: { rules: [{ id: 'r-aaaa', file: 'src/a.ts' }] } },
    ], LATER);
    const identityOfRow = (r: { requirement_key: string; kind: string; evidence_source: string; condition_fingerprint: string }) =>
      `${r.requirement_key}|${r.kind}|${r.evidence_source}|${r.condition_fingerprint}`;
    const before = (await ctx.gap.getOpenRows()).map(identityOfRow).sort();
    expect(before.length).toBeGreaterThan(0);

    await dbSql.unsafe('DELETE FROM gap_rows');
    expect(await ctx.gap.getOpenRows()).toEqual([]);

    // 清空后重建：不重新上报证据，只由 基线 + 当前约束集 + 已存证据 重算
    const rebuilt = await reconcileAll(LATER);
    expect(rebuilt.inserted).toBe(before.length);
    const after = (await ctx.gap.getOpenRows()).map(identityOfRow).sort();
    expect(after).toEqual(before);
    expect(rebuilt.constraint_set_id).not.toBeNull();
  });

  // ── r-vb5e：draft 身份投影不产生假差距 ────────────────────

  it('r-vb5e：draft 键保留身份投影但不参与对账（无缺失、无 staleness）', async () => {    const bom = bomV1();
    bom.draft_requirements = [{ key: 'dom/draft', title: '草案需求', rules: [{ id: 'r-dddd', title: '草案规则' }] }];
    await ctx.nodes.insert({
      id: 'req-draft', type: 'requirement', title: '草案需求', description: '', status: 'proposed',
      tags: [], created_at: NOW, updated_at: NOW, metadata: {},
      priority: 'medium', source: 'vibespec', source_detail: 'dom/draft', acceptance: null,
    });
    const constraints = constraintsV1();
    constraints.push({
      id: 'c-draft',
      title: '草案约束',
      dimension: 'quality',
      severity: 'medium',
      description: '',
      condition: { evidence_type: 'code_pattern', scope: 'src/d/', pattern: 'x', operator: 'present' },
      requirement_key: 'dom/draft',
    });
    await baseline(bom, NOW, constraints);
    const ledger = await listGaps(ctx);
    expect(ledger.gaps.filter(g => g.requirement_key === 'dom/draft')).toEqual([]);
    expect(ledger.gaps.find(g => g.source_ref === 'r-dddd')).toBeUndefined();
    expect(ledger.gaps.find(g => g.source_ref === 'c-draft')).toBeUndefined();
    // draft 规则若被代码认领也不算悬空
    await report([{ source_id: 'sibom-tags', payload: { rules: [{ id: 'r-dddd', file: 'src/d.ts' }] } }], LATER);
    const ledger2 = await listGaps(ctx);
    expect(ledger2.gaps.find(g => g.source_ref === '@sibom:r-dddd')).toBeUndefined();
  });

  it('r-gl9i：draft 键删除进入 changed_keys，旧行随基线迁移作废', async () => {
    const bom = bomV1();
    bom.draft_requirements = [{ key: 'dom/draft', title: '草案需求', rules: [{ id: 'r-dddd', title: '草案规则' }] }];
    await baseline(bom, NOW);

    const bom2 = bomV1();
    bom2.commit = 'bbb2222';
    const result = await baseline(bom2, LATER);
    expect(result.changed_keys).toContain('dom/draft');
  });

  // ── r-vb7g：判据摘要变化进入探测 ──────────────────────────

  it('r-vb7g：规则标题不变而判据摘要变化 → 基线前移产出增量差距', async () => {
    const bom1 = bomV1();
    bom1.requirements[0].rules[0] = { id: 'r-aaaa', title: '认证生效', digest: 'd1' };
    await baseline(bom1, NOW);
    const beforeRows = (await ctx.gap.getOpenRows()).filter(r => r.requirement_key === 'dom/req-a').length;

    const bom2 = bomV1();
    bom2.commit = 'bbb2222';
    bom2.requirements[0].rules[0] = { id: 'r-aaaa', title: '认证生效', digest: 'd2' };
    const r = await baseline(bom2, LATER);
    expect(r.changed_keys).toEqual(['dom/req-a']);
    expect(r.superseded).toBe(beforeRows);
    const open = (await ctx.gap.getOpenRows()).filter(x => x.requirement_key === 'dom/req-a');
    expect(open.length).toBe(beforeRows);
    expect(open.every(x => x.bom_commit === 'bbb2222')).toBe(true);
  });

  // ── r-vb2b：证据上报不推进基线 ────────────────────────────

  it('r-vb2b：证据上报不推进基线；约束证据缺约束集版本被拒', async () => {
    await baseline(bomV1(), NOW);
    await expect(reportEvidence(ctx, {
      items: [{ source_id: 'constraint:c1', payload: { matched: 2, total: 5 }, provenance: TEST_PROVENANCE }],
    }, LATER)).rejects.toThrow(/constraint_set_id/);
    // 无约束证据的上报同样不推进基线
    await report([{ source_id: 'sibom-tags', payload: { rules: [] } }], LATER);
    expect((await ctx.gap.getBaseline())?.bom_commit).toBe('aaa1111');
  });

  it('约束集：按规格 items 注册、同 id 异内容拒绝、同内容幂等', async () => {
    const set = await registerConstraintSet(ctx, { id: 'cs-a', items: constraintsV1() });
    expect(set.item_count).toBe(1);
    expect(set.items).toHaveLength(1);
    const again = await registerConstraintSet(ctx, { id: 'cs-a', items: constraintsV1() });
    expect(again.hash).toBe(set.hash);
    const changed = constraintsV1();
    (changed[0].condition as { pattern: string }).pattern = 'auth-x';
    await expect(registerConstraintSet(ctx, { id: 'cs-a', items: changed })).rejects.toThrow(/不可变/);
  });

  it('规格 camelCase 基线载荷规范化：constraintSetId / draftRequirements 生效', () => {
    const parsed = BomBaselineInput.parse(camelToSnake({
      commit: 'c1',
      requirements: [],
      draftRequirements: [{ key: 'dom/draft', title: '草案', rules: [] }],
      constraintSetId: 'cs-1',
    }));
    expect(parsed.constraint_set_id).toBe('cs-1');
    expect(parsed.draft_requirements).toHaveLength(1);
  });

  it('约束集换版：行上旧集合的约束行全量重判，删除的约束行 resolve', async () => {
    const constraints = constraintsV1();
    constraints.push({
      id: 'c2',
      title: '第二约束',
      dimension: 'quality',
      severity: 'medium',
      description: '',
      condition: { evidence_type: 'code_pattern', scope: 'y/', pattern: 'z', operator: 'present' },
      requirement_key: 'dom/req-a',
    });
    await baseline(bomV1(), NOW, constraints);
    expect((await ctx.gap.getOpenRows()).find(r => r.source_ref === 'c2')).toBeTruthy();

    // 新版本删除 c2：c2 旧行不在新集合的期望内 → resolve；c1 行刷新到新集合版本
    await registerSet([constraints[0]]);
    await reconcileAll(LATER);
    const open = await ctx.gap.getOpenRows();
    expect(open.find(r => r.source_ref === 'c2')).toBeUndefined();
    expect(open.find(r => r.source_ref === 'c1')?.constraint_set_id).toBe(currentSetId);
  });

  it('基线推进不带约束集：账本视图版本按规格记 null，已注册集不丢失', async () => {
    await baseline(bomV1(), NOW);
    const before = await listGaps(ctx);
    expect(before.constraint_set_id).toBe(currentSetId);

    const bom2 = bomV1();
    bom2.commit = 'bbb2222';
    bom2.requirements[1].rules.push({ id: 'r-cccc2', title: '新增规则' });
    await setBaseline(ctx, { commit: 'bbb2222', requirements: bom2.requirements });

    const after = await listGaps(ctx);
    expect((await ctx.gap.getBaseline())?.bom_commit).toBe('bbb2222');
    // 规格：账本视图版本 = 最后一次对账所用版本（空集 → null）；已注册集仍在库中
    expect(after.constraint_set_id).toBeNull();
    expect((await listConstraintSets(ctx)).length).toBeGreaterThan(0);
  });

  it('r-vb6f：清空重建涵盖图谱派生的 staleness 行', async () => {
    await ctx.nodes.insert({
      id: 'req-ghost', type: 'requirement', title: '幽灵需求', description: '', status: 'in_execution',
      tags: [], created_at: NOW, updated_at: NOW, metadata: {},
      priority: 'medium', source: 'vibespec', source_detail: 'dom/ghost', acceptance: null,
    });
    await baseline(bomV1(), NOW);
    const identity = (r: { requirement_key: string; kind: string; evidence_source: string }) =>
      `${r.requirement_key}|${r.kind}|${r.evidence_source}`;
    const before = (await ctx.gap.getOpenRows()).map(identity).sort();
    expect(before.some(x => x.includes('dom/ghost'))).toBe(true);

    await dbSql.unsafe('DELETE FROM gap_rows');
    await reconcileAll(LATER);
    expect((await ctx.gap.getOpenRows()).map(identity).sort()).toEqual(before);
  });

  // ── r-ec1a / r-re2b / r-ec5e / r-ec6f：证据来源归因 provenance ──

  it('r-ec1a：缺 provenance 的证据上报被拒（迁移强制）', () => {
    const parsed = EvidenceReportInput.safeParse({
      items: [{ source_id: 'constraint:c1', payload: { matched: 2, total: 5 } }],
    });
    expect(parsed.success).toBe(false);
    // HTTP 白名单对旧上报方产出 provenance: undefined，同样被必填校验拒
    const viaHttp = EvidenceReportInput.safeParse({
      items: [{ source_id: 'constraint:c1', payload: { matched: 2, total: 5 }, provenance: camelToSnake(undefined) }],
    });
    expect(viaHttp.success).toBe(false);
  });

  it('r-re2b：claim_id 可选——仅 executor_id + run_ref 通过校验', () => {
    const parsed = EvidenceReportInput.safeParse({
      items: [{ source_id: 'sibom-tags', payload: { rules: [] }, provenance: { executor_id: 'inspector', run_ref: 'run-9' } }],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.items[0].provenance.claim_id).toBeUndefined();
      expect(parsed.data.items[0].provenance.executor_id).toBe('inspector');
    }
  });

  it('r-ec6f：provenance 存储后经 getEvidenceHistory 读回（内部 snake_case，出口 camelCase）', async () => {
    await baseline(bomV1(), NOW);
    const prov: EvidenceProvenance = {
      executor_id: 'gap-test', run_ref: 'run-1', claim_id: 'claim-1',
      service: 'sibs', host: 'h1', observed_at: LATER,
    };
    await report([{ source_id: 'constraint:c1', payload: { matched: 2, total: 5 }, provenance: prov }], LATER);
    const history = await ctx.gap.getEvidenceHistory('constraint:c1');
    expect(history).toHaveLength(1);
    expect(history[0].provenance).toEqual(prov);
    // 出口经 snakeToCamel → camelCase（与 spec EvidenceLogRecord 输出一致）
    const apiRow = snakeToCamel(history[0]) as { provenance: Record<string, unknown> };
    expect(apiRow.provenance).toEqual({
      executorId: 'gap-test', runRef: 'run-1', claimId: 'claim-1',
      service: 'sibs', host: 'h1', observedAt: LATER,
    });
  });

  it('r-ec5e：同 payload 不同 provenance → 指纹相同 → 跳过（不刷新归因/留痕）', async () => {
    await baseline(bomV1(), NOW);
    const r1 = await report([{ source_id: 'constraint:c1', payload: { matched: 2, total: 5 }, provenance: { executor_id: 'e1', run_ref: 'run-1' } }], LATER);
    expect(r1.accepted).toBe(1);
    const r2 = await report([{ source_id: 'constraint:c1', payload: { matched: 2, total: 5 }, provenance: { executor_id: 'e2', run_ref: 'run-2' } }], LATER);
    expect(r2.accepted).toBe(0);
    expect(r2.skipped).toBe(1);
    // 首次观测的归因 stands：留痕只有一条，provenance 仍是 e1/run-1
    const history = await ctx.gap.getEvidenceHistory('constraint:c1');
    expect(history).toHaveLength(1);
    expect(history[0].provenance).toEqual({ executor_id: 'e1', run_ref: 'run-1' });
  });

  it('迁移：旧行 provenance 为 NULL 时读回 null 不报错', async () => {
    await baseline(bomV1(), NOW);
    await report([{ source_id: 'constraint:c1', payload: { matched: 2, total: 5 } }], LATER);
    // 模拟本版本前上报的旧行：provenance 列为 SQL NULL
    await dbSql.unsafe("UPDATE gap_evidence SET provenance = NULL WHERE source_id = 'constraint:c1'");
    await dbSql.unsafe("UPDATE gap_evidence_log SET provenance = NULL WHERE source_id = 'constraint:c1'");
    const ev = await ctx.gap.getEvidence('constraint:c1');
    expect(ev?.provenance).toBeNull();
    const history = await ctx.gap.getEvidenceHistory('constraint:c1');
    expect(history[0].provenance).toBeNull();
  });

  // ── 迁移幂等 ──────────────────────────────────────────────

  it('迁移幂等：SCHEMA_SQL 连跑两次不报错', async () => {
    const t = await createTestDb();
    try {
      // 不抛错即幂等（createTestDb 已跑过一次，这里再显式跑两次）
      await t.sql.unsafe(schemaSqlSansVector());
      await t.sql.unsafe(schemaSqlSansVector());
    } finally {
      await t.close();
    }
  });
});

describe('r-gd6f 退役：判定只有一处', () => {
  it('POST /constraints/evaluate 404，GET /requirements/:id/gap 404', async () => {
    const { app } = createSiBeaverApp();
    const res1 = await app.request('/default/api/v1/constraints/evaluate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ constraints: [], evidence: {} }),
    });
    expect(res1.status).toBe(404);
    const res2 = await app.request('/default/api/v1/requirements/any-id/gap', { method: 'GET' });
    expect(res2.status).toBe(404);
  });

  it('MCP：evaluate_constraint 已移除，evaluate_gap 无 requirement_id 参数、无 acceptance_gaps', async () => {
    const t = await createTestDb();
    try {
      const ctx = new OperationContext(t.sql, 'default');
      const registrations: Record<string, (args: any) => Promise<unknown>> = {};
      const fakeServer: any = {
        tool: (...args: unknown[]) => {
          registrations[String(args[0])] = args[args.length - 1] as (a: any) => Promise<unknown>;
        },
        registerTool: (...args: unknown[]) => {
          registrations[String(args[0])] = args[args.length - 1] as (a: any) => Promise<unknown>;
        },
      };
      registerTools(fakeServer, { mode: 'scoped', getContext: () => ctx, slug: 'smoke', getMetadata: () => ({}) });
      expect(registrations).not.toHaveProperty('evaluate_constraint');
      expect(registrations).toHaveProperty('evaluate_gap');
      const res = await registrations['evaluate_gap']({ requirement_id: 'x' }) as { content: Array<{ text: string }> };
      const data = JSON.parse(res.content[0].text);
      expect(data).toHaveProperty('bomCommit');
      expect(data).toHaveProperty('gaps');
      expect(data).toHaveProperty('summary');
      expect(data).not.toHaveProperty('acceptanceGaps');
    } finally {
      await t.close();
    }
  });
});
