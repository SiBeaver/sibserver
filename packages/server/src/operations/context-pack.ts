/**
 * 上下文装配（r-cx1a–r-cx4d）——任务级上下文指针单次拉取。
 * 只回指针（ID/标题/状态/选择依据），不回正文；
 * 选择机制：图遍历为主（需求键子树 + deps 闭包 + ≤2 跳图边），全文检索只做任务描述入口。
 */
import { fullTextSearch, type OperationContext, type CognitiveNode, type RequirementNode } from '@sibeaver/core';
import { listGaps } from '../gap/engine.js';
import { listClaims } from '../claims/engine.js';

export interface ContextPackInput {
  task?: string;
  requirement_key?: string;
  budget_tokens?: number;
}

export interface PackRequirement { key: string; title: string; reason: string }
export interface PackRule { id: string; requirement_key: string; title: string; reason: string }
export interface PackWhy { id: string; type: 'decision' | 'knowledge'; title: string; status: string; reason: string }
export interface PackGap {
  id: string; requirement_key: string; kind: string; title: string; severity: string;
  status: string; waived: boolean; condition_fingerprint: string; reason: string; source: string;
}
export interface PackClaim {
  id: string; executor: string; requirement_keys: string[]; status: string;
  lease_expires_at: string; reason: string; source: string;
}
export interface PackAnchor {
  rule_id: string; file: string; reported_at: string; baseline_commit: string | null;
  reason: string; source: string;
  /** @sibom r-ec7g — 认领源变化且无新验证证据（行属性，不是差距）：随锚点显式呈现 */
  unverified: boolean;
  unverified_since: string | null;
}

export interface ContextPack {
  non_exhaustive: true;
  selection_scope: string;
  baseline_commit: string;
  input: { task?: string; requirement_key?: string };
  requirements: PackRequirement[];
  rules: PackRule[];
  why: PackWhy[];
  gaps: PackGap[];
  claims: PackClaim[];
  anchors: PackAnchor[];
  truncated: boolean;
  trim_notes: string[];
  budget: { limit_tokens: number; estimated_tokens: number };
}

const DEFAULT_BUDGET_TOKENS = 3000;
const MIN_BUDGET_TOKENS = 200;
const MAX_BUDGET_TOKENS = 8000;

/** 与 fullTextSearch 同口径：失效认知不入选（failed 决策保留——它是警示不是失效） */
const STALE_WHY_STATUSES = new Set(['superseded', 'outdated', 'deprecated']);

/** 粗估 token：CJK ≈ 1/字，其余 ≈ 4 字符/token（与契约索引注入实测同口径） */
export function estimateTokens(value: unknown): number {
  const text = JSON.stringify(value) ?? '';
  let cjk = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
  }
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

// @sibom r-cx1a — 输入为任务描述或需求键；拉取式只读查询，不推送、不回写
// @sibom r-cx2b — 输出为指针索引（规则/WHY/gap/claim/@sibom 锚点），不含判据正文与 WHY 正文
export async function buildContextPack(ctx: OperationContext, input: ContextPackInput): Promise<ContextPack> {
  if (!input.task && !input.requirement_key) {
    throw new Error('缺少输入：task 与 requirement_key 至少提供一个（需求键形态 domain/req）');
  }
  const baseline = await ctx.gap.getBaseline();
  if (!baseline) {
    throw new Error('无 GAP 基线：上下文装配需要 BOM 投影（先经 sibc bom sync 上报基线）');
  }
  const byKey = new Map(baseline.bom.requirements.map(r => [r.key, r]));

  // ── 选择：键直接命中 / 全文入口 → deps 闭包 ──────────────────
  const selected = new Map<string, { reason: string; hop: number }>();
  if (input.requirement_key) {
    const key = input.requirement_key;
    if (!byKey.has(key)) {
      const isDraft = baseline.bom.draft_requirements.some(r => r.key === key);
      throw new Error(isDraft
        ? `draft 需求不参与装配：${key}（draft 仅身份投影，不入基线对账）`
        : `需求键不在基线：${key}（形态 domain/req；基线内容见 get_gap_baseline）`);
    }
    selected.set(key, { reason: '需求键直接命中', hop: 0 });
  }
  const directWhy: CognitiveNode[] = [];
  if (input.task) {
    const { results } = await fullTextSearch(ctx, input.task);
    for (const node of results) {
      if (node.type === 'requirement') {
        const key = node.source_detail;
        if (key && byKey.has(key) && !selected.has(key)) {
          selected.set(key, { reason: '全文入口匹配', hop: 0 });
        }
      } else if (node.type === 'decision' || node.type === 'knowledge') {
        directWhy.push(node);
      }
    }
  }
  // deps 只展开 1 跳：枢纽域（决策/知识）的传递闭包会卷入半个 BOM，更深层依赖经现有通道按需取
  for (const key of [...selected.keys()]) {
    for (const dep of byKey.get(key)?.deps ?? []) {
      if (!byKey.has(dep) || selected.has(dep)) continue;
      selected.set(dep, { reason: `deps 第 1 跳（自 ${key}）`, hop: 1 });
    }
  }

  const requirements: PackRequirement[] = [...selected].map(([key, meta]) => ({
    key, title: byKey.get(key)?.title ?? key, reason: meta.reason,
  }));
  // 规则级依据用短码（完整路径在 requirements 条目，避免逐条重复长字符串）
  const ruleReason = (meta: { reason: string; hop: number }): string =>
    meta.hop > 0 ? 'deps 1 跳' : meta.reason === '全文入口匹配' ? '全文入口' : '键命中';
  const rules: PackRule[] = [...selected].flatMap(([key, meta]) =>
    (byKey.get(key)?.rules ?? []).map(rule => ({
      id: rule.id, requirement_key: key, title: rule.title, reason: ruleReason(meta),
    })));

  // ── WHY：需求节点直连边 + 经 witem 二跳 ──────────────────────
  const why = new Map<string, PackWhy>();
  const addWhy = (node: CognitiveNode | null, reason: string): void => {
    if (!node || (node.type !== 'decision' && node.type !== 'knowledge')) return;
    if (STALE_WHY_STATUSES.has(node.status)) return;
    if (why.has(node.id)) return;
    why.set(node.id, { id: node.id, type: node.type, title: node.title, status: node.status, reason });
  };
  for (const node of directWhy) addWhy(node, '全文直接命中');
  const reqNodes = (await ctx.nodes.getByType('requirement'))
    .filter((n): n is RequirementNode => n.type === 'requirement' && n.source_detail !== null && selected.has(n.source_detail));
  for (const reqNode of reqNodes) {
    const key = reqNode.source_detail as string;
    for (const edge of await ctx.edges.getByNode(reqNode.id)) {
      const otherId = edge.source_id === reqNode.id ? edge.target_id : edge.source_id;
      const other = await ctx.nodes.getById(otherId);
      if (!other) continue;
      if (other.type === 'decision' || other.type === 'knowledge') {
        addWhy(other, `${edge.relation} 边直连需求 ${key}`);
      } else if (other.type === 'witem') {
        for (const wEdge of await ctx.edges.getByNode(other.id)) {
          const wOtherId = wEdge.source_id === other.id ? wEdge.target_id : wEdge.source_id;
          addWhy(await ctx.nodes.getById(wOtherId), `${wEdge.relation} 边经 witem「${other.title}」关联需求 ${key}`);
        }
      }
    }
  }

  // ── 动态状态：open gap / 活跃 claim（键精确匹配）──────────────
  const ledger = await listGaps(ctx);
  const gaps: PackGap[] = ledger.gaps
    .filter(g => selected.has(g.requirement_key))
    .map(g => ({
      id: g.id, requirement_key: g.requirement_key, kind: g.kind, title: g.title,
      severity: g.severity, status: g.status, waived: g.waiver !== null, condition_fingerprint: g.condition_fingerprint,
      reason: '需求键精确匹配', source: 'gap-ledger',
    }));
  const claims: PackClaim[] = (await listClaims(ctx, 'active'))
    .filter(c => c.requirement_keys.some(k => selected.has(k)))
    .map(c => ({
      id: c.id, executor: c.executor, requirement_keys: c.requirement_keys, status: c.status,
      lease_expires_at: c.lease_expires_at, reason: '需求键与责任范围相交', source: 'claim-ledger',
    }));

  // ── @sibom 锚点：sibom-tags 证据 ∩ 选中规则 ──────────────────
  const sibomEvidence = await ctx.gap.getEvidence('sibom-tags');
  const ruleIds = new Set(rules.map(r => r.id));
  const sibomRules = (sibomEvidence?.payload as { rules?: Array<{ id: string; file: string }> } | undefined)?.rules ?? [];
  const freshness = new Map(
    (await ctx.gap.listClaimFreshness()).map(record => [`${record.rule_id}\u0000${record.file}`, record]),
  );
  const anchors: PackAnchor[] = sibomRules
    .filter(r => ruleIds.has(r.id))
    .map(r => {
      const fresh = freshness.get(`${r.id}\u0000${r.file}`);
      return {
        rule_id: r.id, file: r.file,
        reported_at: sibomEvidence?.reported_at ?? '', baseline_commit: sibomEvidence?.baseline_commit ?? null,
        reason: '选中规则 ∩ sibom-tags 证据', source: 'sibom-tags',
        unverified: fresh?.unverified_since != null,
        unverified_since: fresh?.unverified_since ?? null,
      };
    });

  const scopeParts = [`选中 ${selected.size} 个需求键（种子 + deps 1 跳）+ 图边 ≤2 跳（直连与经 witem）`];
  if (input.task) scopeParts.unshift('全文入口匹配（未命中 ≠ 不相关）');
  scopeParts.push('gap/claim 经需求键精确匹配；锚点经选中规则 ∩ sibom-tags 证据');
  scopeParts.push('失效认知（superseded/outdated/deprecated）不入选；未做语义检索；未连边的认知不在覆盖内');

  // @sibom r-cx4d — 显式非穷尽声明 + 每项选择依据与状态标注；不持状态、不回写契约
  const pack: ContextPack = {
    non_exhaustive: true,
    selection_scope: scopeParts.join('；'),
    baseline_commit: baseline.bom_commit,
    input: { task: input.task, requirement_key: input.requirement_key },
    requirements, rules, why: [...why.values()], gaps, claims, anchors,
    truncated: false, trim_notes: [],
    budget: { limit_tokens: DEFAULT_BUDGET_TOKENS, estimated_tokens: 0 },
  };

  // @sibom r-cx3c — 单次调用完成装配；token 预算超限按价值密度分级裁剪并标注裁剪事实
  const limit = Math.min(Math.max(input.budget_tokens ?? DEFAULT_BUDGET_TOKENS, MIN_BUDGET_TOKENS), MAX_BUDGET_TOKENS);
  pack.budget.limit_tokens = limit;
  const over = (): boolean => estimateTokens(pack) > limit;
  const seedKeys = new Set([...selected].filter(([, meta]) => meta.hop === 0).map(([key]) => key));
  if (over()) {
    const before = pack.gaps.length;
    pack.gaps = pack.gaps.filter(g => seedKeys.has(g.requirement_key));
    if (pack.gaps.length < before) {
      pack.trim_notes.push(`deps 键 gap 行裁剪 ${before - pack.gaps.length}/${before} 条（全量见 evaluate_gap）`);
      pack.truncated = true;
    }
  }
  if (over() && pack.anchors.length > 0) {
    const before = pack.anchors.length;
    while (pack.anchors.length > 0 && over()) pack.anchors.pop();
    pack.trim_notes.push(`锚点裁剪 ${before - pack.anchors.length}/${before} 条`);
    pack.truncated = true;
  }
  if (over()) {
    const before = {
      requirements: pack.requirements.length, rules: pack.rules.length,
      gaps: pack.gaps.length, claims: pack.claims.length, anchors: pack.anchors.length,
    };
    pack.requirements = pack.requirements.filter(r => seedKeys.has(r.key));
    pack.rules = pack.rules.filter(r => seedKeys.has(r.requirement_key));
    pack.gaps = pack.gaps.filter(g => seedKeys.has(g.requirement_key));
    pack.claims = pack.claims.filter(c => c.requirement_keys.some(k => seedKeys.has(k)));
    const keptIds = new Set(pack.rules.map(r => r.id));
    pack.anchors = pack.anchors.filter(a => keptIds.has(a.rule_id));
    const dropped = (Object.keys(before) as Array<keyof typeof before>)
      .filter(k => pack[k].length < before[k])
      .map(k => `${k} ${before[k] - pack[k].length}`);
    if (dropped.length > 0) {
      pack.trim_notes.push(`deps 展开收回（${dropped.join('、')}），仅留种子键`);
      pack.truncated = true;
    }
  }
  if (over() && pack.why.length > 0) {
    const before = pack.why.length;
    while (pack.why.length > 0 && over()) pack.why.pop();
    pack.trim_notes.push(`why 指针裁剪 ${before - pack.why.length}/${before} 条`);
    pack.truncated = true;
  }
  if (over() && pack.gaps.length > 0) {
    const before = pack.gaps.length;
    while (pack.gaps.length > 0 && over()) pack.gaps.pop();
    pack.trim_notes.push(`gap 行裁剪 ${before - pack.gaps.length}/${before} 条（全量见 evaluate_gap）`);
    pack.truncated = true;
  }
  if (over() && pack.claims.length > 0) {
    const before = pack.claims.length;
    while (pack.claims.length > 0 && over()) pack.claims.pop();
    pack.trim_notes.push(`claim 裁剪 ${before - pack.claims.length}/${before} 条（全量见 list_claims）`);
    pack.truncated = true;
  }
  if (over()) {
    for (const g of pack.gaps) g.title = '';
    for (const w of pack.why) w.title = '';
    pack.trim_notes.push('标题裁剪（保留标识与状态）');
    pack.truncated = true;
  }
  pack.budget.estimated_tokens = estimateTokens(pack);
  if (pack.budget.estimated_tokens > limit) {
    pack.trim_notes.push(`核心指针仍超预算（${pack.budget.estimated_tokens} > ${limit}），已最小化`);
    pack.budget.estimated_tokens = estimateTokens(pack);
  }
  return pack;
}