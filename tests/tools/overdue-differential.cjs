#!/usr/bin/env node
// 漏填提醒 ↔ 数据库 对照测试（不在 run-all 里，数据库的填表历史逻辑改动后手动跑）。
//
// 前端的漏填提醒是照着数据库的 table-history.ts / message-handler.ts 重写的一份只读实现。
// 「照着写」最容易在边角上走样，所以这里把数据库自己的 resolveTableHistoryStatesFromChat_ACU
// 打包出来，和前端的 resolveFillFrontier / computeOverdueSheets 喂同样的随机聊天，逐张表比：
//   已填前沿（填表记录、导入基线）必须相等；待填楼数必须相等（前端不计开场白，比较时扣掉）；
//   数据库对畸形存档帧抛错时，前端也必须抛错。
//
// 需要 esbuild 和 pinyin-pro（数据库源码依赖它），不进本仓依赖：
//   mkdir /tmp/acu-diff && cd /tmp/acu-diff && npm init -y && npm i esbuild pinyin-pro
//   node tests/tools/overdue-differential.cjs <数据库仓库路径> /tmp/acu-diff [随机种子] [聊天数]
// 可用环境变量 FRONT 指向另一份 index.js（验证这份对照测试自己有没有牙齿时用）。
'use strict';
const path = require('path');
const fs = require('fs');
const vm = require('vm');
const { spawnSync } = require('child_process');

const [dbRoot, workDir] = process.argv.slice(2);
if (!dbRoot || !workDir) { console.error('用法: node overdue-differential.cjs <数据库仓库路径> <装了 esbuild 和 pinyin-pro 的目录> [种子] [聊天数]'); process.exit(2); }
const esbuild = path.join(workDir, 'node_modules', '.bin', 'esbuild');
if (!fs.existsSync(esbuild)) { console.error('找不到 ' + esbuild + '，先在该目录 npm i esbuild pinyin-pro'); process.exit(2); }
const entry = path.join(workDir, 'acu-diff-entry.ts');
const bundle = path.join(workDir, 'acu-diff-db.cjs');
const abs = (p) => JSON.stringify(path.resolve(dbRoot, p));
fs.writeFileSync(entry, `export { resolveTableHistoryStatesFromChat_ACU } from ${abs('src/service/table/table-history')};\n`
  + `export { isNonFillAiFloor_ACU, selectFillEligibleIndices_ACU } from ${abs('src/service/runtime/message-handler')};\n`);
const built = spawnSync(esbuild, [entry, '--bundle', '--platform=node', '--format=cjs', '--outfile=' + bundle, '--log-level=warning', '--external:pinyin-pro'],
  { encoding: 'utf8', env: { ...process.env, NODE_PATH: path.join(workDir, 'node_modules') } });
if (built.status !== 0) { console.error('打包数据库源码失败：\n' + (built.stderr || built.stdout)); process.exit(2); }
globalThis.window = globalThis; globalThis.document = {};
const db = require(bundle);

const { readSource, sliceRange, buildScope } = require('../helpers/extract');
const src = readSource(process.env.FRONT || undefined);
const block = sliceRange(src, "    const OVERDUE_BREATH_CLASS = 'acu-overdue-breath';", '    const getReplacedInfoForMesid', 'overdue hint block');
const mine = vm.runInNewContext(buildScope([
  'const getConfig = () => ({}); const getCore = () => ({}); const getHostChat = () => [];',
  'let bulkOpActive = false; let fillPollTimer = null; let catchupTimer = null; let hostGenerating = false;', block,
], '{ frontier: resolveFillFrontier, compute: computeOverdueSheets }'),
  { localStorage: { getItem: () => null, setItem() {} }, setTimeout, clearTimeout, console });

let seed = Number(process.argv[4] || 1);
const N = Number(process.argv[5] || 30000);
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const chance = (p) => rnd() < p;
const KEYS = ['sheet_a', 'sheet_b', 'sheet_c'];
const someKeys = () => KEYS.filter(() => chance(0.4));
const ev = () => ({ filledSheetKeys: chance(0.6) ? someKeys() : (chance(0.5) ? undefined : []), changedSheetKeys: someKeys(), ...(chance(0.25) ? { groupKeys: someKeys() } : {}) });
const sum = (floorMax) => {
  const o = {};
  if (chance(0.5)) o.lastFilledAiFloor = pick([0, 1, 2, 3, floorMax, floorMax + 2, -1, 1.5, '2']);
  if (chance(0.3)) o.lastImportBaselineAiFloor = pick([0, 1, 2, floorMax, floorMax + 1, 1.5, '1']);
  return o;
};

function genFrame(floor) {
  const f = { version: chance(0.95) ? 2 : 1, logEntries: [] };
  if (chance(0.05)) delete f.logEntries;
  const n = Math.floor(rnd() * 3);
  for (let i = 0; i < n && f.logEntries; i++) {
    const e = { seq: i + 1, createdAt: 1000 + i, source: pick(['auto_fill', 'manual_fill', 'manual_crud', 'import']), ...ev() };
    if (chance(0.3)) e.aiFloor = pick([0, 1, 2, floor, floor - 1, -3, '2', 2.5]);
    if (chance(0.3)) e.operations = [chance(0.5)
      ? { kind: 'data_replace', reason: pick(['checkpoint_fallback', 'x']), data: Object.fromEntries(someKeys().map(k => [k, { name: k }])) }
      : { kind: 'row_upsert', sheetKey: pick(KEYS) }];
    f.logEntries.push(e);
  }
  if (chance(0.35)) {
    f.checkpoint = { kind: pick(['full', 'full', 'other']), reason: pick(['import', 'fill', undefined]), createdAt: 900 };
    if (chance(0.6)) f.checkpoint.data = Object.fromEntries(someKeys().map(k => [k, { name: k }]));
    if (chance(0.5)) f.checkpoint.event = ev();
    if (chance(0.6)) f.checkpoint.scheduleSummary = Object.fromEntries(someKeys().map(k => [k, sum(floor)]));
  }
  if (chance(0.3)) {
    f.sheetTimelineEvents = [];
    const m = 1 + Math.floor(rnd() * 4);
    for (let i = 0; i < m; i++) {
      const cp = { sheetKey: pick(KEYS), kind: pick(['sheet_full', 'sheet_rebase']), createdAt: pick([950 + i, 1000, 1001, 999.5, undefined]) };
      if (chance(0.8)) cp.timeline = { afterSeq: pick([i, 0, 1, 2, 3, undefined, 1.5]) };
      if (chance(0.5)) cp.event = ev();
      if (chance(0.6)) cp.scheduleSummary = sum(floor);
      f.sheetTimelineEvents.push(chance(0.02) ? { ordinal: pick([-1, 0.5, 0, i]), checkpoint: cp } : (chance(0.02) ? { ordinal: i } : { ordinal: i, checkpoint: cp }));
    }
  }
  if (chance(0.01)) f.sheetTimelineEvents = pick([{}, 'x', null]);
  if (chance(0.01)) f.perSheetCheckpoints = pick([[], 'x', null]);
  else if (chance(0.2)) {
    f.perSheetCheckpoints = {};
    for (const k of someKeys()) {
      const cp = { sheetKey: chance(0.9) ? k : pick(KEYS), kind: 'sheet_full', createdAt: pick([940, 1000, 1000.5, 1001, undefined]) };
      if (chance(0.6)) cp.timeline = { afterSeq: pick([0, 1, 2, 3, undefined]) };
      if (chance(0.5)) cp.event = ev();
      if (chance(0.6)) cp.scheduleSummary = sum(floor);
      f.perSheetCheckpoints[k] = cp;
    }
  }
  return f;
}

function genChat(isoKey) {
  const chat = []; let floor = 0;
  const len = 1 + Math.floor(rnd() * 14);
  for (let i = 0; i < len; i++) {
    if (chance(0.4) && i > 0) { chat.push({ is_user: true, mes: 'u' }); continue; }
    if (chance(0.03)) { chat.push(null); continue; }
    floor++;
    const m = { is_user: false, mes: 'a' };
    if (chance(0.1)) m.extra = { type: 'narrator' };
    if (chance(0.1)) { m.is_system = true; if (chance(0.6)) m.extra = { ...(m.extra || {}), tool_invocations: [] }; }
    if (chance(0.5)) {
      const box = {};
      for (const k of chance(0.8) ? [isoKey] : [isoKey, 'other', '']) {
        box[k] = chance(0.7) ? { storageFrame: genFrame(floor) }
          : { ...(chance(0.5) ? { modifiedKeys: someKeys() } : {}), ...(chance(0.3) ? { updateGroupKeys: someKeys() } : {}), independentData: {} };
        if (chance(0.1)) box[k] = pick([null, 'str', 3]);
      }
      m.TavernDB_ACU_IsolatedData = chance(0.2) ? JSON.stringify(box) : (chance(0.03) ? '{bad' : box);
    }
    if (chance(0.15)) m.TavernDB_ACU_ModifiedKeys = someKeys();
    if (chance(0.08)) m.TavernDB_ACU_UpdateGroupKeys = someKeys();
    if (chance(0.2)) m.TavernDB_ACU_Identity = pick([isoKey, 'other', '']);
    chat.push(m);
  }
  return chat;
}

let compared = 0, bad = 0, nonzero = 0, threw = 0;
for (let t = 0; t < N; t++) {
  const isoKey = chance(0.6) ? '' : 'iso1';
  const chat = genChat(isoKey);
  const settings = { dataIsolationEnabled: isoKey !== '', dataIsolationCode: isoKey };
  let dbStates = null, dbErr = null, my = null, myErr = null;
  try { dbStates = db.resolveTableHistoryStatesFromChat_ACU(chat, KEYS.map(k => ({ sheetKey: k, isSummaryTable: false, isolationKey: isoKey, settings }))); } catch (e) { dbErr = e; }
  try { my = mine.frontier(chat, KEYS, isoKey); } catch (e) { myErr = e; }
  if (dbErr || myErr) {
    compared++; threw++;
    if (!(dbErr && myErr)) { bad++; if (bad <= 3) console.log('只有一边抛错：数据库=', dbErr && dbErr.message, '前端=', myErr && myErr.message, '\n', JSON.stringify(chat).slice(0, 2000)); }
    continue;
  }
  const aiIdx = chat.map((m, i) => (m && !m.is_user ? i : -1)).filter(i => i !== -1);
  for (const k of KEYS) {
    compared++;
    const d = dbStates.get(k);
    if (d.lastCompletedAiFloor > 0) nonzero++;
    const dbPending = db.selectFillEligibleIndices_ACU(chat, aiIdx, d.lastCompletedAiFloor, 0, i => !db.isNonFillAiFloor_ACU(chat[i])).filter(i => i !== 0).length;
    const myPending = mine.compute(chat, { [k]: { name: k, updateConfig: { updateFrequency: 1, skipFloors: 0 } } }, isoKey, 1, 0).sheets[k].pending;
    const same = my.tracked[k] === d.lastTrackedUpdateAiFloor && my.baseline[k] === d.lastImportBaselineAiFloor && myPending === dbPending;
    if (!same) {
      bad++;
      if (bad <= 3) console.log('不一致', JSON.stringify({ 表: k, 隔离槽: isoKey, 前端: { 填表记录: my.tracked[k], 导入基线: my.baseline[k], 待填: myPending },
        数据库: { 填表记录: d.lastTrackedUpdateAiFloor, 导入基线: d.lastImportBaselineAiFloor, 待填: dbPending }, chat }).slice(0, 3000));
    }
  }
}
console.log(`比较 ${compared} 组（其中前沿非 0 的 ${nonzero} 组、两边都抛错的 ${threw} 组）；不一致 ${bad} 组`);
process.exitCode = bad ? 1 : 0;
