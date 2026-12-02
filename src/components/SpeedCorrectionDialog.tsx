import { useMemo, useState } from 'react';
import type { Cue } from '../core/types';
import { sortCuesByStart } from '../core/time';
import {
  solveSpeedCorrection,
  analyzeSpeedCues,
  parsePositiveRational,
  computeRequestFingerprint,
  formatRatePerSecond,
  type SpeedCorrectionRequest,
  type SpeedCorrectionResult,
  type SpeedEndpointSpec,
} from '../core/speedCorrection';

interface SpeedCorrectionDialogProps {
  cues: readonly Cue[];
  mediaDurationMs: number;
  onCancel: () => void;
  onConfirm: (payload: { request: SpeedCorrectionRequest; result: SpeedCorrectionResult }) => void;
}

interface FormDraft {
  rate: string;
  minDurationMs: string;
  minGapMs: string;
  segmentStartMs: string;
  segmentEndMs: string;
  gridMs: string;
  maxOffsetMs: string;
}

interface LockDraft {
  locked: boolean;
  value: string;
}
type LocksDraft = Record<string, LockDraft>;

const lockKey = (cueId: string, edge: 'start' | 'end'): string => `${cueId}#${edge}`;

function makeInitialForm(first: Cue | undefined, last: Cue | undefined): FormDraft {
  return {
    rate: '2',
    minDurationMs: '500',
    minGapMs: '200',
    gridMs: '100',
    maxOffsetMs: '2000',
    segmentStartMs: String(first?.startMs ?? 0),
    segmentEndMs: String(last?.endMs ?? 0),
  };
}

function parseNonNegInt(raw: string): number | null {
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}

interface BuildOk {
  ok: true;
  request: SpeedCorrectionRequest;
}
interface BuildFail {
  ok: false;
  errors: string[];
}
type BuildResult = BuildOk | BuildFail;

/** 把表单草稿 + 锁定草稿 + 作用域句构建成求解请求；任何数值非法都返回逐条错误。 */
function buildRequest(form: FormDraft, locks: LocksDraft, scope: readonly Cue[]): BuildResult {
  const errors: string[] = [];
  const rate = parsePositiveRational(form.rate);
  if (!rate) errors.push(`阅读速率 r 必须是正有理数（如 2、2.5、5/2；当前「${form.rate}」）`);

  const minDurationMs = parseNonNegInt(form.minDurationMs);
  if (minDurationMs === null) errors.push('每句最短时长必须是非负整数毫秒');
  const minGapMs = parseNonNegInt(form.minGapMs);
  if (minGapMs === null) errors.push('句间最小间隔必须是非负整数毫秒');
  const gridMs = parseNonNegInt(form.gridMs);
  if (gridMs === null || gridMs < 1) errors.push('候选网格步长必须是 ≥1 的整数毫秒');
  const maxOffsetMs = parseNonNegInt(form.maxOffsetMs);
  if (maxOffsetMs === null) errors.push('每端最大允许偏移必须是非负整数毫秒');
  const segmentStartMs = parseNonNegInt(form.segmentStartMs);
  if (segmentStartMs === null) errors.push('片段起点必须是非负整数毫秒');
  const segmentEndMs = parseNonNegInt(form.segmentEndMs);
  if (segmentEndMs === null) errors.push('片段终点必须是非负整数毫秒');
  if (
    segmentStartMs !== null && segmentEndMs !== null && segmentEndMs < segmentStartMs
  ) {
    errors.push(`片段终点 ${segmentEndMs} 不能小于起点 ${segmentStartMs}`);
  }

  if (scope.length === 0) errors.push('作用域内没有字幕句');
  if (errors.length > 0) return { ok: false, errors };

  const endpoints: SpeedEndpointSpec[] = [];
  for (const cue of scope) {
    (['start', 'end'] as const).forEach((edge) => {
      const key = lockKey(cue.id, edge);
      const draft = locks[key];
      const original = edge === 'start' ? cue.startMs : cue.endMs;
      if (draft?.locked) {
        const lv = parseNonNegInt(draft.value);
        if (lv === null) {
          errors.push(`「${cue.text.slice(0, 12) || cue.id}」${edge === 'start' ? '入' : '出'}点锁点必须是整数毫秒`);
          endpoints.push({ locked: true, valueMs: original });
        } else {
          endpoints.push({ locked: true, valueMs: lv });
        }
      } else {
        endpoints.push({ locked: false });
      }
    });
  }
  if (errors.length > 0) return { ok: false, errors };

  const request: SpeedCorrectionRequest = {
    cues: scope.map((c) => ({ cueId: c.id, text: c.text, startMs: c.startMs, endMs: c.endMs })),
    segmentStartMs: segmentStartMs as number,
    segmentEndMs: segmentEndMs as number,
    gridMs: gridMs as number,
    maxOffsetMs: maxOffsetMs as number,
    rate: form.rate.trim(),
    minDurationMs: minDurationMs as number,
    minGapMs: minGapMs as number,
    endpoints,
  };
  return { ok: true, request };
}

interface CertState {
  request: SpeedCorrectionRequest;
  result: SpeedCorrectionResult;
}

function signedMs(v: number): string {
  return v > 0 ? `+${v}` : String(v);
}

/**
 * 阅读速度校正对话框：参数/锁定/片段 → 精确 DP 证书 → 候选与原稿并排对比。
 * 只有点击「重新计算」才签发新证书；任何表单改动都会让旧证书标记失效且禁止提交，
 * 确认时整段一次性替换，取消/关闭完全不动原稿。
 */
export function SpeedCorrectionDialog({ cues, mediaDurationMs, onCancel, onConfirm }: SpeedCorrectionDialogProps) {
  const ordered = useMemo(() => sortCuesByStart(cues), [cues]);
  const [fromId, setFromId] = useState<string>(() => ordered[0]?.id ?? '');
  const [toId, setToId] = useState<string>(() => ordered[ordered.length - 1]?.id ?? '');

  const scope = useMemo(() => {
    const fi = ordered.findIndex((c) => c.id === fromId);
    const ti = ordered.findIndex((c) => c.id === toId);
    if (fi < 0 || ti < 0) return ordered;
    const [a, b] = fi <= ti ? [fi, ti] : [ti, fi];
    return ordered.slice(a, b + 1);
  }, [ordered, fromId, toId]);

  const [form, setForm] = useState<FormDraft>(() => makeInitialForm(ordered[0], ordered[ordered.length - 1]));
  const [locks, setLocks] = useState<LocksDraft>({});
  const [cert, setCert] = useState<CertState | null>(() => {
    const built = buildRequest(makeInitialForm(ordered[0], ordered[ordered.length - 1]), {}, ordered);
    return built.ok ? { request: built.request, result: solveSpeedCorrection(built.request) } : null;
  });

  const currentBuild = useMemo(() => buildRequest(form, locks, scope), [form, locks, scope]);
  const formErrors = currentBuild.ok ? [] : currentBuild.errors;
  const currentFingerprint = currentBuild.ok ? computeRequestFingerprint(currentBuild.request) : null;
  const stale = !!cert && currentFingerprint !== null && cert.result.fingerprint !== currentFingerprint;
  const result = cert?.result ?? null;

  const setField = (key: keyof FormDraft) => (value: string) => setForm((f) => ({ ...f, [key]: value }));

  const recalc = () => {
    if (!currentBuild.ok) return;
    setCert({ request: currentBuild.request, result: solveSpeedCorrection(currentBuild.request) });
  };

  const changeScope = (nextFrom: string, nextTo: string) => {
    setFromId(nextFrom);
    setToId(nextTo);
    const fi = ordered.findIndex((c) => c.id === nextFrom);
    const ti = ordered.findIndex((c) => c.id === nextTo);
    let nextScope = ordered;
    if (fi >= 0 && ti >= 0) {
      const [a, b] = fi <= ti ? [fi, ti] : [ti, fi];
      nextScope = ordered.slice(a, b + 1);
    }
    const nextForm: FormDraft = {
      ...form,
      segmentStartMs: String(nextScope[0]?.startMs ?? 0),
      segmentEndMs: String(nextScope[nextScope.length - 1]?.endMs ?? 0),
    };
    setForm(nextForm);
    const built = buildRequest(nextForm, locks, nextScope);
    if (built.ok) setCert({ request: built.request, result: solveSpeedCorrection(built.request) });
  };

  const toggleLock = (key: string, original: number) => {
    setLocks((prev) => {
      const cur = prev[key];
      if (cur?.locked) return { ...prev, [key]: { locked: false, value: cur.value } };
      const initialValue = cur?.value?.trim() ? cur.value : String(original);
      return { ...prev, [key]: { locked: true, value: initialValue } };
    });
  };

  const setLockValue = (key: string, value: string) => {
    setLocks((prev) => ({ ...prev, [key]: { locked: true, value } }));
  };

  const lockOuterEnds = () => {
    if (scope.length === 0) return;
    const first = scope[0];
    const last = scope[scope.length - 1];
    setLocks((prev) => ({
      ...prev,
      [lockKey(first.id, 'start')]: { locked: true, value: String(first.startMs) },
      [lockKey(last.id, 'end')]: { locked: true, value: String(last.endMs) },
    }));
  };

  const unlockAll = () => setLocks({});

  const canConfirm = !!cert && !!result && result.feasible && !stale && currentBuild.ok;
  const segEndNum = parseNonNegInt(form.segmentEndMs);
  const segmentBeyondMedia = mediaDurationMs > 0 && segEndNum !== null && segEndNum > mediaDurationMs;
  const analysis = cert ? analyzeSpeedCues(cert.request) : [];

  return (
    <div className="modal-overlay" data-testid="speed-dialog" role="dialog" aria-modal="true" aria-label="阅读速度校正">
      <div className="modal modal-xwide speed-modal">
        <header className="modal-header">
          <h2>⏱ 阅读速度校正（整段时间重排）</h2>
          <button type="button" className="icon-btn" onClick={onCancel} aria-label="取消">✕</button>
        </header>

        <div className="modal-body">
          <p className="modal-lead">
            按<strong>显示字素</strong>计长（空格计入、换行不计；组合字符/emoji 簇算一个字素）。
            每句所需时长 = <code>max(最短时长, ⌈1000 × 字素数 / r⌉)</code>，r 为正有理数。
            所有新时刻落在「片段起点 + 网格整数倍」上；目标是所有端点相对原稿的绝对偏移总和最小，
            平局按句序起止向量字典序最小。<strong>保持句序与完整原文，不删词、不降低 r</strong>。
          </p>

          {ordered.length === 0 ? (
            <div className="reject-box" data-testid="speed-empty">
              <strong>工程中还没有字幕</strong>
              <p>请先新增字幕或载入规范示例，再使用阅读速度校正。</p>
            </div>
          ) : (
            <>
              <section className="speed-param-panel" aria-label="校正参数">
                <div className="speed-scope-row">
                  <label className="speed-field speed-scope-field">
                    <span className="field-label">作用范围（连续句段：起始句）</span>
                    <select
                      className="speed-select"
                      data-testid="speed-scope-from"
                      value={fromId}
                      onChange={(e) => changeScope(e.target.value, toId)}
                    >
                      {ordered.map((c, i) => (
                        <option key={c.id} value={c.id}>
                          {i + 1}. {c.text.replace(/\n/g, ' / ').slice(0, 18) || c.id} [{c.startMs}–{c.endMs}]
                        </option>
                      ))}
                    </select>
                  </label>
                  <span className="speed-scope-arrow">→</span>
                  <label className="speed-field speed-scope-field">
                    <span className="field-label">结束句</span>
                    <select
                      className="speed-select"
                      data-testid="speed-scope-to"
                      value={toId}
                      onChange={(e) => changeScope(fromId, e.target.value)}
                    >
                      {ordered.map((c, i) => (
                        <option key={c.id} value={c.id}>
                          {i + 1}. {c.text.replace(/\n/g, ' / ').slice(0, 18) || c.id} [{c.startMs}–{c.endMs}]
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="speed-scope-actions">
                    <button type="button" className="btn btn-secondary btn-sm" data-testid="speed-lock-outer" onClick={lockOuterEnds}>
                      🔒 锁定首入/末出（按原值）
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm" data-testid="speed-unlock-all" onClick={unlockAll}>
                      全部解锁
                    </button>
                  </div>
                </div>

                <div className="speed-param-grid">
                  <label className="speed-field">
                    <span className="field-label">阅读速率 r（字素/秒，正有理数）</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      className={parsePositiveRational(form.rate) ? '' : 'invalid'}
                      data-testid="speed-rate"
                      value={form.rate}
                      placeholder="如 2、2.5、5/2"
                      onChange={(e) => setField('rate')(e.target.value)}
                    />
                    <span className="field-meta">候选速度不得超过 r；如题面例 r=2</span>
                  </label>
                  <label className="speed-field">
                    <span className="field-label">每句最短时长（ms）</span>
                    <input type="number" min={0} step={1} className={parseNonNegInt(form.minDurationMs) === null ? 'invalid' : ''}
                      data-testid="speed-min-duration" value={form.minDurationMs}
                      onChange={(e) => setField('minDurationMs')(e.target.value)} />
                  </label>
                  <label className="speed-field">
                    <span className="field-label">句间最小间隔（ms）</span>
                    <input type="number" min={0} step={1} className={parseNonNegInt(form.minGapMs) === null ? 'invalid' : ''}
                      data-testid="speed-gap" value={form.minGapMs}
                      onChange={(e) => setField('minGapMs')(e.target.value)} />
                  </label>
                  <label className="speed-field">
                    <span className="field-label">片段起点（ms，网格锚点）</span>
                    <input type="number" min={0} step={1} className={parseNonNegInt(form.segmentStartMs) === null ? 'invalid' : ''}
                      data-testid="speed-seg-start" value={form.segmentStartMs}
                      onChange={(e) => setField('segmentStartMs')(e.target.value)} />
                  </label>
                  <label className="speed-field">
                    <span className="field-label">片段终点（ms）</span>
                    <input type="number" min={0} step={1}
                      className={parseNonNegInt(form.segmentEndMs) === null || formErrors.some((e) => e.includes('片段终点')) ? 'invalid' : ''}
                      data-testid="speed-seg-end" value={form.segmentEndMs}
                      onChange={(e) => setField('segmentEndMs')(e.target.value)} />
                    {segmentBeyondMedia && (
                      <span className="field-error" data-testid="speed-seg-beyond-media">
                        片段终点 {form.segmentEndMs}ms 超过媒体时长 {mediaDurationMs}ms，提交时轨道校验会拦截
                      </span>
                    )}
                  </label>
                  <label className="speed-field">
                    <span className="field-label">候选网格步长（ms）</span>
                    <input type="number" min={1} step={1} className={parseNonNegInt(form.gridMs) === null || (parseNonNegInt(form.gridMs) ?? 0) < 1 ? 'invalid' : ''}
                      data-testid="speed-grid" value={form.gridMs}
                      onChange={(e) => setField('gridMs')(e.target.value)} />
                    <span className="field-meta">新时刻 = 片段起点 + k×网格</span>
                  </label>
                  <label className="speed-field">
                    <span className="field-label">每端相对原值最大偏移（ms）</span>
                    <input type="number" min={0} step={1} className={parseNonNegInt(form.maxOffsetMs) === null ? 'invalid' : ''}
                      data-testid="speed-cap" value={form.maxOffsetMs}
                      onChange={(e) => setField('maxOffsetMs')(e.target.value)} />
                  </label>
                </div>

                {formErrors.length > 0 && (
                  <div className="speed-form-errors" data-testid="speed-form-error">
                    {formErrors.map((e, i) => <p key={i} className="field-error">· {e}</p>)}
                  </div>
                )}

                <details className="speed-locks-details" open>
                  <summary>逐端锁定与锁点值（锁定端只能取锁点；默认锁点=原稿值）</summary>
                  <div className="speed-locks" data-testid="speed-locks">
                    {scope.flatMap((cue) => (['start', 'end'] as const).map((edge) => {
                      const key = lockKey(cue.id, edge);
                      const draft = locks[key];
                      const locked = draft?.locked === true;
                      const original = edge === 'start' ? cue.startMs : cue.endMs;
                      return (
                        <div key={key} className={`speed-lock-row ${locked ? 'on' : ''}`}>
                          <button
                            type="button"
                            className={`lock-toggle ${locked ? 'locked' : ''}`}
                            data-testid={`speed-lock-toggle-${cue.id}-${edge}`}
                            aria-pressed={locked}
                            title={locked ? '点击解锁' : '锁定该端点'}
                            onClick={() => toggleLock(key, original)}
                          >
                            {locked ? '🔒' : '🔓'}
                          </button>
                          <span className="speed-lock-label">
                            {edge === 'start' ? '入点' : '出点'} · {cue.text.replace(/\n/g, ' / ').slice(0, 14) || cue.id}
                            <span className="muted">（原稿 {original}ms）</span>
                          </span>
                          <input
                            type="number"
                            step={1}
                            className="speed-lock-value"
                            data-testid={`speed-lock-value-${cue.id}-${edge}`}
                            disabled={!locked}
                            aria-label={`${cue.id} ${edge} 锁点毫秒`}
                            value={draft?.value ?? String(original)}
                            onChange={(e) => setLockValue(key, e.target.value)}
                          />
                        </div>
                      );
                    }))}
                  </div>
                </details>

                <div className="speed-recalc-row">
                  <button type="button" className="btn btn-secondary" data-testid="speed-recalc" onClick={recalc} disabled={!currentBuild.ok}>
                    🔄 重新计算并签发证书
                  </button>
                  <span className="field-meta">修改任一参数或锁定后，旧证书立即失效，需重新计算才能提交。</span>
                </div>

                {stale && (
                  <div className="speed-stale" data-testid="speed-stale" role="alert">
                    ⚠ 当前表格是<strong>旧证书</strong>（指纹 {cert?.result.fingerprint.slice(0, 12)}）的结果；
                    表单/锁定/片段已变化，旧证书已失效，不能提交。请点击「重新计算」。
                  </div>
                )}
              </section>

              {cert && result && !result.feasible && (
                <section className="speed-infeasible" data-testid="speed-infeasible">
                  <h3>未找到满足全部约束的合法修整</h3>
                  {result.diagnostics.map((d, i) => (
                    <div key={`${d.code}-${i}`} className={`speed-diag speed-diag-${d.code}`} data-testid="speed-diag" data-code={d.code}>
                      <p className="speed-diag-msg">{d.message}</p>
                      {d.bottleneck && (
                        <ul className="speed-cap-items" data-testid="speed-cap-items">
                          {d.bottleneck.items.map((it, j) => (
                            <li key={j}>
                              <span className={`cap-kind cap-kind-${it.kind}`}>{it.kind === 'cue-duration' ? '句时长' : '句间隔'}</span>
                              {it.label} —— 需求 <strong>{it.ms}ms</strong>
                            </li>
                          ))}
                          <li className="cap-total">
                            锚点区间 {d.bottleneck.label}：可用 {d.bottleneck.availableMs}ms / 需求 {d.bottleneck.requiredMs}ms /
                            缺口 <strong className="error-text">{d.bottleneck.shortageMs}ms</strong>
                          </li>
                        </ul>
                      )}
                    </div>
                  ))}
                  <div className="speed-analysis-wrap">
                    <table className="preview-table speed-analysis-table" data-testid="speed-analysis">
                      <thead>
                        <tr><th>句</th><th>字素</th><th>所需时长</th><th>原稿区间</th><th>原稿速度（字素/秒）</th></tr>
                      </thead>
                      <tbody>
                        {analysis.map((a) => (
                          <tr key={a.cueId} data-testid="speed-analysis-row" data-cue-id={a.cueId}>
                            <td className="preview-text">{a.text.replace(/\n/g, ' / ')}</td>
                            <td className="mono">{a.graphemes}</td>
                            <td className="mono">{a.requiredMs}ms</td>
                            <td className="mono">{cert.request.cues.find((c) => c.cueId === a.cueId)?.startMs}–{cert.request.cues.find((c) => c.cueId === a.cueId)?.endMs}</td>
                            <td className="mono">{formatRatePerSecond(a.originalRatePerSecond)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="muted">不会删词或降低 r 来凑成功；请按上面的容量明细扩大片段、放宽锁定/偏移，或调整最短时长/间隔/r 后重新计算。</p>
                </section>
              )}

              {cert && result && result.feasible && (
                <section className="speed-result">
                  <div className={`speed-cert-bar ${result.optimal ? 'cert-optimal' : 'cert-preview'}`} data-testid="speed-cert-bar">
                    {result.optimal ? (
                      <span className="tag tag-primary" data-testid="speed-optimal">✓ 精确最优证书（后缀 DP · 字典序平局最小）</span>
                    ) : (
                      <span className="tag tag-warn" data-testid="speed-nonoptimal">⚠ 完整可行候选（计算预算回退 · 未证明最优）</span>
                    )}
                    <span>端点总偏移 <strong className="mono" data-testid="speed-objective">{result.objectiveMs}</strong>ms</span>
                    <span className="speed-cert-fp">证书 <code data-testid="speed-cert-fp">{result.fingerprint.slice(0, 16)}</code></span>
                    <span className="muted speed-stats">
                      端点 {result.stats.endpointCount} · 候选状态 {result.stats.totalStates} ·{' '}
                      {result.strategy === 'exact-dp'
                        ? `DP 转移 ${result.stats.dpTransitions ?? 0}`
                        : `回溯节点 ${result.stats.searchNodes ?? 0}`}
                    </span>
                  </div>

                  <div className="preview-table-wrap speed-table-wrap">
                    <table className="preview-table speed-table" data-testid="speed-table">
                      <thead>
                        <tr>
                          <th>句 / 完整原文</th>
                          <th>字素<br />（计长）</th>
                          <th>所需<br />时长</th>
                          <th>原稿并排</th>
                          <th>校正候选并排</th>
                          <th>偏移（入 / 出）</th>
                          <th>被锁端</th>
                        </tr>
                      </thead>
                      <tbody>
                        {result.rows.map((row) => (
                          <tr key={row.cueId} className="speed-row" data-testid="speed-row" data-cue-id={row.cueId}>
                            <td className="preview-text speed-text-cell">
                              <p className="speed-text" title={row.text}>{row.text.replace(/\n/g, ' / ')}</p>
                              <span className="muted speed-order">第 {row.order + 1} 句</span>
                            </td>
                            <td className="mono speed-num" data-testid={`speed-graphemes-${row.cueId}`}>{row.graphemes}</td>
                            <td className="mono speed-num">{row.requiredMs}ms</td>
                            <td className="speed-time-cell">
                              <div className="mono speed-interval" data-testid={`speed-old-${row.cueId}`}>
                                {row.originalStartMs}–{row.originalEndMs}
                              </div>
                              <div className="speed-rate-line">
                                速度 <span className="mono">{formatRatePerSecond(row.originalRatePerSecond)}</span>
                                <span className="muted"> 字素/秒 · 时长 {row.originalDurationMs}ms</span>
                              </div>
                            </td>
                            <td className="speed-time-cell speed-new-cell">
                              <div className="mono speed-interval speed-new-interval" data-testid={`speed-new-${row.cueId}`}>
                                {row.newStartMs}–{row.newEndMs}
                              </div>
                              <div className="speed-rate-line">
                                速度 <span className="mono">{formatRatePerSecond(row.newRatePerSecond)}</span>
                                <span className="muted"> 字素/秒 · 时长 {row.newDurationMs}ms</span>
                              </div>
                              {!row.durationOk && <span className="field-error">时长不足</span>}
                            </td>
                            <td className="mono speed-offset-cell" data-testid={`speed-offset-${row.cueId}`}>
                              <span className={`offset-chip ${row.startAbsOffset === 0 ? 'offset-zero' : row.startOffsetMs > 0 ? 'delta-forward' : 'delta-backward'}`}>
                                入 {signedMs(row.startOffsetMs)}
                              </span>
                              <span className={`offset-chip ${row.endAbsOffset === 0 ? 'offset-zero' : row.endOffsetMs > 0 ? 'delta-forward' : 'delta-backward'}`}>
                                出 {signedMs(row.endOffsetMs)}
                              </span>
                              {row.gapAfterMs !== undefined && (
                                <div className="speed-gap-line muted">与下句间隔 {row.gapAfterMs}ms</div>
                              )}
                            </td>
                            <td className="speed-lock-cell">
                              {row.startLocked && (
                                <span className="tag tag-primary speed-lock-tag" data-testid={`speed-lock-badge-${row.cueId}-start`}>
                                  🔒 入 {row.startLockValueMs}
                                </span>
                              )}
                              {row.endLocked && (
                                <span className="tag tag-primary speed-lock-tag" data-testid={`speed-lock-badge-${row.cueId}-end`}>
                                  🔒 出 {row.endLockValueMs}
                                </span>
                              )}
                              {!row.startLocked && !row.endLocked && <span className="muted">无</span>}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="preview-summary">
                    候选全部满足网格、片段、偏移上限、锁定、所需时长与句间间隔；确认后对选中的 {scope.length} 句
                    <strong>一次性原子替换</strong>入出点（单个撤销步，可 Ctrl+Z），范围外字幕与全部原文不变。
                  </p>
                </section>
              )}
            </>
          )}
        </div>

        <footer className="modal-footer">
          <button type="button" className="btn btn-ghost" data-testid="speed-cancel" onClick={onCancel}>
            取消（不动原稿）
          </button>
          <button
            type="button"
            className="btn btn-primary"
            data-testid="speed-confirm"
            disabled={!canConfirm}
            onClick={() => cert && canConfirm && onConfirm(cert)}
            title={stale ? '旧证书已失效，请重新计算' : !result?.feasible ? '当前无可行方案' : '确认整段替换'}
          >
            {result && result.feasible
              ? result.optimal
                ? `确认整段替换（${scope.length} 句 · 总偏移 ${result.objectiveMs}ms）`
                : `确认应用可行候选（${scope.length} 句 · 未证明最优）`
              : '确认整段替换'}
          </button>
        </footer>
      </div>
    </div>
  );
}
