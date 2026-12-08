import { z } from 'zod';
import { Constraint } from '../constraints/types.js';

// ============================================================
// Gap 检测 — 三方对账类型
//
// 对账是纯函数：gap = f(BOM@commit, 证据集, 在办 witem)。
// BOM 快照随基准上报（sibs server 不扫工作区），gap 账本是派生账。
// ============================================================

export const GapKind = z.enum(['violation', 'absence', 'staleness']);
export type GapKind = z.infer<typeof GapKind>;

export const GapRowStatus = z.enum(['open', 'resolved', 'superseded']);
export type GapRowStatus = z.infer<typeof GapRowStatus>;

// ── BOM 快照（基准上报载荷）─────────────────────────────────

export const BomRule = z.object({
  id: z.string(),
  title: z.string(),
  /** 判据正文摘要（r-vb7g）：判据内容变化即使标题不变也进入探测 */
  digest: z.string().optional(),
});
export type BomRule = z.infer<typeof BomRule>;

export const BomRequirement = z.object({
  key: z.string(),
  title: z.string(),
  rules: z.array(BomRule).default([]),
  /** 需求依赖（跨域已规范化为 domain/req）；缺省视为无依赖 */
  deps: z.array(z.string()).optional(),
});
export type BomRequirement = z.infer<typeof BomRequirement>;

export const BomConstraint = Constraint.extend({
  requirement_key: z.string().optional(),
});
export type BomConstraint = z.infer<typeof BomConstraint>;

export const BomSnapshot = z.object({
  commit: z.string(),
  requirements: z.array(BomRequirement).default([]),
  /** 仅身份投影（r-vb5e）：draft 需求与规则不进入基线、不参与对账 */
  draft_requirements: z.array(BomRequirement).default([]),
});
export type BomSnapshot = z.infer<typeof BomSnapshot>;

// 分区上报载荷：requirements/draft_requirements 可缺省——缺省分区沿用旧基线值；
// 首次上报（无旧基线）时 requirements 必填。constraint_set_id 只决定 changed-key 重算
// 引用的约束集，约束集本身从不进入基线（r-vb4d / r-vb2b）。
export const BomBaselineInput = z.object({
  commit: z.string(),
  requirements: z.array(BomRequirement).optional(),
  draft_requirements: z.array(BomRequirement).optional(),
  constraint_set_id: z.string().optional(),
});
export type BomBaselineInput = z.infer<typeof BomBaselineInput>;

// ── 约束集（独立版本化的对账输入，不随基线前移）───────────

export const ConstraintSetInput = z.object({
  id: z.string().min(1),
  /** 规格字段：约束项列表（camelCase 由 API 层转换） */
  items: z.array(BomConstraint),
});
export type ConstraintSetInput = z.infer<typeof ConstraintSetInput>;

export interface ConstraintSetRecord {
  set_id: string;
  set_hash: string;
  constraints: BomConstraint[];
  created_at: string;
}

export interface ConstraintSetView {
  id: string;
  hash: string;
  item_count: number;
  created_at: string;
  items: BomConstraint[];
}

/** 对账操作最近一次引用的约束集（账本视图字段；不属于基线） */
export interface GapStateRecord {
  last_constraint_set_id: string | null;
  last_constraint_set_hash: string | null;
  updated_at: string | null;
}

// ── 账本行 ──────────────────────────────────────────────────

export interface GapRowRecord {
  id: string;
  requirement_key: string;
  kind: GapKind;
  title: string;
  detail: string;
  severity: string;
  source_ref: string;
  /** 身份三元组之证据源——constraint:{id} / sibom-tags:{ruleId} / @sibom:{ruleId} / node:{id} / witem:{id} */
  evidence_source: string;
  bom_commit: string;
  /** 判定该行所用的约束集版本；无约束判定时为 null */
  constraint_set_id: string | null;
  /** 判定该行所用的约束集哈希；无约束判定时为 null */
  constraint_set_hash: string | null;
  condition_fingerprint: string;
  evidence_fingerprint: string | null;
  status: GapRowStatus;
  detected_at: string;
  resolved_at: string | null;
  superseded_at: string | null;
}

// ── 证据（上报的资产）────────────────────────────────────────
// source_id 约定：
//   constraint:{constraintId}          → { matched, total } 或 { value }
//   sibom-tags                         → { rules: [{ id, file, hash? }] }（@sibom 规则认领；hash = 工作树内容指纹 r-ec7g）

/** @sibom r-ec7g — 认领源新鲜度：行属性（不是差距）；由 sibom-tags 证据的源指纹与验证批次对比派生 */
export interface SibomClaimFreshnessRecord {
  rule_id: string;
  file: string;
  /** 认领文件最近一次上报的工作树内容指纹 */
  current_hash: string;
  /** 最近一次验证批次时的指纹；从未验证为 null */
  verified_hash: string | null;
  /** unverified 起点（同一轮多次变化保留最早时间）；已清除为 null */
  unverified_since: string | null;
  updated_at: string;
}

// @sibom r-ec1a — 每条观测携带执行者与运行归因，控制面只记录不推断
// @sibom r-re2b — claim_id 可选：无认领的运行证据以执行会话/工具身份（executor_id+run_ref）归因
// 内部 snake_case，出口经 snakeToCamel 转 camelCase（executorId 等）。provenance 是归因元数据，不参与指纹、不并入 payload。
export const EvidenceProvenance = z.object({
  executor_id: z.string().min(1),
  run_ref: z.string().min(1),
  claim_id: z.string().min(1).optional(),
  service: z.string().optional(),
  host: z.string().optional(),
  observed_at: z.string().optional(),
});
export type EvidenceProvenance = z.infer<typeof EvidenceProvenance>;

export const EvidenceItemInput = z.object({
  source_id: z.string(),
  payload: z.unknown(),
  reported_at: z.string().optional(),
  /** 观测对照的基线 commit（r-el3c）；缺省取当前基线 */
  baseline_commit: z.string().optional(),
  /** 来源归因（r-ec1a / r-re2b）：必填；旧上报方缺省会被拒（迁移强制，与服务端同版发布） */
  provenance: EvidenceProvenance,
});
export type EvidenceItemInput = z.infer<typeof EvidenceItemInput>;

/** 证据上报载荷（r-gl5e / r-vb2b）：约束由已注册的约束集解析，上报不推进基线 */
export const EvidenceReportInput = z.object({
  items: z.array(EvidenceItemInput),
  /** 已注册的约束集版本；证据含 constraint:{id} 项时必填 */
  constraint_set_id: z.string().optional(),
});
export type EvidenceReportInput = z.infer<typeof EvidenceReportInput>;

export interface EvidenceRecord {
  source_id: string;
  payload: unknown;
  fingerprint: string;
  reported_at: string;
  baseline_commit: string | null;
  /** 来源归因；本版本前上报的旧行为 null（r-ec1a / r-ec6f） */
  provenance: EvidenceProvenance | null;
}

/** gap_evidence_log 行（append-only 留痕，r-el3c） */
export interface EvidenceLogRecord {
  id: number;
  source_id: string;
  payload: unknown;
  fingerprint: string;
  reported_at: string;
  baseline_commit: string | null;
  /** 来源归因；本版本前上报的旧行为 null（r-ec1a / r-ec6f） */
  provenance: EvidenceProvenance | null;
  created_at: string;
}

// ── 豁免 ────────────────────────────────────────────────────

export const WaiverInput = z.object({
  fingerprint: z.string(),
  reason: z.string(),
  expires_at: z.string().nullable().optional(),
});
export type WaiverInput = z.infer<typeof WaiverInput>;

export interface WaiverRecord {
  fingerprint: string;
  reason: string;
  expires_at: string | null;
  created_at: string;
}

// ── 账单视图（读账本）────────────────────────────────────────

export interface GapView extends GapRowRecord {
  in_progress_witem: { id: string; title: string } | null;
  waiver: { reason: string; expires_at: string | null } | null;
  /** 该行对应证据的上报时间——账单展示证据年龄；无证据行为 null */
  evidence_reported_at: string | null;
  /** 全局卫生差距（requirement_key = '(global)'）：可展示/豁免，不进入可认领执行范围 */
  hygiene: boolean;
}

// ── 对照视图证据结构（AI 对照降级为目检，不产差距条目）────────

export interface EvidenceScene {
  requirement_key: string;
  files: Array<{
    path: string;
    sibom_tag: string | null;
    /** 认领源变化且无新验证证据的标注（r-ec7g，行属性而非差距） */
    unverified: boolean;
    unverified_since: string | null;
  }>;
  runs: Array<{ label: string; result: 'pass' | 'fail'; reported_at: string }>;
  sibs_nodes: Array<{ id: string; type: string; title: string }>;
}
