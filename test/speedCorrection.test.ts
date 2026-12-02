import { describe, expect, it } from 'vitest';
import { countReadingGraphemes } from '../src/core/grapheme';
import {
  solveSpeedCorrection,
  parsePositiveRational,
  requiredDurationMs,
  computeRequestFingerprint,
  isCertificateFresh,
  buildGridPoints,
  analyzeSpeedCues,
  canonicalSpeedRequest,
  trappedMiddleSpeedRequest,
  CANONICAL_EXPECTED_VECTOR,
  CANONICAL_EXPECTED_OBJECTIVE_MS,
  TRAPPED_EXPECTED_SHORTAGE_MS,
  TRAPPED_EXPECTED_REQUIRED_MS,
  TRAPPED_EXPECTED_AVAILABLE_MS,
  type SpeedCorrectionRequest,
  type SpeedCorrectionResult,
} from '../src/core/speedCorrection';

/** 独立校验一份结果满足全部硬约束（不依赖求解器自身）。 */
function assertSolutionValid(req: SpeedCorrectionRequest, res: SpeedCorrectionResult): void {
  expect(res.feasible).toBe(true);
  const m = req.cues.length * 2;
  expect(res.vector).toHaveLength(m);
  const rate = parsePositiveRational(req.rate)!;
  const grid = buildGridPoints(req.segmentStartMs, req.segmentEndMs, req.gridMs);
  const gridSet = new Set(grid);

  req.cues.forEach((cue, i) => {
    const s = res.vector[i * 2];
    const e = res.vector[i * 2 + 1];
    // 网格 + 片段
    expect(gridSet.has(s), `句${i}入点 ${s} 不在网格/片段内`).toBe(true);
    expect(gridSet.has(e), `句${i}出点 ${e} 不在网格/片段内`).toBe(true);
    // 偏移上限（锁定端同样受上限约束）
    const capS = req.endpoints?.[i * 2]?.maxOffsetMs ?? req.maxOffsetMs;
    const capE = req.endpoints?.[i * 2 + 1]?.maxOffsetMs ?? req.maxOffsetMs;
    expect(Math.abs(s - cue.startMs)).toBeLessThanOrEqual(capS);
    expect(Math.abs(e - cue.endMs)).toBeLessThanOrEqual(capE);
    // 锁定端取锁点
    const specS = req.endpoints?.[i * 2];
    const specE = req.endpoints?.[i * 2 + 1];
    if (specS?.locked) expect(s).toBe(specS.valueMs ?? cue.startMs);
    if (specE?.locked) expect(e).toBe(specE.valueMs ?? cue.endMs);
    // 句内所需时长
    const g = countReadingGraphemes(cue.text);
    const need = requiredDurationMs(g, rate, req.minDurationMs);
    expect(e - s, `句${i}时长 ${e - s} < 需求 ${need}`).toBeGreaterThanOrEqual(need);
    // 原文完整保留
    expect(res.rows[i].text).toBe(cue.text);
  });
  // 句间间隔
  for (let i = 0; i < req.cues.length - 1; i += 1) {
    const gap = res.vector[i * 2 + 2] - res.vector[i * 2 + 1];
    expect(gap, `句间 ${i} 间隔 ${gap} < ${req.minGapMs}`).toBeGreaterThanOrEqual(req.minGapMs);
  }
  // 目标值与向量一致
  const objective = req.cues.reduce(
    (sum, c, i) => sum + Math.abs(res.vector[i * 2] - c.startMs) + Math.abs(res.vector[i * 2 + 1] - c.endMs),
    0,
  );
  expect(res.objectiveMs).toBe(objective);
}

describe('阅读计长（显示字素；空格计入、换行不计）', () => {
  it('中文按字素计数', () => {
    expect(countReadingGraphemes('你好世界')).toBe(4);
  });
  it('空格计入长度', () => {
    expect(countReadingGraphemes('abc')).toBe(3);
    expect(countReadingGraphemes('a b c')).toBe(5); // 3 个字母 + 2 个空格
    expect(countReadingGraphemes('A 句：开始')).toBe(6); // A + 空格 + 句 + ： + 开 + 始
  });
  it('换行（\\n）不计入', () => {
    expect(countReadingGraphemes('第一行\n第二行')).toBe(6);
  });
  it('CRLF 作为一个换行字素整体不计', () => {
    const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });
    const gs = Array.from(segmenter.segment('a\r\nb')).map((p) => p.segment);
    expect(gs).toEqual(['a', '\r\n', 'b']);
    expect(countReadingGraphemes('a\r\nb')).toBe(2);
  });
  it('组合字符簇整体算一个字素', () => {
    expect(countReadingGraphemes('café世界')).toBe(6); // c a f é 世 界
  });
  it('emoji ZWJ 序列整体算一个字素', () => {
    expect(countReadingGraphemes('👨‍👩‍👧')).toBe(1);
    expect(countReadingGraphemes('你好👨‍👩‍👧')).toBe(3);
  });
});

describe('正有理数 r 与精确所需时长', () => {
  it('解析整数 / 小数 / 分数 / number', () => {
    expect(parsePositiveRational('2')?.num).toBe(2n);
    expect(parsePositiveRational('2')?.den).toBe(1n);
    expect(parsePositiveRational('2.5')).toEqual({ num: 5n, den: 2n });
    expect(parsePositiveRational('5/2')).toEqual({ num: 5n, den: 2n });
    expect(parsePositiveRational('.5')).toEqual({ num: 1n, den: 2n });
    expect(parsePositiveRational('2.')).toEqual({ num: 2n, den: 1n });
    expect(parsePositiveRational(0.5)).toEqual({ num: 1n, den: 2n });
  });
  it('非法或非正 r 返回 null', () => {
    expect(parsePositiveRational('0')).toBeNull();
    expect(parsePositiveRational('-2')).toBeNull();
    expect(parsePositiveRational('abc')).toBeNull();
    expect(parsePositiveRational('1/0')).toBeNull();
    expect(parsePositiveRational(Number.NaN)).toBeNull();
  });
  it('题面数值：4 字素 r=2 最短 500 → 2000ms', () => {
    expect(requiredDurationMs(4, parsePositiveRational('2')!, 500)).toBe(2000);
  });
  it('小数速率精确取整（0.1 不出现浮点 ceil 误差）', () => {
    expect(requiredDurationMs(1, parsePositiveRational('0.1')!, 0)).toBe(10000);
    expect(requiredDurationMs(5, parsePositiveRational('2.5')!, 500)).toBe(2000);
    expect(requiredDurationMs(1, parsePositiveRational('1/3')!, 0)).toBe(3000);
  });
  it('最短时长是下界；空文本需求为最短时长', () => {
    expect(requiredDurationMs(0, parsePositiveRational('2')!, 500)).toBe(500);
    expect(requiredDurationMs(4, parsePositiveRational('100')!, 500)).toBe(500);
  });
});

describe('题面标准可行例（两句×4字素）', () => {
  it('精确 DP 得到题面合法修整 [0,2000)、[2200,4200)，总偏移 4000', () => {
    const req = canonicalSpeedRequest();
    const res = solveSpeedCorrection(req);
    expect(res.feasible).toBe(true);
    expect(res.optimal).toBe(true);
    expect(res.strategy).toBe('exact-dp');
    expect(res.vector).toEqual(CANONICAL_EXPECTED_VECTOR);
    expect(res.objectiveMs).toBe(CANONICAL_EXPECTED_OBJECTIVE_MS);
    expect(res.certificate?.optimal).toBe(true);
    expect(res.certificate?.algorithm).toBe('suffix-dp-lex-min');
    assertSolutionValid(req, res);

    expect(res.rows.map((r) => [r.newStartMs, r.newEndMs])).toEqual([
      [0, 2000],
      [2200, 4200],
    ]);
    expect(res.rows.map((r) => r.graphemes)).toEqual([4, 4]);
    expect(res.rows.map((r) => r.requiredMs)).toEqual([2000, 2000]);
    // 速度：原稿 4/1000=4.00 与 4/2200≈1.82；候选均为 2.00 字素/秒（=r）
    expect(res.rows[0].originalRatePerSecond).toBeCloseTo(4, 5);
    expect(res.rows[0].newRatePerSecond).toBeCloseTo(2, 5);
    expect(res.rows[1].newRatePerSecond).toBeCloseTo(2, 5);
    // 偏移明细：0 / +1000 / +1000 / +2000（末出锁点 4200 相对原 2200 恰为上限）
    expect([
      res.rows[0].startOffsetMs,
      res.rows[0].endOffsetMs,
      res.rows[1].startOffsetMs,
      res.rows[1].endOffsetMs,
    ]).toEqual([0, 1000, 1000, 2000]);
    expect(res.rows[0].startLocked).toBe(true);
    expect(res.rows[1].endLocked).toBe(true);
    expect(res.rows[1].endLockValueMs).toBe(4200);
    // 句间间隔恰为 200
    expect(res.rows[0].gapAfterMs).toBe(200);
  });

  it('不把末出点显式锁到 4200、只锁首入 0 时，片段末端+偏移上限同样逼出唯一最优向量', () => {
    // 字面契约编码：锁定端只能取原值（首入 0）；末出由片段 [0,4200] 与 cap 2000 约束
    const req: SpeedCorrectionRequest = {
      ...canonicalSpeedRequest(),
      endpoints: [
        { locked: true, valueMs: 0 },
        { locked: false },
        { locked: false },
        { locked: false },
      ],
    };
    const res = solveSpeedCorrection(req);
    expect(res.feasible).toBe(true);
    expect(res.optimal).toBe(true);
    expect(res.vector).toEqual(CANONICAL_EXPECTED_VECTOR);
    expect(res.objectiveMs).toBe(4000);
    assertSolutionValid(req, res);
  });

  it('指纹随文本/锁/片段/r 变化，旧证书可被判定失效', () => {
    const req = canonicalSpeedRequest();
    const res = solveSpeedCorrection(req);
    expect(isCertificateFresh(res.certificate, req)).toBe(true);

    const changedText: SpeedCorrectionRequest = {
      ...req,
      cues: req.cues.map((c, i) => (i === 0 ? { ...c, text: '阅读速度呀' } : c)),
    };
    expect(computeRequestFingerprint(changedText)).not.toBe(res.fingerprint);
    expect(isCertificateFresh(res.certificate, changedText)).toBe(false);

    const changedLock: SpeedCorrectionRequest = {
      ...req,
      endpoints: req.endpoints!.map((e, i) => (i === 1 ? { ...e, locked: true } : e)),
    };
    expect(isCertificateFresh(res.certificate, changedLock)).toBe(false);

    const changedSegment: SpeedCorrectionRequest = { ...req, segmentEndMs: 4300 };
    expect(isCertificateFresh(res.certificate, changedSegment)).toBe(false);

    const changedRate: SpeedCorrectionRequest = { ...req, rate: '3' };
    expect(isCertificateFresh(res.certificate, changedRate)).toBe(false);
  });
});

describe('字典序平局', () => {
  it('多个同最优向量时取句号顺序起止向量字典序最小 [400,900]', () => {
    // 单句原稿 [450,950)，网格 100（锚 0）：入点 400/500 同为最近（代价 50），
    // 出点 900/1000 同为最近（代价 50），四种组合目标均为 100 且都满足时长约束。
    const req: SpeedCorrectionRequest = {
      cues: [{ cueId: 'tie', text: '字', startMs: 450, endMs: 950 }],
      segmentStartMs: 0,
      segmentEndMs: 1000,
      gridMs: 100,
      maxOffsetMs: Number.POSITIVE_INFINITY,
      rate: '100', // 1 字素需 10ms，远小于任何候选时长
      minDurationMs: 0,
      minGapMs: 0,
    };
    const res = solveSpeedCorrection(req);
    expect(res.feasible).toBe(true);
    expect(res.optimal).toBe(true);
    expect(res.vector).toEqual([400, 900]);
    expect(res.objectiveMs).toBe(100);
  });
});

describe('中间长句被两个锁句夹住的无解例（容量不足）', () => {
  it('给出具体容量缺口 6400ms 与逐项需求，且不删词/不降 r', () => {
    const req = trappedMiddleSpeedRequest();
    // 夹具本身的计数与需求
    expect(countReadingGraphemes(req.cues[1].text)).toBe(20);
    const analysis = analyzeSpeedCues(req);
    expect(analysis[1].requiredMs).toBe(10000);

    const res = solveSpeedCorrection(req);
    expect(res.feasible).toBe(false);
    expect(res.certificate).toBeNull();

    const cap = res.diagnostics.find((d) => d.code === 'capacity-insufficient');
    expect(cap).toBeTruthy();
    expect(cap!.bottleneck).toMatchObject({
      availableMs: TRAPPED_EXPECTED_AVAILABLE_MS,
      requiredMs: TRAPPED_EXPECTED_REQUIRED_MS,
      shortageMs: TRAPPED_EXPECTED_SHORTAGE_MS,
      fromValue: 1000,
      toValue: 5000,
    });
    const items = cap!.bottleneck!.items;
    expect(items.some((it) => it.kind === 'cue-duration' && it.ms === 10000)).toBe(true);
    expect(items.filter((it) => it.kind === 'gap')).toHaveLength(2);
    // 诊断文案把具体数字摆在明面上
    expect(cap!.message).toContain('10400');
    expect(cap!.message).toContain('4000');
    expect(cap!.message).toContain('6400');
    expect(cap!.message).toContain('10000');
    // 原文完整无损（20 个长字仍在请求里）
    expect(req.cues[1].text).toBe('长'.repeat(20));
  });

  it('若把 r 提高到 10（中句需求降到 2000）则同一夹逼结构变为可行——证明无解确实来自容量而非求解器', () => {
    const req = trappedMiddleSpeedRequest();
    req.rate = '10';
    const res = solveSpeedCorrection(req);
    expect(res.feasible).toBe(true);
    expect(res.optimal).toBe(true);
    assertSolutionValid(req, res);
    // 锁定端不动：左 [0,1000)、右 [5000,6000)
    expect(res.vector[0]).toBe(0);
    expect(res.vector[1]).toBe(1000);
    expect(res.vector[4]).toBe(5000);
    expect(res.vector[5]).toBe(6000);
  });
});

describe('锁定 / 网格 / 偏移上限的非法情形', () => {
  it('锁定端原值不在网格上 → locked-off-grid 诊断', () => {
    const req = canonicalSpeedRequest();
    req.endpoints![3] = { locked: true, valueMs: 4250 }; // 网格 100，锚 0：4250 不是网格点
    const res = solveSpeedCorrection(req);
    expect(res.feasible).toBe(false);
    expect(res.diagnostics.some((d) => d.code === 'locked-off-grid')).toBe(true);
  });

  it('锁定锁点偏移超过该端上限 → locked-offset-exceeded', () => {
    const req = canonicalSpeedRequest();
    req.maxOffsetMs = 1500; // 末出锁 4200 vs 原 2200 = 2000 > 1500
    const res = solveSpeedCorrection(req);
    expect(res.feasible).toBe(false);
    expect(res.diagnostics.some((d) => d.code === 'locked-offset-exceeded')).toBe(true);
  });

  it('自由端在偏移窗口内没有网格点 → endpoint-no-candidate', () => {
    const req: SpeedCorrectionRequest = {
      cues: [{ cueId: 'x', text: '字', startMs: 550, endMs: 900 }],
      segmentStartMs: 0,
      segmentEndMs: 1000,
      gridMs: 100,
      maxOffsetMs: 10,
      rate: '100',
      minDurationMs: 0,
      minGapMs: 0,
    };
    const res = solveSpeedCorrection(req);
    expect(res.feasible).toBe(false);
    expect(res.diagnostics.some((d) => d.code === 'endpoint-no-candidate' && d.endpoint === 'start')).toBe(true);
  });

  it('片段起点非 0 时网格以片段起点为锚', () => {
    const req: SpeedCorrectionRequest = {
      cues: [{ cueId: 'anchored', text: '你好', startMs: 1005, endMs: 1205 }],
      segmentStartMs: 1005,
      segmentEndMs: 1305,
      gridMs: 100,
      maxOffsetMs: Number.POSITIVE_INFINITY,
      rate: '100',
      minDurationMs: 0,
      minGapMs: 0,
    };
    expect(buildGridPoints(1005, 1305, 100)).toEqual([1005, 1105, 1205, 1305]);
    const res = solveSpeedCorrection(req);
    expect(res.feasible).toBe(true);
    expect(res.vector).toEqual([1005, 1205]); // 原稿恰在网格上，零偏移最优
    expect(res.objectiveMs).toBe(0);
  });

  it('非法参数（坏 r / 坏网格 / 空句）给出 invalid 诊断而非抛异常', () => {
    const badRate = solveSpeedCorrection({ ...canonicalSpeedRequest(), rate: '不是有理数' });
    expect(badRate.feasible).toBe(false);
    expect(badRate.diagnostics[0].code).toBe('bad-rational');

    const badGrid = solveSpeedCorrection({ ...canonicalSpeedRequest(), gridMs: 0 });
    expect(badGrid.feasible).toBe(false);
    expect(badGrid.diagnostics[0].code).toBe('bad-grid');

    const empty = solveSpeedCorrection({ ...canonicalSpeedRequest(), cues: [] });
    expect(empty.feasible).toBe(false);
    expect(empty.diagnostics[0].code).toBe('empty-cues');
  });
});

describe('计算预算回退（完整可行候选，但不标最优）', () => {
  it('预算极小触发贪心回溯，仍返回满足全部约束的完整候选且 optimal=false', () => {
    const req = canonicalSpeedRequest();
    req.maxExactStates = 1; // 候选状态数 66，必然跳过精确 DP
    const res = solveSpeedCorrection(req);
    expect(res.feasible).toBe(true);
    expect(res.optimal).toBe(false);
    expect(res.strategy).toBe('greedy-backtrack');
    expect(res.certificate?.optimal).toBe(false);
    expect(res.stats.exactSkipped).toBe(true);
    assertSolutionValid(req, res);
    // 该例贪心最近合法链恰好走到题面向量（但证书不承诺最优）
    expect(res.vector).toEqual(CANONICAL_EXPECTED_VECTOR);
  });
});

describe('精确 DP 与暴力枚举对拍（小规模随机实例）', () => {
  function lexLess(a: number[], b: number[]): boolean {
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return a[i] < b[i];
    }
    return false;
  }

  function bruteBest(req: SpeedCorrectionRequest): { vector: number[]; cost: number } | null {
    const rate = parsePositiveRational(req.rate)!;
    const grid = buildGridPoints(req.segmentStartMs, req.segmentEndMs, req.gridMs);
    const cand: number[][] = [];
    const orig: number[] = [];
    for (const c of req.cues) {
      cand.push(grid.filter((t) => Math.abs(t - c.startMs) <= req.maxOffsetMs));
      orig.push(c.startMs);
      cand.push(grid.filter((t) => Math.abs(t - c.endMs) <= req.maxOffsetMs));
      orig.push(c.endMs);
    }
    if (cand.some((cs) => cs.length === 0)) return null;
    const needs = req.cues.map((c) => requiredDurationMs(countReadingGraphemes(c.text), rate, req.minDurationMs));
    const d: number[] = [];
    for (let e = 0; e < cand.length - 1; e += 1) d.push(e % 2 === 0 ? needs[e / 2] : req.minGapMs);

    let best: { vector: number[]; cost: number } | null = null;
    const vec: number[] = new Array(cand.length);
    const rec = (j: number, cost: number): void => {
      if (j === cand.length) {
        const candidate = { vector: vec.slice(), cost };
        if (!best || cost < best.cost || (cost === best.cost && lexLess(candidate.vector, best.vector))) {
          best = candidate;
        }
        return;
      }
      for (const t of cand[j]) {
        if (j > 0 && t - vec[j - 1] < d[j - 1]) continue;
        vec[j] = t;
        rec(j + 1, cost + Math.abs(t - orig[j]));
      }
    };
    rec(0, 0);
    return best;
  }

  // 确定性 LCG，避免随机波动
  let seed = 20261202;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rand() * arr.length)];
  const texts = ['字', '你好', 'a b', '第一行\n第二行', 'café', ''];
  const rates = ['1', '2', '3', '1/2', '2.5'];
  // 小规模网格/片段，保证暴力笛卡尔积可枚举（每端候选 ≤ 5，最多 2 句 4 端）
  const grids = [100, 200];
  const caps = [100, 200, 400, Number.POSITIVE_INFINITY];

  it('40 个随机小实例上 DP 的最优值与字典序向量均与暴力一致', () => {
    for (let caseNo = 0; caseNo < 40; caseNo += 1) {
      const n = 1 + Math.floor(rand() * 2); // 1..2 句
      const segEnd = pick([400, 600, 800]);
      const gridMs = pick(grids);
      const cues: SpeedCorrectionRequest['cues'] = [];
      let cursor = 0;
      for (let i = 0; i < n; i += 1) {
        const start = Math.max(0, Math.min(cursor + Math.floor(rand() * 100), segEnd - 50));
        const dur = pick([100, 200, 300]);
        const end = Math.min(segEnd, start + dur);
        cues.push({
          cueId: `c${caseNo}-${i}`,
          text: pick(texts),
          startMs: start,
          endMs: Math.max(start + 50, end),
        });
        cursor = cues[i].endMs + pick([0, 100]);
      }
      const req: SpeedCorrectionRequest = {
        cues,
        segmentStartMs: 0,
        segmentEndMs: segEnd,
        gridMs,
        maxOffsetMs: pick(caps),
        rate: pick(rates),
        minDurationMs: pick([0, 100]),
        minGapMs: pick([0, 100]),
      };
      const brute = bruteBest(req);
      const res = solveSpeedCorrection(req);
      if (!brute) {
        expect(res.feasible, `case ${caseNo} 暴力无解时 DP 也应无解；req=${JSON.stringify(req)}`).toBe(false);
      } else {
        expect(res.feasible, `case ${caseNo} DP 应可行；req=${JSON.stringify(req)} diag=${res.diagnostics.map((d) => d.code).join(',')}`).toBe(true);
        expect(res.optimal, `case ${caseNo} 应走精确 DP`).toBe(true);
        expect(res.objectiveMs, `case ${caseNo} 目标值`).toBe(brute.cost);
        expect(res.vector, `case ${caseNo} 字典序向量`).toEqual(brute.vector);
        assertSolutionValid(req, res);
      }
    }
  });
});
