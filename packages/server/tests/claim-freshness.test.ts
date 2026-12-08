import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTestDb } from '../../core/tests/helpers/test-db.js';
import { OperationContext } from '@sibeaver/core';
import {
  setBaseline, reportEvidence, listGaps, buildEvidenceScene, registerConstraintSet,
} from '../src/gap/engine.js';
import { buildContextPack } from '../src/operations/context-pack.js';
import { registerTools } from '../src/mcp/tools.js';
import { createHonoApp } from '../src/api/server.js';
import type { ProjectManager } from '../src/projects/manager.js';
import type { BomConstraint, BomSnapshot, EvidenceProvenance } from '@sibeaver/core';

const NOW = '2026-12-08T02:00:00.000Z';
const LATER = '2026-12-08T03:00:00.000Z';
const LATEST = '2026-12-08T04:00:00.000Z';
const SET_ID = 'cs-freshness';

const TEST_PROVENANCE: EvidenceProvenance = { executor_id: 'freshness-test', run_ref: 'test-run' };

const BOM: BomSnapshot = {
  commit: 'fff0000',
  requirements: [
    { key: 'dom/req-a', title: '需求A', rules: [{ id: 'r-aaaa', title: '认证生效' }] },
  ],
  draft_requirements: [],
};

// 验证证据 = test_result 类约束观测（测试实际执行）；code_pattern 观测不算验证批次
const VERIFY_CONSTRAINT: BomConstraint = {
  id: 'c1', title: '测试执行', dimension: 'quality', severity: 'critical', description: '',
  condition: { evidence_type: 'test_result', metric: 'test.exit_code', operator: 'eq', threshold: 0 },
  requirement_key: 'dom/req-a',
};
const PATTERN_CONSTRAINT: BomConstraint = {
  id: 'c2', title: '模式检查', dimension: 'quality', severity: 'medium', description: '',
  condition: { evidence_type: 'code_pattern', scope: 'src/', pattern: 'auth', operator: 'present' },
};

const VERIFY = { source_id: 'constraint:c1', payload: { value: 0 } };
const PATTERN = { source_id: 'constraint:c2', payload: { matched: 1, total: 1 } };
const tags = (hash: string) => ({
  rules: [{ id: 'r-aaaa', file: 'src/a.ts', hash }],
  complete: true,
});

describe('认领源新鲜度 r-ec7g（行属性，不是差距）', () => {
  let ctx: OperationContext;
  let close: () => Promise<void>;

  const report = async (items: Array<{ source_id: string; payload: unknown }>, now: string) =>
    reportEvidence(ctx, {
      items: items.map(item => ({ ...item, provenance: TEST_PROVENANCE })),
      constraint_set_id: SET_ID,
    }, now);

  const scene = async () => buildEvidenceScene(ctx, 'dom/req-a');

  beforeEach(async () => {
    const t = await createTestDb();
    ctx = new OperationContext(t.sql, 'default');
    close = t.close;
    await setBaseline(ctx, { commit: BOM.commit, requirements: BOM.requirements }, NOW);
    await registerConstraintSet(ctx, { id: SET_ID, items: [VERIFY_CONSTRAINT, PATTERN_CONSTRAINT] });
    // 首次上报：首次观测即基线化（不标 unverified），约束证据使账本无差距
    await report([{ source_id: 'sibom-tags', payload: tags('h1') }, VERIFY, PATTERN], NOW);
  });

  afterEach(async () => { await close(); });

  it('源指纹变化且批次无验证证据（code_pattern 不算）→ unverified，且不产生差距行', async () => {
    const before = await listGaps(ctx);
    const fpBefore = (await ctx.gap.getEvidence('sibom-tags'))?.fingerprint;

    await report([{ source_id: 'sibom-tags', payload: tags('h2') }, PATTERN], LATER);

    // 判据 1：证据指纹随内容变化，引擎感知（非 skip）
    const fpAfter = (await ctx.gap.getEvidence('sibom-tags'))?.fingerprint;
    expect(fpAfter).not.toBe(fpBefore);

    // 判据 3：账本标注 unverified，不自动视为完成；三型差距不受影响
    const files = (await scene()).files;
    expect(files).toHaveLength(1);
    expect(files[0].unverified).toBe(true);
    expect(files[0].unverified_since).toBe(LATER);
    const after = await listGaps(ctx);
    expect(after.summary).toEqual(before.summary);
    expect(after.gaps).toEqual(before.gaps);

    // 上下文装配锚点显式携带标注
    const pack = await buildContextPack(ctx, { requirement_key: 'dom/req-a' });
    expect(pack.anchors[0].unverified).toBe(true);
    expect(pack.anchors[0].unverified_since).toBe(LATER);
  });

  it('源变化发生在验证批次（test_result 观测）→ 不标 unverified', async () => {
    await report([{ source_id: 'sibom-tags', payload: tags('h2') }, VERIFY], LATER);
    const files = (await scene()).files;
    expect(files[0].unverified).toBe(false);
    expect(files[0].unverified_since).toBeNull();
  });

  it('仅验证批次清除：同指纹重复的 code_pattern 批次不清除', async () => {
    await report([{ source_id: 'sibom-tags', payload: tags('h2') }, PATTERN], LATER);
    expect((await scene()).files[0].unverified).toBe(true);

    await report([{ source_id: 'sibom-tags', payload: tags('h2') }, PATTERN], LATEST);
    expect((await scene()).files[0].unverified).toBe(true);

    await report([{ source_id: 'sibom-tags', payload: tags('h2') }, VERIFY], LATEST);
    expect((await scene()).files[0].unverified).toBe(false);
    expect((await scene()).files[0].unverified_since).toBeNull();
  });

  it('源内容回到已验证指纹 → 不依赖验证批次即清除（相对上次验证比较）', async () => {
    await report([{ source_id: 'sibom-tags', payload: tags('h2') }, PATTERN], LATER);
    expect((await scene()).files[0].unverified).toBe(true);

    await report([{ source_id: 'sibom-tags', payload: tags('h1') }, PATTERN], LATEST);
    expect((await scene()).files[0].unverified).toBe(false);
  });

  it('无指纹的旧载荷：不改变现有新鲜度状态', async () => {
    await report([{
      source_id: 'sibom-tags',
      payload: { rules: [{ id: 'r-aaaa', file: 'src/a.ts' }] },
    }], LATER);
    const rows = await ctx.gap.listClaimFreshness();
    expect(rows).toHaveLength(1);
    expect(rows[0].unverified_since).toBeNull();
    expect((await scene()).files[0].unverified).toBe(false);
  });

  it('仅完整快照剔除已移除认领；不完整清单不删状态', async () => {
    await report([{ source_id: 'sibom-tags', payload: { rules: [], complete: false } }], LATER);
    expect(await ctx.gap.listClaimFreshness()).toHaveLength(1);

    await report([{ source_id: 'sibom-tags', payload: { rules: [], complete: true } }], LATEST);
    expect(await ctx.gap.listClaimFreshness()).toEqual([]);
    expect((await scene()).files).toEqual([]);
  });

  it('驾驶舱视图汇总未验证认领（显式呈现，不混入 blockers）', async () => {
    await report([{ source_id: 'sibom-tags', payload: tags('h2') }, PATTERN], LATER);

    const registrations: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {};
    const fakeServer = {
      tool: (...args: unknown[]) => {
        registrations[String(args[0])] = args[args.length - 1] as (a: Record<string, unknown>) => Promise<unknown>;
      },
      registerTool: (...args: unknown[]) => {
        registrations[String(args[0])] = args[args.length - 1] as (a: Record<string, unknown>) => Promise<unknown>;
      },
    };
    registerTools(fakeServer as never, { mode: 'scoped', getContext: () => ctx, slug: 'smoke', getMetadata: () => ({}) });

    const res = await registrations['cockpit']({}) as { content: Array<{ text: string }> };
    const data = JSON.parse(res.content[0].text);
    expect(data.unverifiedClaims.count).toBe(1);
    expect(data.unverifiedClaims.items[0].ruleId).toBe('r-aaaa');
    expect(data.unverifiedClaims.items[0].unverifiedSince).toBe(LATER);
  });

  it('REST /cockpit 返回 camelCase 的 unverifiedClaims', async () => {
    await report([{ source_id: 'sibom-tags', payload: tags('h2') }, PATTERN], LATER);

    const fakeManager = { getContext: () => ctx } as unknown as ProjectManager;
    const app = createHonoApp(fakeManager);
    const res = await app.request('/default/api/v1/cockpit');
    expect(res.status).toBe(200);
    const data = await res.json() as {
      unverifiedClaims: Array<{ ruleId: string; file: string; unverifiedSince: string }>;
    };
    expect(data.unverifiedClaims).toHaveLength(1);
    expect(data.unverifiedClaims[0].ruleId).toBe('r-aaaa');
    expect(data.unverifiedClaims[0].file).toBe('src/a.ts');
    expect(data.unverifiedClaims[0].unverifiedSince).toBe(LATER);
  });
});
