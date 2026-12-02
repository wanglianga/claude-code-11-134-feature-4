/**
 * 阅读速度校正：在「有限片段 + 候选网格 + 端点偏移上限 + 锁定端点」约束下，
 * 对一段连续字幕的全部入/出点做联合最优重排。
 *
 * 题目契约（严格实现，不用逐句贪拉冒充最优）：
 *  1. 计长按显示字素（Intl.Segmenter grapheme）：空格计入、换行不计，
 *     组合字符 / emoji ZWJ 序列整体算一个字素（见 grapheme.countReadingGraphemes）。
 *  2. r 为正有理数（接受 "2" / "2.5" / "5/2" / 数字），每句所需时长
 *     need_i = max(minDurationMs, ceil(1000 * 字素数_i / r))，用 BigInt 精确取整。
 *  3. 所有新时刻必须是 片段起点 + k*gridMs（k 为整数）且落在闭片段内。
 *  4. 每个端点相对原稿有最大绝对偏移；锁定端点候选集收缩为锁点
 *     （锁点缺省 = 原稿值，即“锁定只能取原值”；题面末出锁点 4200 这类锁定镜头锚点可显式给出）。
 *  5. 保持句序与完整原文；链上相邻约束：句内 end-start >= need_i，句间 nextStart-end >= minGapMs。
 *  6. 目标：最小化所有端点 |新时刻 - 原时刻| 之和；
 *     平局按「句号顺序的起止向量」[S0,E0,S1,E1,…] 字典序最小。
 *
 * 精确方案：端点链上的后缀最小代价动态规划，O(m·K)（m=2n，K 为各端候选数，
 * 转移用单调指针 + 后缀最小值）；重建时按位置升序、在仍能达到最优值的候选中
 * 取最小时刻，得到字典序最小最优向量（不依赖任意前驱）。
 * 计算预算超出时退回「逐句最近合法 + 回溯」的完整可行候选，并明确标记 optimal=false，
 * 绝不把它当作最优保证。
 */
import type { Ms } from './types';
import { countReadingGraphemes } from './grapheme';

// ---------------------------------------------------------------------------
// 输入 / 输出类型
// ---------------------------------------------------------------------------

export interface SpeedCueInput {
  cueId: string;
  /** 完整原文（求解过程绝不改动文本） */
  text: string;
  /** 原稿入点（偏移基准） */
  startMs: Ms;
  /** 原稿出点（偏移基准） */
  endMs: Ms;
}

/** 单个端点（某句的入点或出点）的锁定 / 偏移覆盖。 */
export interface SpeedEndpointSpec {
  /** 是否锁定；锁定后该端只能取锁点 */
  locked: boolean;
  /** 锁点固定时刻；缺省（或 null）时取该端原稿值 */
  valueMs?: Ms | null;
  /** 该端相对原稿的最大允许绝对偏移；缺省用请求级 maxOffsetMs */
  maxOffsetMs?: Ms;
}

export interface SpeedCorrectionRequest {
  /** 参与整段修整的句子，必须按句序（轨道升序）排列 */
  cues: SpeedCueInput[];
  /** 有限片段起点（闭区间）；候选网格以此为锚 */
  segmentStartMs: Ms;
  /** 有限片段终点（闭区间） */
  segmentEndMs: Ms;
  /** 边界候选网格步长（正整数毫秒） */
  gridMs: Ms;
  /** 每个入/出点相对原值的默认最大允许偏移（非负整数；Infinity 表示不限） */
  maxOffsetMs: Ms;
  /** 用户给定的每秒最多字素数 r：正有理数，字符串或数字 */
  rate: string | number | Rational;
  /** 每句最短时长（整数毫秒） */
  minDurationMs: Ms;
  /** 句间最小间隔（整数毫秒） */
  minGapMs: Ms;
  /**
   * 逐端点规格，长度必须为 cues.length*2，链顺序为
   * [句0入, 句0出, 句1入, 句1出, …]；缺省全部不锁、使用全局偏移上限。
   */
  endpoints?: SpeedEndpointSpec[];
  /** 精确 DP 的候选状态预算（Σ 各端候选数）；超过则走贪心回溯可行预览 */
  maxExactStates?: number;
}

export interface Rational {
  num: bigint;
  den: bigint;
}

export interface SpeedRow {
  cueId: string;
  text: string;
  /** 句序（0 起） */
  order: number;
  /** 计入阅读速度的显示字素数（空格计、换行不计） */
  graphemes: number;
  /** 该句所需最小时长 ms */
  requiredMs: Ms;
  originalStartMs: Ms;
  originalEndMs: Ms;
  newStartMs: Ms;
  newEndMs: Ms;
  /** 新-原（带符号） */
  startOffsetMs: Ms;
  endOffsetMs: Ms;
  startAbsOffset: Ms;
  endAbsOffset: Ms;
  originalDurationMs: Ms;
  newDurationMs: Ms;
  /** 实际阅读速度（字素/秒）；时长为 0 时为 null */
  originalRatePerSecond: number | null;
  newRatePerSecond: number | null;
  startLocked: boolean;
  endLocked: boolean;
  startLockValueMs?: Ms;
  endLockValueMs?: Ms;
  /** 新时长是否满足所需时长 */
  durationOk: boolean;
  /** 与下一句的实际间隔（末句为 undefined） */
  gapAfterMs?: Ms;
}

export type CorrectionDiagnosticCode =
  | 'invalid-request'
  | 'empty-cues'
  | 'bad-rational'
  | 'bad-grid'
  | 'bad-segment'
  | 'bad-parameter'
  | 'bad-endpoints'
  | 'locked-off-grid'
  | 'locked-offset-exceeded'
  | 'endpoint-no-candidate'
  | 'capacity-insufficient'
  | 'grid-quantization'
  | 'offset-cap-blocks'
  | 'search-budget-exhausted';

export interface CapacityItem {
  kind: 'cue-duration' | 'gap';
  cueIndex: number;
  cueId?: string;
  /** 该段链约束要求的毫秒数 */
  ms: Ms;
  label: string;
}

export interface CapacityBottleneck {
  /** 锚点在端点链中的位置：-1=片段起点虚拟锚，m=片段终点虚拟锚，其余为锁定端点位置 */
  fromPos: number;
  toPos: number;
  fromValue: Ms;
  toValue: Ms;
  /** 两锚点间可用跨度 */
  availableMs: Ms;
  /** 链上约束最小总需求 */
  requiredMs: Ms;
  /** required - available */
  shortageMs: Ms;
  items: CapacityItem[];
  label: string;
}

export interface CorrectionDiagnostic {
  code: CorrectionDiagnosticCode;
  message: string;
  cueId?: string;
  endpoint?: 'start' | 'end';
  bottleneck?: CapacityBottleneck;
}

export type CorrectionStrategy = 'exact-dp' | 'greedy-backtrack' | 'none';

export interface CorrectionCertificate {
  algorithm: 'suffix-dp-lex-min' | 'greedy-backtrack';
  /** 输入契约指纹（参数/文本/锁/片段任一变化即改变） */
  fingerprint: string;
  objectiveMs: Ms;
  /** 是否为精确最优（DP + 字典序平局）；预算回退候选为 false */
  optimal: boolean;
  /** 端点向量 [S0,E0,S1,E1,…] */
  vector: Ms[];
}

export interface SolveStats {
  endpointCount: number;
  candidateCounts: number[];
  totalStates: number;
  dpTransitions?: number;
  searchNodes?: number;
  budget?: number;
  exactSkipped?: boolean;
}

export interface SpeedCorrectionResult {
  feasible: boolean;
  /** 仅精确 DP 成功时为 true；预算回退的完整可行候选为 false */
  optimal: boolean;
  strategy: CorrectionStrategy;
  rows: SpeedRow[];
  vector: Ms[];
  /** Σ|新端点-原端点| */
  objectiveMs: Ms;
  diagnostics: CorrectionDiagnostic[];
  certificate: CorrectionCertificate | null;
  stats: SolveStats;
  fingerprint: string;
}

/** 对话框在无解时也想展示每句计长/需求时使用的分析行。 */
export interface SpeedCueAnalysis {
  cueId: string;
  text: string;
  order: number;
  graphemes: number;
  requiredMs: Ms;
  ratePerSecond: number;
  originalDurationMs: Ms;
  originalRatePerSecond: number | null;
}

export const DEFAULT_EXACT_STATE_BUDGET = 1_000_000;
export const FALLBACK_SEARCH_NODE_BUDGET = 200_000;

// ---------------------------------------------------------------------------
// 正有理数 r 与精确所需时长
// ---------------------------------------------------------------------------

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function normalizeRational(num: bigint, den: bigint): Rational {
  const g = gcdBigInt(num, den);
  return { num: num / g, den: den / g };
}

/**
 * 解析正有理数。支持：整数 "2"；小数 "2.5" / ".5" / "2."；分数 "5/2"；
 * 以及 number（按其十进制字面量精确转换）。非法或非正返回 null。
 */
export function parsePositiveRational(input: string | number | Rational): Rational | null {
  if (typeof input === 'object' && input !== null) {
    const { num, den } = input;
    if (typeof num === 'bigint' && typeof den === 'bigint' && num > 0n && den > 0n) {
      return normalizeRational(num, den);
    }
    return null;
  }
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input <= 0) return null;
    return decimalStringToRational(String(input));
  }
  const raw = input.trim();
  if (!raw) return null;

  const frac = /^([+-]?\d+)\s*\/\s*([+-]?\d+)$/.exec(raw);
  if (frac) {
    const num = BigInt(frac[1]);
    const den = BigInt(frac[2]);
    if (num <= 0n || den <= 0n) return null;
    return normalizeRational(num, den);
  }
  return decimalStringToRational(raw);
}

function decimalStringToRational(raw: string): Rational | null {
  const m = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))$/.exec(raw);
  if (!m) return null;
  const sign = m[1] === '-' ? -1n : 1n;
  const intPart = m[2] ?? '0';
  const fracPart = m[3] ?? m[4] ?? '';
  // m[3] 可能是 ''（"2."）；按小数位数补零分母
  const den = 10n ** BigInt(fracPart.length);
  const num = sign * BigInt(intPart + fracPart);
  if (num <= 0n) return null;
  return normalizeRational(num, den);
}

/** r 的近似数值（仅用于展示速度）。 */
export function rationalToNumber(r: Rational): number {
  return Number(r.num) / Number(r.den);
}

/**
 * 每句所需时长：max(最短时长, ceil(1000 × 字素数 / r))。
 * r = num/den 时，ceil(1000*g*den/num) 用 BigInt 整数除法精确计算，
 * 避免 0.1 之类十进制速率在浮点 ceil 下差 1ms。
 */
export function requiredDurationMs(graphemes: number, rate: Rational, minDurationMs: Ms): Ms {
  if (!Number.isInteger(graphemes) || graphemes < 0) {
    throw new Error(`字素数必须是非负整数，收到 ${graphemes}`);
  }
  const numerator = 1000n * BigInt(graphemes) * rate.den;
  const ceil = (numerator + rate.num - 1n) / rate.num;
  const byRate = Number(ceil);
  return Math.max(minDurationMs, byRate);
}

/** 速度展示：字素/秒，保留两位小数；时长非正返回 '—'。 */
export function formatRatePerSecond(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toFixed(2);
}

// ---------------------------------------------------------------------------
// 输入指纹 / 证书有效性
// ---------------------------------------------------------------------------

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const record = v as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(record).sort()) sorted[k] = record[k];
      return sorted;
    }
    return v;
  });
}

/** 64 位确定性哈希（cyrb53），用于证书指纹；不依赖随机数/时间。 */
export function cyrb53Hex(str: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hi = BigInt(h2 >>> 0) << 32n;
  const lo = BigInt(h1 >>> 0);
  return (hi | lo).toString(16).padStart(16, '0');
}

/**
 * 计算校正输入契约指纹：原文（含文本）、原稿时刻、片段、网格、偏移上限、
 * r、最短时长、间隔、逐端锁定/锁点/单端上限全部纳入。
 * 文本改动、锁变化或媒体片段（片段时间范围）变化都会使指纹改变 → 旧证书失效。
 */
export function computeRequestFingerprint(req: SpeedCorrectionRequest): string {
  const essence = {
    protocol: 'speed-correction/v1',
    cues: req.cues.map((c) => [c.cueId, c.text, c.startMs, c.endMs]),
    segment: [req.segmentStartMs, req.segmentEndMs],
    gridMs: req.gridMs,
    maxOffsetMs: req.maxOffsetMs,
    rate: String(req.rate),
    minDurationMs: req.minDurationMs,
    minGapMs: req.minGapMs,
    endpoints: (req.endpoints ?? []).map((e) => [
      e.locked ? 1 : 0,
      e.valueMs ?? null,
      e.maxOffsetMs ?? null,
    ]),
  };
  return cyrb53Hex(stableStringify(essence));
}

/** 证书是否仍与当前请求契约一致（不一致即旧证书失效，不得提交）。 */
export function isCertificateFresh(
  cert: CorrectionCertificate | null | undefined,
  req: SpeedCorrectionRequest,
): boolean {
  return !!cert && cert.fingerprint === computeRequestFingerprint(req);
}

/** 不解算的逐句分析（无解时对话框仍可展示计长与需求）。 */
export function analyzeSpeedCues(req: SpeedCorrectionRequest): SpeedCueAnalysis[] {
  const rate = parsePositiveRational(req.rate);
  if (!rate) return [];
  return req.cues.map((c, i) => {
    const graphemes = countReadingGraphemes(c.text);
    const requiredMs = requiredDurationMs(graphemes, rate, req.minDurationMs);
    const dur = c.endMs - c.startMs;
    return {
      cueId: c.cueId,
      text: c.text,
      order: i,
      graphemes,
      requiredMs,
      ratePerSecond: rationalToNumber(rate),
      originalDurationMs: dur,
      originalRatePerSecond: dur > 0 ? (1000 * graphemes) / dur : null,
    };
  });
}

// ---------------------------------------------------------------------------
// 链构建：端点、候选集、边约束
// ---------------------------------------------------------------------------

interface NormalizedEndpoint {
  pos: number;
  cueIndex: number;
  edge: 'start' | 'end';
  cueId: string;
  original: Ms;
  locked: boolean;
  lockValue: Ms;
  cap: Ms;
}

interface BuiltChain {
  n: number;
  m: number;
  rate: Rational;
  needs: Ms[];
  /** edgeMin[e]：端点链第 e 条边（pos e → e+1）的最小跨度，长度 m-1 */
  edgeMin: Ms[];
  endpoints: NormalizedEndpoint[];
  /** 每个位置升序候选时刻 */
  candidates: Ms[][];
  /** 每个候选的端点代价 |t-原值| */
  costs: number[][];
  /** 构建阶段诊断（请求/候选层面） */
  diagnostics: CorrectionDiagnostic[];
  /** 是否存在阻断求解的构建问题 */
  buildOk: boolean;
}

function isNonNegInteger(v: unknown): v is Ms {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function isFiniteNonNegOrInf(v: unknown): v is Ms {
  return typeof v === 'number' && (v === Number.POSITIVE_INFINITY || (Number.isFinite(v) && v >= 0));
}

function labelEndpoint(cue: SpeedCueInput, edge: 'start' | 'end'): string {
  const preview = cue.text.replace(/\s+/g, ' ').slice(0, 12) || cue.cueId;
  return `「${preview}」${edge === 'start' ? '入点' : '出点'}`;
}

/** 生成片段网格点：segStart + k*grid，k=0..floor((segEnd-segStart)/grid)。 */
export function buildGridPoints(segmentStartMs: Ms, segmentEndMs: Ms, gridMs: Ms): Ms[] {
  const span = segmentEndMs - segmentStartMs;
  const kMax = Math.floor(span / gridMs);
  const points: Ms[] = new Array(kMax + 1);
  for (let k = 0; k <= kMax; k += 1) points[k] = segmentStartMs + k * gridMs;
  return points;
}

interface CandidateSets {
  candidates: Ms[][];
  costs: number[][];
  issues: CorrectionDiagnostic[];
}

function buildCandidateSets(
  req: SpeedCorrectionRequest,
  endpoints: NormalizedEndpoint[],
  gridPoints: Ms[],
  gridMs: Ms,
): CandidateSets {
  const candidates: Ms[][] = [];
  const costs: number[][] = [];
  const issues: CorrectionDiagnostic[] = [];
  const { segmentStartMs, segmentEndMs } = req;

  endpoints.forEach((ep) => {
    const label = labelEndpoint(req.cues[ep.cueIndex], ep.edge);
    if (ep.locked) {
      const lv = ep.lockValue;
      const onGrid =
        Number.isInteger(lv) &&
        lv >= segmentStartMs &&
        lv <= segmentEndMs &&
        ((lv - segmentStartMs) % gridMs === 0);
      if (!onGrid) {
        issues.push({
          code: 'locked-off-grid',
          cueId: ep.cueId,
          endpoint: ep.edge,
          message: `锁定${label}的锁点 ${lv}ms 不在候选网格上：新时刻必须是片段起点 ${segmentStartMs}ms 加网格 ${gridMs}ms 的整数倍且位于 [${segmentStartMs}, ${segmentEndMs}] 内；锁定端只能取该锁点原值，无法偏移到网格。`,
        });
        candidates.push([]);
        costs.push([]);
        return;
      }
      const displacement = Math.abs(lv - ep.original);
      if (displacement > ep.cap) {
        issues.push({
          code: 'locked-offset-exceeded',
          cueId: ep.cueId,
          endpoint: ep.edge,
          message: `锁定${label}固定在 ${lv}ms，相对原稿 ${ep.original}ms 偏移 ${displacement}ms，超过该端允许上限 ${ep.cap === Infinity ? '∞' : `${ep.cap}ms`}。`,
        });
      }
      candidates.push([lv]);
      costs.push([displacement]);
      return;
    }

    const cs = gridPoints.filter((t) => Math.abs(t - ep.original) <= ep.cap);
    if (cs.length === 0) {
      const lo = Math.max(segmentStartMs, ep.original - ep.cap);
      const hi = Math.min(segmentEndMs, ep.original + ep.cap);
      issues.push({
        code: 'endpoint-no-candidate',
        cueId: ep.cueId,
        endpoint: ep.edge,
        message: `${label}（原稿 ${ep.original}ms）在偏移上限 ${ep.cap === Infinity ? '∞' : `${ep.cap}ms`} 与网格 ${gridMs}ms 下没有任何候选：允许区间约 [${lo}, ${hi}]，但其中没有网格点。请加大偏移上限、调小网格或调整片段。`,
      });
    }
    candidates.push(cs);
    costs.push(cs.map((t) => Math.abs(t - ep.original)));
  });

  return { candidates, costs, issues };
}

function buildChain(req: SpeedCorrectionRequest): BuiltChain | CorrectionDiagnostic[] {
  const fatal: CorrectionDiagnostic[] = [];

  if (!Array.isArray(req.cues) || req.cues.length === 0) {
    return [
      {
        code: 'empty-cues',
        message: '参与阅读速度校正的字幕句为空：请先在工程中选择至少一句（片段需覆盖连续字幕）。',
      },
    ];
  }
  for (const [i, c] of req.cues.entries()) {
    if (!c || typeof c.cueId !== 'string' || typeof c.text !== 'string' ||
      !Number.isInteger(c.startMs) || !Number.isInteger(c.endMs)) {
      fatal.push({ code: 'invalid-request', message: `第 ${i + 1} 句输入不完整（需要 cueId/text/整数 startMs/endMs）。` });
    }
  }
  if (fatal.length) return fatal;

  if (!Number.isInteger(req.segmentStartMs) || !Number.isInteger(req.segmentEndMs) ||
      req.segmentStartMs < 0 || req.segmentEndMs < req.segmentStartMs) {
    return [
      {
        code: 'bad-segment',
        message: `片段时间无效：片段起点/终点必须是非负整数毫秒且终点不小于起点（收到 [${req.segmentStartMs}, ${req.segmentEndMs}]）。`,
      },
    ];
  }
  if (!isNonNegInteger(req.gridMs) || req.gridMs < 1) {
    return [{ code: 'bad-grid', message: `候选网格步长必须是正整数毫秒（收到 ${String(req.gridMs)}）。` }];
  }
  if (!isNonNegInteger(req.minDurationMs)) {
    return [{ code: 'bad-parameter', message: `每句最短时长必须是非负整数毫秒（收到 ${String(req.minDurationMs)}）。` }];
  }
  if (!isNonNegInteger(req.minGapMs)) {
    return [{ code: 'bad-parameter', message: `句间最小间隔必须是非负整数毫秒（收到 ${String(req.minGapMs)}）。` }];
  }
  if (!isFiniteNonNegOrInf(req.maxOffsetMs)) {
    return [{ code: 'bad-parameter', message: `每端最大允许偏移必须是非负整数毫秒或 Infinity（收到 ${String(req.maxOffsetMs)}）。` }];
  }
  const rate = parsePositiveRational(req.rate);
  if (!rate) {
    return [
      { code: 'bad-rational', message: `阅读速率 r 必须是正有理数（如 2、2.5、5/2；收到 ${String(req.rate)}）。` },
    ];
  }

  const n = req.cues.length;
  const m = n * 2;
  const endpointSpecs = req.endpoints ?? [];
  if (endpointSpecs.length !== 0 && endpointSpecs.length !== m) {
    return [
      {
        code: 'bad-endpoints',
        message: `逐端锁定规格数量必须为 ${m}（${n} 句 × 入/出）或省略，收到 ${endpointSpecs.length}。`,
      },
    ];
  }

  const endpoints: NormalizedEndpoint[] = [];
  for (let i = 0; i < n; i += 1) {
    const cue = req.cues[i];
    (['start', 'end'] as const).forEach((edge, k) => {
      const pos = i * 2 + k;
      const spec = endpointSpecs[pos];
      const locked = spec?.locked === true;
      const valueMs = spec?.valueMs ?? null;
      if (locked && valueMs !== null && !Number.isInteger(valueMs)) {
        fatal.push({
          code: 'bad-endpoints',
          cueId: cue.cueId,
          endpoint: edge,
          message: `锁定${labelEndpoint(cue, edge)}的锁点值必须是整数毫秒（收到 ${String(valueMs)}）。`,
        });
      }
      const cap = spec?.maxOffsetMs ?? req.maxOffsetMs;
      if (!isFiniteNonNegOrInf(cap)) {
        fatal.push({
          code: 'bad-endpoints',
          cueId: cue.cueId,
          endpoint: edge,
          message: `${labelEndpoint(cue, edge)}的偏移上限必须是非负整数或 Infinity（收到 ${String(cap)}）。`,
        });
      }
      endpoints.push({
        pos,
        cueIndex: i,
        edge,
        cueId: cue.cueId,
        original: edge === 'start' ? cue.startMs : cue.endMs,
        locked,
        lockValue: locked ? (valueMs ?? (edge === 'start' ? cue.startMs : cue.endMs)) : 0,
        cap,
      });
    });
  }
  if (fatal.length) return fatal;

  const needs = req.cues.map((c) => requiredDurationMs(countReadingGraphemes(c.text), rate, req.minDurationMs));
  const edgeMin: Ms[] = [];
  for (let e = 0; e < m - 1; e += 1) {
    if (e % 2 === 0) edgeMin[e] = needs[e / 2]; // 句内：出-入 >= 所需时长
    else edgeMin[e] = req.minGapMs;            // 句间：后入-前出 >= 最小间隔
  }

  const gridPoints = buildGridPoints(req.segmentStartMs, req.segmentEndMs, req.gridMs);
  const { candidates, costs, issues } = buildCandidateSets(req, endpoints, gridPoints, req.gridMs);

  return {
    n,
    m,
    rate,
    needs,
    edgeMin,
    endpoints,
    candidates,
    costs,
    diagnostics: issues,
    buildOk: issues.length === 0 && candidates.every((cs) => cs.length > 0),
  };
}

// ---------------------------------------------------------------------------
// 容量瓶颈诊断：相邻固定锚点之间的最小需求 vs 可用跨度
// ---------------------------------------------------------------------------

interface Anchor {
  pos: number; // -1 / 0..m-1 / m
  value: Ms;
  kind: 'segment-start' | 'locked' | 'segment-end';
}

function buildCapacityBottlenecks(chain: BuiltChain, req: SpeedCorrectionRequest): CapacityBottleneck[] {
  const anchors: Anchor[] = [{ pos: -1, value: req.segmentStartMs, kind: 'segment-start' }];
  chain.endpoints
    .filter((ep) => ep.locked)
    .forEach((ep) => anchors.push({ pos: ep.pos, value: ep.lockValue, kind: 'locked' }));
  anchors.push({ pos: chain.m, value: req.segmentEndMs, kind: 'segment-end' });
  anchors.sort((a, b) => a.pos - b.pos);

  const out: CapacityBottleneck[] = [];
  for (let a = 0; a < anchors.length - 1; a += 1) {
    const from = anchors[a];
    const to = anchors[a + 1];
    const loEdge = Math.max(0, from.pos);
    const hiEdge = Math.min(to.pos - 1, chain.m - 2);
    const items: CapacityItem[] = [];
    let required = 0;
    for (let e = loEdge; e <= hiEdge; e += 1) {
      required += chain.edgeMin[e];
      if (e % 2 === 0) {
        const ci = e / 2;
        const cue = req.cues[ci];
        const g = countReadingGraphemes(cue.text);
        items.push({
          kind: 'cue-duration',
          cueIndex: ci,
          cueId: cue.cueId,
          ms: chain.needs[ci],
          label: `第 ${ci + 1} 句「${cue.text.replace(/\n/g, ' / ').slice(0, 18) || cue.cueId}」${g} 字素 @ r=${String(req.rate)} 需 ${chain.needs[ci]}ms`,
        });
      } else {
        const ci = (e - 1) / 2;
        items.push({
          kind: 'gap',
          cueIndex: ci,
          ms: req.minGapMs,
          label: `第 ${ci + 1} 句出点 → 第 ${ci + 2} 句入点 最小间隔 ${req.minGapMs}ms`,
        });
      }
    }
    const available = to.value - from.value;
    if (available < required) {
      const fromLabel =
        from.kind === 'segment-start' ? `片段起点 ${from.value}` : `锁定端点 ${from.value}`;
      const toLabel = to.kind === 'segment-end' ? `片段终点 ${to.value}` : `锁定端点 ${to.value}`;
      out.push({
        fromPos: from.pos,
        toPos: to.pos,
        fromValue: from.value,
        toValue: to.value,
        availableMs: available,
        requiredMs: required,
        shortageMs: required - available,
        items,
        label: `${fromLabel} → ${toLabel}`,
      });
    }
  }
  return out;
}

function capacityDiagnostic(b: CapacityBottleneck): CorrectionDiagnostic {
  const detail = b.items.map((it) => `· ${it.label}（${it.ms}ms）`).join('\n');
  return {
    code: 'capacity-insufficient',
    message:
      `容量不足：${b.label} 之间可用跨度仅 ${b.availableMs}ms，而链上时长/间隔约束至少需要 ${b.requiredMs}ms，` +
      `缺口 ${b.shortageMs}ms。\n${detail}\n` +
      `不会删词或降低 r 来凑成功；请扩大片段、放宽锁定/偏移、减小最短时长或间隔（或提高 r，由用户决定）后重试。`,
    bottleneck: b,
  };
}

// ---------------------------------------------------------------------------
// 精确后缀 DP + 字典序最小重建
// ---------------------------------------------------------------------------

interface DpOutcome {
  ok: boolean;
  vector?: Ms[];
  objective?: number;
  transitions: number;
}

function runSuffixDP(chain: BuiltChain): DpOutcome {
  const { m, candidates, costs, edgeMin } = chain;
  const tables: number[][] = new Array(m);
  let transitions = 0;

  tables[m - 1] = costs[m - 1].slice();

  for (let j = m - 2; j >= 0; j -= 1) {
    const curC = candidates[j];
    const nextC = candidates[j + 1];
    const nextF = tables[j + 1];
    const kCur = curC.length;
    const kNext = nextC.length;

    // 后缀最小值 suf[l] = min_{q>=l} F[j+1][q]
    const suf = new Array<number>(kNext + 1).fill(Number.POSITIVE_INFINITY);
    for (let l = kNext - 1; l >= 0; l -= 1) {
      suf[l] = Math.min(nextF[l], suf[l + 1]);
    }

    const fj = new Array<number>(kCur).fill(Number.POSITIVE_INFINITY);
    const d = edgeMin[j];
    let l = 0;
    for (let k = 0; k < kCur; k += 1) {
      const threshold = curC[k] + d;
      while (l < kNext && nextC[l] < threshold) l += 1; // 允许相等（半开/间隔为下界）
      transitions += 1;
      if (l < kNext && Number.isFinite(suf[l])) {
        fj[k] = costs[j][k] + suf[l];
      }
    }
    tables[j] = fj;
  }

  let opt = Number.POSITIVE_INFINITY;
  for (const v of tables[0]) if (v < opt) opt = v;
  if (!Number.isFinite(opt)) return { ok: false, transitions };

  // 字典序最小最优重建：每个位置在「满足与前一端边约束 + F[j][k] 仍等于剩余最优预算」
  // 的候选中取最小时刻（候选已升序，第一个即可）。
  const vector: Ms[] = new Array(m);
  let remaining = opt;
  for (let j = 0; j < m; j += 1) {
    const cs = candidates[j];
    const fj = tables[j];
    const cj = costs[j];
    let chosen = -1;
    for (let k = 0; k < cs.length; k += 1) {
      if (j > 0 && cs[k] - vector[j - 1] < edgeMin[j - 1]) continue;
      if (fj[k] === remaining) {
        chosen = k;
        break;
      }
    }
    if (chosen < 0) return { ok: false, transitions }; // 理论不可达
    vector[j] = cs[chosen];
    remaining -= cj[chosen];
  }

  return { ok: true, vector, objective: opt, transitions };
}

// ---------------------------------------------------------------------------
// 预算回退：逐句最近合法 + 回溯 DFS（不保证最优/字典序）
// ---------------------------------------------------------------------------

interface FallbackOutcome {
  vector: Ms[];
  nodes: number;
}

function greedyBacktrack(chain: BuiltChain, nodeBudget: number): FallbackOutcome | null {
  const { m, candidates, costs, edgeMin } = chain;

  // tail[j] = 选定 x_j 后，剩余边 e=j..m-2 的最小跨度之和
  const tail: Ms[] = new Array(m).fill(0);
  for (let j = m - 2; j >= 0; j -= 1) tail[j] = edgeMin[j] + tail[j + 1];

  // 每个位置按代价（距原值）升序、同时刻按值升序枚举 —— 最近合法优先
  const order: number[][] = candidates.map((cs, j) =>
    cs.map((_, k) => k).sort((ka, kb) => {
      const dCost = costs[j][ka] - costs[j][kb];
      if (dCost !== 0) return dCost;
      return cs[ka] - cs[kb];
    }),
  );

  const vector: Ms[] = new Array(m);
  let nodes = 0;

  const dfs = (j: number): boolean => {
    if (j === m) return true;
    const maxLast = candidates[m - 1][candidates[m - 1].length - 1];
    for (const k of order[j]) {
      nodes += 1;
      if (nodes > nodeBudget) return false;
      const t = candidates[j][k];
      if (j > 0 && t - vector[j - 1] < edgeMin[j - 1]) continue;
      // 安全剪枝：末端最大候选也兜不住剩余最小跨度
      if (maxLast - t < tail[j]) continue;
      vector[j] = t;
      if (dfs(j + 1)) return true;
    }
    return false;
  };

  return dfs(0) ? { vector: vector.slice(), nodes } : null;
}

// ---------------------------------------------------------------------------
// 无解归因探针（在小预算下用放宽约束的 DP 判断瓶颈类型）
// ---------------------------------------------------------------------------

function chainWithRelaxedCandidates(
  chain: BuiltChain,
  req: SpeedCorrectionRequest,
  opts: { grid?: Ms; cap?: Ms },
): BuiltChain | null {
  const grid = opts.grid ?? req.gridMs;
  const capOverride = opts.cap;
  const endpoints = chain.endpoints.map((ep) => ({
    ...ep,
    cap: capOverride ?? ep.cap,
  }));
  const gridPoints = buildGridPoints(req.segmentStartMs, req.segmentEndMs, grid);
  // 网格放宽到 1 时，锁定整数锁点自然落在网格上；直接复用候选构建（issues 仅用于探针成败）
  const { candidates, costs } = buildCandidateSets(req, endpoints, gridPoints, grid);
  if (candidates.some((cs) => cs.length === 0)) return null;
  return { ...chain, candidates, costs };
}

function attributeInfeasibility(chain: BuiltChain, req: SpeedCorrectionRequest): CorrectionDiagnostic[] {
  const out: CorrectionDiagnostic[] = [];
  const span = req.segmentEndMs - req.segmentStartMs;

  // 网格取整归因：跨度不大时用 1ms 网格重跑精确 DP
  if (span <= 120_000) {
    const relaxedGrid = chainWithRelaxedCandidates(chain, req, { grid: 1 });
    if (relaxedGrid && runSuffixDP(relaxedGrid).ok) {
      out.push({
        code: 'grid-quantization',
        message:
          `按 1ms 细网格（忽略当前 ${req.gridMs}ms 候选网格的取整）存在完整可行解；` +
          '当前无解很可能由网格对齐造成，请把网格调小（如 10/1ms）、调整片段起点，或把相关锁定端改为网格点。',
      });
    }
  }

  // 偏移上限归因：去掉全部偏移上限后重跑
  const relaxedCap = chainWithRelaxedCandidates(chain, req, { cap: Number.POSITIVE_INFINITY });
  if (relaxedCap && runSuffixDP(relaxedCap).ok) {
    out.push({
      code: 'offset-cap-blocks',
      message:
        `取消每端 ${req.maxOffsetMs === Number.POSITIVE_INFINITY ? '∞' : `${req.maxOffsetMs}ms`} 偏移上限后存在可行解；` +
        '当前偏移上限（或逐端上限）与所需时长、锁定位置联合冲突，请适当放大气端偏移上限。',
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 行装配与主入口
// ---------------------------------------------------------------------------

function buildRows(req: SpeedCorrectionRequest, chain: BuiltChain, vector: Ms[]): SpeedRow[] {
  return req.cues.map((cue, i) => {
    const graphemes = countReadingGraphemes(cue.text);
    const requiredMs = chain.needs[i];
    const s = vector[i * 2];
    const e = vector[i * 2 + 1];
    const origDur = cue.endMs - cue.startMs;
    const newDur = e - s;
    const epS = chain.endpoints[i * 2];
    const epE = chain.endpoints[i * 2 + 1];
    return {
      cueId: cue.cueId,
      text: cue.text,
      order: i,
      graphemes,
      requiredMs,
      originalStartMs: cue.startMs,
      originalEndMs: cue.endMs,
      newStartMs: s,
      newEndMs: e,
      startOffsetMs: s - cue.startMs,
      endOffsetMs: e - cue.endMs,
      startAbsOffset: Math.abs(s - cue.startMs),
      endAbsOffset: Math.abs(e - cue.endMs),
      originalDurationMs: origDur,
      newDurationMs: newDur,
      originalRatePerSecond: origDur > 0 ? (1000 * graphemes) / origDur : null,
      newRatePerSecond: newDur > 0 ? (1000 * graphemes) / newDur : null,
      startLocked: epS.locked,
      endLocked: epE.locked,
      startLockValueMs: epS.locked ? epS.lockValue : undefined,
      endLockValueMs: epE.locked ? epE.lockValue : undefined,
      durationOk: newDur >= requiredMs,
      gapAfterMs: i < req.cues.length - 1 ? vector[i * 2 + 2] - e : undefined,
    };
  });
}

function emptyStats(chainLike: { m: number; candidates: Ms[][] } | null, budget?: number): SolveStats {
  if (!chainLike) {
    return { endpointCount: 0, candidateCounts: [], totalStates: 0, budget };
  }
  const candidateCounts = chainLike.candidates.map((cs) => cs.length);
  return {
    endpointCount: chainLike.m,
    candidateCounts,
    totalStates: candidateCounts.reduce((a, b) => a + b, 0),
    budget,
  };
}

/**
 * 求解阅读速度校正。
 * 成功时优先返回精确 DP 的全局最优 + 字典序最小平局向量；
 * 仅当候选状态数超过 maxExactStates 预算时，改用贪心回溯给出完整可行候选（optimal=false）。
 */
export function solveSpeedCorrection(req: SpeedCorrectionRequest): SpeedCorrectionResult {
  const fingerprint = computeRequestFingerprint(req);
  const budget = req.maxExactStates ?? DEFAULT_EXACT_STATE_BUDGET;

  const built = buildChain(req);
  if (Array.isArray(built)) {
    return {
      feasible: false,
      optimal: false,
      strategy: 'none',
      rows: [],
      vector: [],
      objectiveMs: 0,
      diagnostics: built,
      certificate: null,
      stats: { endpointCount: 0, candidateCounts: [], totalStates: 0, budget },
      fingerprint,
    };
  }
  const chain = built;
  const stats = emptyStats(chain, budget);

  // 容量瓶颈诊断（锚点跨度核算，永远先算，给出具体缺口）
  const bottlenecks = buildCapacityBottlenecks(chain, req);
  const diagnostics: CorrectionDiagnostic[] = [
    ...chain.diagnostics,
    ...bottlenecks.map(capacityDiagnostic),
  ];

  if (!chain.buildOk) {
    return {
      feasible: false,
      optimal: false,
      strategy: 'none',
      rows: [],
      vector: [],
      objectiveMs: 0,
      diagnostics,
      certificate: null,
      stats,
      fingerprint,
    };
  }

  const objectiveOf = (vector: Ms[]) =>
    vector.reduce((sum, t, j) => sum + Math.abs(t - chain.endpoints[j].original), 0);

  // ---- 精确 DP（预算内） ----
  if (stats.totalStates <= budget) {
    const dp = runSuffixDP(chain);
    stats.dpTransitions = dp.transitions;
    if (dp.ok && dp.vector) {
      const vector = dp.vector;
      const objective = dp.objective ?? objectiveOf(vector);
      const rows = buildRows(req, chain, vector);
      const certificate: CorrectionCertificate = {
        algorithm: 'suffix-dp-lex-min',
        fingerprint,
        objectiveMs: objective,
        optimal: true,
        vector: vector.slice(),
      };
      return {
        feasible: true,
        optimal: true,
        strategy: 'exact-dp',
        rows,
        vector: vector.slice(),
        objectiveMs: objective,
        diagnostics: [],
        certificate,
        stats,
        fingerprint,
      };
    }
    // DP 判定无解：补充归因探针（容量诊断已在 diagnostics 中）
    if (bottlenecks.length === 0) {
      diagnostics.push(...attributeInfeasibility(chain, req));
    }
    return {
      feasible: false,
      optimal: false,
      strategy: 'exact-dp',
      rows: [],
      vector: [],
      objectiveMs: 0,
      diagnostics,
      certificate: null,
      stats,
      fingerprint,
    };
  }

  // ---- 预算用尽：贪心 + 回溯，仅给完整可行候选，不标最优 ----
  stats.exactSkipped = true;
  const fb = greedyBacktrack(chain, FALLBACK_SEARCH_NODE_BUDGET);
  stats.searchNodes = fb?.nodes ?? FALLBACK_SEARCH_NODE_BUDGET;
  if (fb) {
    const vector = fb.vector;
    const objective = objectiveOf(vector);
    const rows = buildRows(req, chain, vector);
    const certificate: CorrectionCertificate = {
      algorithm: 'greedy-backtrack',
      fingerprint,
      objectiveMs: objective,
      optimal: false,
      vector: vector.slice(),
    };
    return {
      feasible: true,
      optimal: false,
      strategy: 'greedy-backtrack',
      rows,
      vector: vector.slice(),
      objectiveMs: objective,
      diagnostics: [],
      certificate,
      stats,
      fingerprint,
    };
  }

  diagnostics.push({
    code: 'search-budget-exhausted',
    message:
      `候选规模 ${stats.totalStates} 超过精确预算 ${budget}，且贪心回溯在 ${FALLBACK_SEARCH_NODE_BUDGET} 个搜索节点内` +
      '未找到完整可行候选。请加粗网格、缩小片段或减少参与句数后重试；当前不提供未经验证的方案。',
  });
  if (bottlenecks.length === 0) diagnostics.push(...attributeInfeasibility(chain, req));
  return {
    feasible: false,
    optimal: false,
    strategy: 'greedy-backtrack',
    rows: [],
    vector: [],
    objectiveMs: 0,
    diagnostics,
    certificate: null,
    stats,
    fingerprint,
  };
}

// ---------------------------------------------------------------------------
// 题面固定算例（同时用于单元测试与 window.__WB__.speedExample 浏览器核验）
// ---------------------------------------------------------------------------

/**
 * 题面标准可行例：两句各 4 字素、r=2、最短 500、间隔 200；
 * 原区间 [0,1000)、[1200,2200)；片段 [0,4200]、网格 100、每端上限 2000；
 * 首入点锁 0（=原值），末出点锁 4200（锁定镜头边界锚点）。
 * 期望唯一最优修整：[0,2000)、[2200,4200)，总偏移 4000ms。
 */
export function canonicalSpeedRequest(): SpeedCorrectionRequest {
  return {
    cues: [
      { cueId: 'canon-a', text: '阅读提速', startMs: 0, endMs: 1000 },
      { cueId: 'canon-b', text: '校正时间', startMs: 1200, endMs: 2200 },
    ],
    segmentStartMs: 0,
    segmentEndMs: 4200,
    gridMs: 100,
    maxOffsetMs: 2000,
    rate: '2',
    minDurationMs: 500,
    minGapMs: 200,
    endpoints: [
      { locked: true, valueMs: 0 },
      { locked: false },
      { locked: false },
      { locked: true, valueMs: 4200 },
    ],
  };
}

export const CANONICAL_EXPECTED_VECTOR: Ms[] = [0, 2000, 2200, 4200];
export const CANONICAL_EXPECTED_OBJECTIVE_MS = 4000;

/**
 * 题面要求的「中间长句被两个锁句夹住」无解例：
 * 左锁句「你好」[0,1000) 两端锁原值（需求 1000，恰好自给）；
 * 中间长句 20 个字素（'长'×20），r=2 → 需 ceil(1000*20/2)=10000ms；
 * 右锁句「再见」[5000,6000) 两端锁原值（需求 1000）。
 * 夹逼容量：左锁句出点 1000 + 间隔 200 ≤ 中句入点；中句出点 ≤ 右锁句入点 5000 - 间隔 200；
 * 中句可用时长至多 (5000-200) - (1000+200) = 3600ms，缺口 6400ms；
 * 该锚点区间总需求 200+10000+200=10400ms，可用跨度 4000ms。
 * 不删词、不降低 r：求解器必须判定无解并列出上述容量明细。
 */
export function trappedMiddleSpeedRequest(): SpeedCorrectionRequest {
  return {
    cues: [
      { cueId: 'lock-left', text: '你好', startMs: 0, endMs: 1000 },
      { cueId: 'long-middle', text: '长'.repeat(20), startMs: 1500, endMs: 4500 },
      { cueId: 'lock-right', text: '再见', startMs: 5000, endMs: 6000 },
    ],
    segmentStartMs: 0,
    segmentEndMs: 6000,
    gridMs: 100,
    maxOffsetMs: 2000,
    rate: '2',
    minDurationMs: 500,
    minGapMs: 200,
    endpoints: [
      { locked: true }, // 左锁句入 = 0（原值）
      { locked: true }, // 左锁句出 = 1000（原值）
      { locked: false },
      { locked: false },
      { locked: true }, // 右锁句入 = 5000（原值）
      { locked: true }, // 右锁句出 = 6000（原值）
    ],
  };
}

export const TRAPPED_EXPECTED_SHORTAGE_MS = 6400;
export const TRAPPED_EXPECTED_REQUIRED_MS = 10400;
export const TRAPPED_EXPECTED_AVAILABLE_MS = 4000;
