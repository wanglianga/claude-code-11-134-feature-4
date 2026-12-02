// 阅读速度校正功能的真实浏览器端到端验证脚本（可选开发依赖，不属于应用运行时）。
//
// 用法（与 browser-check.mjs 相同的外置 Playwright 方式）：
//   终端 A：npm run build && npm run preview   （默认 http://127.0.0.1:4173）
//   终端 B：
//     mkdir -p /tmp/wb-e2e && cd /tmp/wb-e2e && npm init -y
//     npm i playwright@1.49.1
//     npx playwright install chromium
//     cp /workspace/134-feature-4/e2e/speed-correction-check.mjs ./speed-correction-check.mjs
//     node speed-correction-check.mjs
//
// 环境变量：WB_URL（默认 http://127.0.0.1:4173）、WB_SHOT_DIR、CHROME_BIN。
// 脚本同时核验：window.__WB__.speedCorrect/speedExample 的题面可行例与夹逼无解例、
// 预算回退不标最优，以及真实 UI 上的参数→旧证书失效→重新计算→并排对比→整段替换→撤销→取消。
import { chromium } from 'playwright';
import fs from 'node:fs';

const BASE = process.env.WB_URL || 'http://127.0.0.1:4173';
const SHOT_DIR = process.env.WB_SHOT_DIR || '/tmp/wb-e2e/shots-speed';
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond, extra: String(extra) });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ::  ' + extra : ''}`);
  if (!cond) process.exitCode = 1;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const launchOpts = {
  headless: true,
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb'],
};
if (process.env.CHROME_BIN) launchOpts.executablePath = process.env.CHROME_BIN;
const browser = await chromium.launch(launchOpts);
const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 1 });
const page = await context.newPage();

const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push('PAGEERROR: ' + e.message));

const state = async () => page.evaluate(() => window.__WB__.getState());

try {
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-testid=welcome-overlay]', { timeout: 15000 });
  check('欢迎页渲染', await page.locator('[data-testid=welcome-overlay]').isVisible());

  // ---------- A. 核心求解器 API：题面标准可行例 ----------
  const canonReq = await page.evaluate(() => window.__WB__.speedExample('canonical'));
  const canonRes = await page.evaluate((req) => window.__WB__.speedCorrect(req), canonReq);
  check(
    'API 题面例精确向量 [0,2000,2200,4200]',
    canonRes.feasible === true && canonRes.optimal === true &&
      JSON.stringify(canonRes.vector) === '[0,2000,2200,4200]',
    JSON.stringify(canonRes.vector),
  );
  check('API 题面例总偏移 4000ms', canonRes.objectiveMs === 4000, `obj=${canonRes.objectiveMs}`);
  check('API 题面例证书为精确最优且带指纹',
    canonRes.certificate?.optimal === true && canonRes.certificate.algorithm === 'suffix-dp-lex-min' &&
      typeof canonRes.fingerprint === 'string' && canonRes.fingerprint.length === 16);
  check('API 题面例每行速度=2.00 且偏移 [0,1000,1000,2000]',
    canonRes.rows[0].newRatePerSecond.toFixed(2) === '2.00' &&
    canonRes.rows[1].newRatePerSecond.toFixed(2) === '2.00' &&
    JSON.stringify(canonRes.rows.map((r) => [r.startOffsetMs, r.endOffsetMs])) === '[[0,1000],[1000,2000]]');

  // ---------- B. 核心求解器 API：中间长句被两锁句夹住的无解例 ----------
  const trapReq = await page.evaluate(() => window.__WB__.speedExample('trapped'));
  const trapRes = await page.evaluate((req) => window.__WB__.speedCorrect(req), trapReq);
  const cap = trapRes.diagnostics.find((d) => d.code === 'capacity-insufficient');
  check('API 夹逼例判定无解', trapRes.feasible === false && trapRes.certificate === null);
  check(
    'API 夹逼容量数字：可用4000/需求10400/缺口6400',
    !!cap && cap.bottleneck.availableMs === 4000 &&
      cap.bottleneck.requiredMs === 10400 && cap.bottleneck.shortageMs === 6400,
    cap ? JSON.stringify(cap.bottleneck && { a: cap.bottleneck.availableMs, r: cap.bottleneck.requiredMs, s: cap.bottleneck.shortageMs }) : 'no-cap',
  );
  check('API 夹逼明细含中句 20 字素需求 10000ms 与两条 200ms 间隔',
    !!cap && cap.bottleneck.items.some((i) => i.kind === 'cue-duration' && i.ms === 10000) &&
      cap.bottleneck.items.filter((i) => i.kind === 'gap').length === 2);
  check('API 夹逼诊断文案列出具体缺口且不删词（请求文本仍为20个长字）',
    !!cap && cap.message.includes('6400') && cap.message.includes('10000') &&
      trapReq.cues[1].text === '长'.repeat(20));

  // ---------- C. 预算回退：完整可行候选但不标最优 ----------
  const fbReq = { ...canonReq, maxExactStates: 1 };
  const fbRes = await page.evaluate((req) => window.__WB__.speedCorrect(req), fbReq);
  check('预算超限时回退贪心回溯给出完整可行候选',
    fbRes.feasible === true && fbRes.optimal === false && fbRes.strategy === 'greedy-backtrack',
    `feasible=${fbRes.feasible} optimal=${fbRes.optimal} strategy=${fbRes.strategy}`);
  check('回退候选满足题面约束且向量正确',
    JSON.stringify(fbRes.vector) === '[0,2000,2200,4200]' && fbRes.certificate?.optimal === false);

  // ---------- D. 真实 UI：题面标准例工程 → 对话框 → 证书失效 → 重算 → 确认 → 撤销 ----------
  await page.click('[data-testid=welcome-sample]');
  await page.waitForFunction(
    () => { const s = window.__WB__?.getState(); return s && s.cues.length === 2 && s.durationMs > 4000; },
    null, { timeout: 90000 },
  );
  await page.waitForFunction(() => window.__WB__.getState().fontReady === true, null, { timeout: 15000 }).catch(() => {});
  await sleep(600);

  await page.evaluate(() => window.__WB__.loadSpeedExample());
  await page.waitForFunction(
    () => { const s = window.__WB__?.getState(); return s && s.cues.length === 2 && s.cues[0].id === 'speed-canon-a'; },
    null, { timeout: 30000 },
  );
  await sleep(400);
  let st = await state();
  check('题面例工程原文时刻',
    st.cues.map((c) => `${c.id},${c.startMs},${c.endMs}`).join('|') ===
      'speed-canon-a,0,1000|speed-canon-b,1200,2200',
    JSON.stringify(st.cues.map((c) => [c.id, c.startMs, c.endMs])));

  await page.click('[data-testid=btn-speed-correction]');
  await page.waitForSelector('[data-testid=speed-dialog]', { timeout: 5000 });
  check('顶栏按钮打开阅读速度校正对话框', await page.locator('[data-testid=speed-dialog]').isVisible());
  // 初始默认参数（片段终点=末句原出点 2200）相对 r=2 容量不足 → 直接展示无解诊断
  await page.waitForSelector('[data-testid=speed-infeasible]', { timeout: 5000 });
  check('默认片段[0,2200]+r2 初始即给出容量不足诊断',
    (await page.locator('[data-testid=speed-diag][data-code=capacity-insufficient]').count()) >= 1);
  await page.screenshot({ path: `${SHOT_DIR}/10-speed-initial-infeasible.png` });

  // 按题面设置：片段终点 4200；锁首入=0；锁末出并把锁点设为 4200（锁定镜头边界）
  await page.fill('[data-testid=speed-seg-end]', '4200');
  await page.click('[data-testid=speed-lock-toggle-speed-canon-a-start]');
  await page.click('[data-testid=speed-lock-toggle-speed-canon-b-end]');
  await page.fill('[data-testid=speed-lock-value-speed-canon-b-end]', '4200');
  await page.waitForSelector('[data-testid=speed-stale]', { timeout: 3000 });
  check('参数/锁定改动后旧证书失效横幅出现', await page.locator('[data-testid=speed-stale]').isVisible());
  check('旧证书失效时确认按钮禁用', await page.locator('[data-testid=speed-confirm]').isDisabled());
  await page.screenshot({ path: `${SHOT_DIR}/11-speed-stale-cert.png` });

  await page.click('[data-testid=speed-recalc]');
  await page.waitForSelector('[data-testid=speed-table]', { timeout: 5000 });
  await page.waitForSelector('[data-testid=speed-optimal]', { timeout: 5000 });
  check('重算后显示精确最优证书徽章', await page.locator('[data-testid=speed-optimal]').isVisible());

  const newA = (await page.locator('[data-testid=speed-new-speed-canon-a]').textContent()).trim();
  const newB = (await page.locator('[data-testid=speed-new-speed-canon-b]').textContent()).trim();
  check('UI 候选 A 并排显示 0–2000', newA.startsWith('0–2000'), `got="${newA}"`);
  check('UI 候选 B 并排显示 2200–4200', newB.startsWith('2200–4200'), `got="${newB}"`);
  const objUi = (await page.locator('[data-testid=speed-objective]').textContent()).trim();
  check('UI 总偏移 4000ms', objUi === '4000', `obj=${objUi}`);
  const badgeA = (await page.locator('[data-testid=speed-lock-badge-speed-canon-a-start]').textContent() || '').replace(/\s+/g, '');
  const badgeB = (await page.locator('[data-testid=speed-lock-badge-speed-canon-b-end]').textContent() || '').replace(/\s+/g, '');
  check('UI 被锁端标记：首入 0 / 末出 4200', badgeA.includes('入0') && badgeB.includes('出4200'), `${badgeA} | ${badgeB}`);
  const rowAText = await page.locator('[data-testid=speed-row][data-cue-id=speed-canon-a]').textContent();
  check('候选行并排展示候选速度 2.00 与原稿速度 4.00', rowAText.includes('2.00') && rowAText.includes('4.00'));
  const offsetText = (await page.locator('[data-testid=speed-offset-speed-canon-b]').textContent() || '').replace(/\s+/g, '');
  check('偏移列展示 入+1000 / 出+2000', offsetText.includes('入+1000') && offsetText.includes('出+2000'), offsetText);
  await page.screenshot({ path: `${SHOT_DIR}/12-speed-canonical-result.png`, fullPage: true });

  // 确认：整段一次替换
  await page.click('[data-testid=speed-confirm]');
  await page.waitForSelector('[data-testid=speed-dialog]', { state: 'detached', timeout: 5000 });
  st = await state();
  check('确认后轨道精确变为 A[0,2000) B[2200,4200)',
    st.cues[0].id === 'speed-canon-a' && st.cues[0].startMs === 0 && st.cues[0].endMs === 2000 &&
      st.cues[1].id === 'speed-canon-b' && st.cues[1].startMs === 2200 && st.cues[1].endMs === 4200,
    JSON.stringify(st.cues.map((c) => [c.id, c.startMs, c.endMs])));
  check('确认后原文完整保留、修订 +1',
    st.cues[0].text === '阅读提速' && st.cues[1].text === '校正时间' && st.revision === 2, `rev=${st.revision}`);

  // 真实撤销按钮回退
  await page.click('[data-testid=btn-undo]');
  await sleep(300);
  st = await state();
  check('顶栏撤销后回到题面原区间且修订复原',
    st.cues[0].startMs === 0 && st.cues[0].endMs === 1000 &&
      st.cues[1].startMs === 1200 && st.cues[1].endMs === 2200 && st.revision === 1,
    `rev=${st.revision} ${JSON.stringify(st.cues.map((c) => [c.startMs, c.endMs]))}`);

  // ---------- E. 取消不动原稿 ----------
  await page.click('[data-testid=btn-speed-correction]');
  await page.waitForSelector('[data-testid=speed-dialog]', { timeout: 5000 });
  await page.click('[data-testid=speed-cancel]');
  await page.waitForSelector('[data-testid=speed-dialog]', { state: 'detached', timeout: 5000 });
  st = await state();
  check('取消对话框后原稿不变',
    st.cues[0].startMs === 0 && st.cues[0].endMs === 1000 && st.cues[1].startMs === 1200 && st.cues[1].endMs === 2200);

  // ---------- F. 普通规范示例：r 足够大时最优解即原稿（零偏移），并排速度正确 ----------
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('[data-testid=welcome-overlay]', { timeout: 15000 });
  await page.click('[data-testid=welcome-sample]');
  await page.waitForFunction(
    () => { const s = window.__WB__?.getState(); return s && s.cues.length === 2 && s.cues[0].id === 'cue-A' && s.durationMs > 4000; },
    null, { timeout: 90000 },
  );
  await page.waitForFunction(() => window.__WB__.getState().fontReady === true, null, { timeout: 15000 }).catch(() => {});
  await sleep(500);
  await page.click('[data-testid=btn-speed-correction]');
  await page.waitForSelector('[data-testid=speed-dialog]', { timeout: 5000 });
  await page.fill('[data-testid=speed-rate]', '12');
  await page.click('[data-testid=speed-recalc]');
  await page.waitForSelector('[data-testid=speed-table]', { timeout: 5000 });
  const objKeep = (await page.locator('[data-testid=speed-objective]').textContent()).trim();
  const keepOldA = (await page.locator('[data-testid=speed-old-cue-A]').textContent()).trim();
  const keepNewA = (await page.locator('[data-testid=speed-new-cue-A]').textContent()).trim();
  const keepOldB = (await page.locator('[data-testid=speed-old-cue-B]').textContent()).trim();
  const keepNewB = (await page.locator('[data-testid=speed-new-cue-B]').textContent()).trim();
  check('样例 r=12 时最优方案保持原稿（总偏移 0）',
    objKeep === '0' && keepOldA.startsWith('0–1000') && keepNewA.startsWith('0–1000') &&
      keepOldB.startsWith('2000–3000') && keepNewB.startsWith('2000–3000'),
    `obj=${objKeep} A=${keepOldA}/${keepNewA} B=${keepOldB}/${keepNewB}`);
  check('零偏移时确认按钮可用（可写入无变化方案）', await page.locator('[data-testid=speed-confirm]').isEnabled());
  await page.screenshot({ path: `${SHOT_DIR}/13-speed-sample-zero-offset.png`, fullPage: true });
  await page.click('[data-testid=speed-cancel]');
  await page.waitForSelector('[data-testid=speed-dialog]', { state: 'detached' });

  fs.writeFileSync(`${SHOT_DIR}/speed-results.json`, JSON.stringify(results, null, 2));
} catch (err) {
  check('E2E 执行无异常', false, err?.stack || String(err));
  await page.screenshot({ path: `${SHOT_DIR}/error.png` }).catch(() => {});
} finally {
  await sleep(400);
  const realErrors = consoleErrors.filter((e) => !/Failed to load resource|favicon|404|dbus|DBus|bus\.cc|Floss|VizNull|sandbox_linux|GPU|gpu/.test(e));
  check('浏览器控制台无未预期错误', realErrors.length === 0, realErrors.slice(0, 5).join(' || '));
  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n==== SPEED E2E SUMMARY: ${results.length - failed.length}/${results.length} passed ====`);
  process.exit(failed.length === 0 ? 0 : 1);
}
