// 漏填提醒契约（V17.8.7：并入社区脚本「可视化DLC」，⚡ 键在有表漏填时呼吸）
//
// 守的契约：
//   H-1 基本判定：待填楼 >= 该表频率才算漏填；频率 0 的表不参与；开场白不计入待填楼
//   H-2 「已填到第几楼」的每一种记录来源都认；只改了数据、没有填表标记的记录不算填过
//       （独立脚本版只要记录里出现表的 key 就算填过，手改一个格子就会把漏填盖住）
//   H-3 导入基线：导入覆盖到的楼不算漏填；超过本楼楼号的基线无效
//   H-4 旁白楼、工具调用楼不是可填楼；隐藏的普通 AI 楼是
//   H-5 跳过最新 N 层：表自己的设置优先，否则用全局；频率同理
//   H-6 什么时候不算：开关关着 / 数据库太旧 / 正在填表 / 没有聊天 / 零层模式
//   H-7 全局「跳过最新 N 层」读不到时从填表结果里认：连续两次才提高、降低立刻生效、存下来、
//       换聊天不拿上一个聊天的前沿比；数据库给了这个数就直接用
//   H-8 画到按钮上：加/去呼吸类、悬停文字；正在填表时 4 秒后再看；点 ⚡ / 切聊天先停再算
//   H-9 回复太短（V17.8.8）：数据库自动填表会跳过「最后一楼不到最小回复长度」的批（默认 500 字符）。
//       数据库现在去填也什么都不填的表不算漏填；切批照数据库的切法（含开场白占位、去掉跳过的层）；
//       太短的楼没填上时不拿来认「跳过最新 N 层」
//
// 跑的是真实源码（从 OVERDUE_BREATH_CLASS 到 getReplacedInfoForMesid 之前的整段）。
'use strict';

const { section, ok, eq, report } = require('./helpers/harness');
const { readSource, sliceRange, buildScope } = require('./helpers/extract');
const vm = require('vm');

const src = readSource(process.argv[2]);
const block = sliceRange(src, "    const OVERDUE_BREATH_CLASS = 'acu-overdue-breath';", '    const getReplacedInfoForMesid', 'overdue hint block');

// ── 造聊天 ──────────────────────────────────────────────────────────────
const user = () => ({ is_user: true, mes: 'u' });
const ai = (extra = {}) => ({ is_user: false, mes: 'a', ...extra });
const frame = (parts = {}) => ({ version: 2, logEntries: [], ...parts });
const slotMsg = (slot, isoKey = '') => ai({ TavernDB_ACU_IsolatedData: { [isoKey]: slot } });
const fillEntry = (keys, more = {}) => ({ filledSheetKeys: keys, changedSheetKeys: keys, source: 'auto_fill', ...more });
const filled = (keys, more = {}) => slotMsg({ storageFrame: frame({ logEntries: [fillEntry(keys, more)] }) });
const sheet = (name, updateConfig) => ({ name, content: [[null, '列']], ...(updateConfig ? { updateConfig } : {}) });

function makeEnv(opts = {}) {
  const store = new Map(Object.entries(opts.store || {}));
  const timers = [];
  const btn = { length: opts.noButton ? 0 : 1, classes: new Set(), title: '立即手动更新',
    toggleClass(c, on) { on ? this.classes.add(c) : this.classes.delete(c); return this; },
    attr(k, v) { if (k === 'title') this.title = v; return this; } };
  const warns = [];
  // 悬浮球形态的主球（默认没有 = 默认形态）
  const ball = opts.ball ? { title: '数据库前端', classes: new Set(opts.ballActive ? ['active'] : []),
    classList: { contains(c) { return ball.classes.has(c); }, toggle(c, on) { on ? ball.classes.add(c) : ball.classes.delete(c); } } } : null;
  const state = {
    config: { overdueHint: true, ...(opts.config || {}) },
    api: opts.api === undefined ? null : opts.api,
    chat: opts.chat || [],
  };
  const sandbox = {
    __deps: state,
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { if (opts.storageFull) throw new Error('QuotaExceededError'); store.set(k, String(v)); },
    },
    setTimeout: (fn, ms) => { timers.push({ fn, ms, id: timers.length + 1, live: true }); return timers.length; },
    clearTimeout: (id) => { const t = timers.find(x => x.id === id); if (t) t.live = false; },
    console: { ...console, warn: (...a) => { warns.push(a); } },
    document: { getElementById: (id) => (id === 'acu-float-ball' ? ball : id === 'mes_stop' ? (opts.stopButton || null) : null) },
    getComputedStyle: (el) => ({ display: el.display }),
  };
  const api = vm.runInNewContext(buildScope([
    'const getConfig = () => __deps.config;',
    'const getCore = () => ({ getDB: () => __deps.api, $: () => __deps.btn });',
    'const getHostChat = () => __deps.chat;',
    'let bulkOpActive = false; let fillPollTimer = null; let catchupTimer = null; let hostGenerating = false;',
    block,
  ], `{
    compute: computeOverdueSheets, frontier: resolveFillFrontier, evaluate: evaluateOverdue,
    run: runOverdueCheck, schedule: scheduleOverdueCheck, reset: resetOverdueHint, apply: applyOverdueHint,
    list: () => overdueList, learned: () => getLearnedGlobalSkip(),
    setBusy: (k, v) => { if (k === 'bulk') bulkOpActive = v; if (k === 'fill') fillPollTimer = v; if (k === 'catchup') catchupTimer = v; if (k === 'generating') hostGenerating = v; },
    summary: overdueSummaryText,
    CLASS: OVERDUE_BREATH_CLASS, KEY: STORAGE_KEY_OVERDUE_SKIP,
  }`), sandbox);
  state.btn = btn;
  const liveTimers = () => timers.filter(t => t.live);
  const fire = () => { const t = liveTimers()[0]; if (!t) return false; t.live = false; t.fn(); return true; };
  return { api, state, store, btn, ball, warns, timers, liveTimers, fire };
}

const names = (res) => res.overdue.map(o => `${o.name}:${o.pending}/${o.freq}`);

// ── H-1 ────────────────────────────────────────────────────────────────
section('[H-1] 基本判定');
{
  const { api } = makeEnv();
  const tables = {
    sheet_a: sheet('甲'),                                   // 跟随全局频率
    sheet_b: sheet('乙', { updateFrequency: 3 }),
    sheet_c: sheet('丙', { updateFrequency: 0 }),           // 不参与自动填表
    mate: { type: 'chatSheets' },                           // 不是表
  };
  // 开场白=第1楼，第2楼填过甲乙，之后又来了两楼
  const chat = [ai(), user(), filled(['sheet_a', 'sheet_b']), user(), ai(), user(), ai()];
  const res = api.compute(chat, tables, '', 1, 0);
  eq(names(res), ['甲:2/1'], '甲每 1 层一填、攒了 2 层 → 漏填；乙每 3 层一填、才 2 层 → 不算');
  ok(!('sheet_c' in res.sheets), '频率 0 的表不参与');
  eq(res.sheets.sheet_a.tracked, 2, '已填到第 2 楼（开场白算第 1 楼）');

  eq(names(api.compute(chat.concat([user(), ai()]), tables, '', 1, 0)), ['甲:3/1', '乙:3/3'], '再来一楼 → 乙也够了');
  eq(names(api.compute([ai()], tables, '', 1, 0)), [], '只有开场白的新聊天 → 不亮');
  eq(names(api.compute([ai(), user(), ai()], tables, '', 1, 0)), ['甲:1/1'], '从没填过：第一条回复算 1 层（开场白不算）');
  eq(names(api.compute([ai(), user(), filled(['sheet_a', 'sheet_b'])], tables, '', 1, 0)), [], '最新一楼刚填完 → 不亮');
  eq(names(api.compute(chat, tables, '', 2, 0)), ['甲:2/2'], '全局频率 2：甲攒了 2 层 → 漏填');
  eq(names(api.compute(chat, tables, '', 3, 0)), [], '全局频率 3：甲才 2 层 → 不算');
  eq(names(api.compute([], tables, '', 1, 0)), [], '空聊天');
  eq(names(api.compute(chat, null, '', 1, 0)), [], '没有表');
}

// ── H-2 ────────────────────────────────────────────────────────────────
section('[H-2] 「已填到第几楼」的记录来源');
{
  const { api } = makeEnv();
  const tables = { sheet_a: sheet('甲') };
  // 第 2 楼（下标 2）带各种形态的记录，后面再跟两楼 AI；认了 → 攒 2 层；没认 → 攒 3 层
  const pendingWith = (msg, isoKey = '') => {
    const res = api.compute([ai(), user(), msg, user(), ai(), user(), ai()], tables, isoKey, 1, 0);
    return res.sheets.sheet_a.pending;
  };
  const f = (parts) => slotMsg({ storageFrame: frame(parts) });
  eq(pendingWith(filled(['sheet_a'])), 2, '增量记录 filledSheetKeys');
  eq(pendingWith(f({ logEntries: [{ filledSheetKeys: [], changedSheetKeys: [], groupKeys: ['sheet_a'] }] })), 2, '合并更新组 groupKeys');
  eq(pendingWith(f({ checkpoint: { kind: 'full', event: { filledSheetKeys: ['sheet_a'], changedSheetKeys: [] } } })), 2, '完整存档点的 event');
  eq(pendingWith(f({ checkpoint: { kind: 'full', scheduleSummary: { sheet_a: { lastFilledAiFloor: 2 } } } })), 2, '完整存档点的 scheduleSummary');
  eq(pendingWith(f({ sheetTimelineEvents: [{ ordinal: 0, checkpoint: { sheetKey: 'sheet_a', kind: 'sheet_full', scheduleSummary: { lastFilledAiFloor: 2 } } }] })), 2, '单表存档点（sheetTimelineEvents）');
  eq(pendingWith(f({ perSheetCheckpoints: { sheet_a: { kind: 'sheet_full', event: { filledSheetKeys: ['sheet_a'], changedSheetKeys: [] } } } })), 2, '单表存档点（旧字段 perSheetCheckpoints）');
  eq(pendingWith(slotMsg({ modifiedKeys: ['sheet_a'] })), 2, '旧隔离槽 modifiedKeys');
  eq(pendingWith(slotMsg({ updateGroupKeys: ['sheet_a'] })), 2, '旧隔离槽 updateGroupKeys');
  eq(pendingWith(ai({ TavernDB_ACU_ModifiedKeys: ['sheet_a'] })), 2, '更早版本挂在消息上的 TavernDB_ACU_ModifiedKeys');
  eq(pendingWith(ai({ TavernDB_ACU_IsolatedData: JSON.stringify({ '': { storageFrame: frame({ logEntries: [fillEntry(['sheet_a'])] }) } }) })), 2, '容器是 JSON 字符串也认');

  eq(pendingWith(f({ logEntries: [{ filledSheetKeys: [], changedSheetKeys: ['sheet_a'], source: 'manual_crud' }] })), 3, '只有 changedSheetKeys（手改/SQL）→ 不算填过');
  eq(pendingWith(f({ checkpoint: { kind: 'full', data: { sheet_a: sheet('甲') } } })), 3, '完整存档点里只是带着这张表的数据 → 不算填过');
  eq(pendingWith(filled(['sheet_other'])), 3, '填的是别的表');
  eq(pendingWith(slotMsg({ storageFrame: { version: 1, logEntries: [fillEntry(['sheet_a'])] } })), 3, '不是 V2 帧（version≠2）→ 不按 V2 读');
  eq(pendingWith(ai({ TavernDB_ACU_IsolatedData: '{坏的' })), 3, '容器是坏掉的 JSON → 当作没有');

  // 记录自带楼号：补填时记录挂在第 4 楼（下标 6），但实际只填到第 2 楼
  const backfill = [ai(), user(), ai(), user(), ai(), user(), filled(['sheet_a'], { aiFloor: 2 })];
  eq(api.compute(backfill, tables, '', 1, 0).sheets.sheet_a.pending, 2, '记录带 aiFloor → 以它为准（不是挂着记录的那一楼）');

  // 隔离槽
  const isoChat = (msg) => [ai(), user(), msg, user(), ai()];
  const inSlot = (key) => slotMsg({ storageFrame: frame({ logEntries: [fillEntry(['sheet_a'])] }) }, key);
  eq(api.compute(isoChat(inSlot('存档甲')), tables, '存档甲', 1, 0).sheets.sheet_a.pending, 1, '当前隔离槽里的记录 → 认');
  eq(api.compute(isoChat(inSlot('存档乙')), tables, '存档甲', 1, 0).sheets.sheet_a.pending, 2, '别的隔离槽里的记录 → 不认');
  eq(api.compute(isoChat(ai({ TavernDB_ACU_ModifiedKeys: ['sheet_a'], TavernDB_ACU_Identity: '存档甲' })), tables, '存档甲', 1, 0).sheets.sheet_a.pending, 1, '旧字段：身份与当前隔离槽一致 → 认');
  eq(api.compute(isoChat(ai({ TavernDB_ACU_ModifiedKeys: ['sheet_a'], TavernDB_ACU_Identity: '存档乙' })), tables, '', 1, 0).sheets.sheet_a.pending, 2, '旧字段：带别人的身份 → 不认');

  // 同一张表在一帧里有好几条单表存档点：只认排在最后的那条（数据库的排序规则）
  const tl = (records) => f({ sheetTimelineEvents: records.map(([ordinal, afterSeq, lastFilledAiFloor]) =>
    ({ ordinal, checkpoint: { sheetKey: 'sheet_a', kind: 'sheet_full', timeline: { afterSeq }, ...(lastFilledAiFloor ? { scheduleSummary: { lastFilledAiFloor } } : {}) } })) });
  eq(pendingWith(tl([[0, 0, 2], [1, 1, 0]])), 3, '最后一条没有楼号 → 这一帧不算有记录（不拿前面过期的那条）');
  eq(pendingWith(tl([[0, 0, 0], [1, 1, 2]])), 2, '最后一条有楼号 → 认');
  eq(pendingWith(tl([[1, 0, 0], [0, 0, 2]])), 3, 'afterSeq 相同按 ordinal 排，不按出现顺序');
  eq(pendingWith(tl([[0, 5, 0], [1, 1, 2]])), 3, 'afterSeq 大的排后面，优先于 ordinal');
  eq(pendingWith(f({
    perSheetCheckpoints: { sheet_a: { kind: 'sheet_full', timeline: { afterSeq: 0 }, scheduleSummary: { lastFilledAiFloor: 2 } } },
    sheetTimelineEvents: [{ ordinal: 0, checkpoint: { sheetKey: 'sheet_a', kind: 'sheet_rebase', timeline: { afterSeq: 0 } } }],
  })), 3, '旧字段的记录没有 ordinal，同 afterSeq 时排在新字段前面');
  // 靠后的楼上留着一条过期记录，不能挡住更早楼上的真记录
  const stale = [ai(), user(), ai(), user(), filled(['sheet_a']), user(), tl([[0, 0, 2], [1, 1, 0]]), user(), ai()];
  eq(api.compute(stale, tables, '', 1, 0).sheets.sheet_a.tracked, 3, '后一楼的过期单表记录被跳过，继续往前找到第 3 楼的填表记录');
  // 字段形状不对：数据库会抛错、这一轮不填表；这里也抛出，由上层当作算不出来
  const throws = (msg) => { try { pendingWith(msg); return false; } catch (_) { return true; } };
  ok(throws(f({ sheetTimelineEvents: 'x' })), 'sheetTimelineEvents 不是数组 → 抛出');
  ok(throws(f({ sheetTimelineEvents: [{ ordinal: 0, checkpoint: {} }, { ordinal: 0, checkpoint: {} }] })), 'ordinal 重复 → 抛出');
  ok(throws(f({ perSheetCheckpoints: [] })), 'perSheetCheckpoints 不是对象 → 抛出');

  // 取最靠后的一条记录
  const twice = [ai(), user(), filled(['sheet_a']), user(), filled(['sheet_a']), user(), ai()];
  eq(api.compute(twice, tables, '', 1, 0).sheets.sheet_a.tracked, 3, '填过两次 → 取最靠后那次');
}

// ── H-3 ────────────────────────────────────────────────────────────────
section('[H-3] 导入基线');
{
  const { api } = makeEnv();
  const tables = { sheet_a: sheet('甲') };
  const cp = (summary, more = {}) => slotMsg({ storageFrame: frame({ checkpoint: { kind: 'full', scheduleSummary: { sheet_a: summary }, ...more } }) });
  const chat = (msg) => [ai(), user(), ai(), user(), msg, user(), ai()];   // 带记录的是第 3 楼
  eq(api.compute(chat(cp({ lastImportBaselineAiFloor: 3 })), tables, '', 1, 0).sheets.sheet_a.pending, 1, '导入覆盖到第 3 楼 → 只剩后面 1 层');
  eq(api.compute(chat(cp({ lastImportBaselineAiFloor: 9 })), tables, '', 1, 0).sheets.sheet_a.pending, 3, '基线比本楼楼号还大 → 无效');
  eq(api.compute(chat(cp({ lastImportBaselineAiFloor: 2.5 })), tables, '', 1, 0).sheets.sheet_a.pending, 3, '基线不是整数 → 无效');
  const legacyRestore = slotMsg({ storageFrame: frame({
    checkpoint: { kind: 'full', reason: 'import', data: { sheet_a: sheet('甲') } },
    logEntries: [{ source: 'import', filledSheetKeys: [], changedSheetKeys: ['sheet_a'],
      operations: [{ kind: 'data_replace', reason: 'checkpoint_fallback', data: { sheet_a: sheet('甲') } }] }],
  }) });
  eq(api.compute(chat(legacyRestore), tables, '', 1, 0).sheets.sheet_a.pending, 1, '旧版恢复帧（import + checkpoint_fallback）→ 算到本楼');
  eq(api.compute(chat(cp({ lastImportBaselineAiFloor: 3 })), tables, '', 1, 0).sheets.sheet_a.tracked, 0, '导入基线不算填表记录（学「跳过 N 层」时不看它）');
}

// ── H-4 ────────────────────────────────────────────────────────────────
section('[H-4] 哪些楼算可填楼');
{
  const { api } = makeEnv();
  const tables = { sheet_a: sheet('甲') };
  const base = [ai(), user(), filled(['sheet_a']), user()];
  const pend = (tail) => api.compute(base.concat(tail), tables, '', 1, 0).sheets.sheet_a.pending;
  eq(pend([ai()]), 1, '普通 AI 楼');
  eq(pend([ai({ extra: { type: 'narrator' } })]), 0, '旁白楼不算');
  eq(pend([ai({ is_system: true, extra: { tool_invocations: [] } })]), 0, '工具调用楼不算');
  eq(pend([ai({ is_system: true })]), 1, '被隐藏的普通 AI 楼照样算（数据库也填它）');
  eq(pend([ai({ is_system: true, extra: { tool_invocations: [] } }), ai()]), 1, '工具楼后面的 AI 楼算 1 层');
  // 工具楼占楼号：第 3 楼是工具楼，第 4 楼填表记录写的是 4
  const chat = [ai(), user(), ai(), ai({ is_system: true, extra: { tool_invocations: [] } }), filled(['sheet_a']), user(), ai()];
  eq(api.compute(chat, tables, '', 1, 0).sheets.sheet_a.tracked, 4, '工具楼占 AI 楼号（前沿不因此错位）');
  eq(api.compute(chat, tables, '', 1, 0).sheets.sheet_a.pending, 1, '之后只有 1 层待填');
}

// ── H-5 ────────────────────────────────────────────────────────────────
section('[H-5] 频率与「跳过最新 N 层」');
{
  const { api } = makeEnv();
  const chat = [ai(), user(), filled(['sheet_a', 'sheet_b', 'sheet_c']), user(), ai(), user(), ai()];  // 各攒 2 层
  const tables = {
    sheet_a: sheet('甲'),                                             // 全跟全局
    sheet_b: sheet('乙', { updateFrequency: 1, skipFloors: 1 }),      // 自己跳过 1 层
    sheet_c: sheet('丙', { updateFrequency: -1, skipFloors: 0 }),     // 频率跟全局、自己不跳
  };
  eq(names(api.compute(chat, tables, '', 1, 0)), ['甲:2/1', '乙:2/1', '丙:2/1'], '全局不跳过：都漏填');
  eq(names(api.compute(chat, tables, '', 1, 2)), ['乙:2/1', '丙:2/1'], '全局跳过 2 层：甲不算；乙丙用自己的设置');
  eq(names(api.compute(chat, tables, '', 2, 0)), ['甲:2/2', '乙:2/1', '丙:2/2'], '全局频率 2：乙用自己的频率 1');
  eq(names(api.compute(chat, { sheet_b: sheet('乙', { updateFrequency: 2, skipFloors: 1 }) }, '', 1, 0)), [], '乙每 2 层一填、跳过 1 层：2-1 < 2 → 不算');
  const res = api.compute(chat, tables, '', 1, 0);
  eq([res.sheets.sheet_a.followsGlobalSkip, res.sheets.sheet_b.followsGlobalSkip, res.sheets.sheet_c.followsGlobalSkip], [true, false, false], '记下哪些表跟随全局跳过');
  eq(names(api.compute(chat, { sheet_a: sheet('甲', { updateFrequency: '5' }) }, '', 1, 0)), ['甲:2/1'], '频率写成字符串 → 数据库当作没填、跟随全局，这里一样');
  eq(names(api.compute(chat, { sheet_a: sheet('甲', { updateFrequency: -2 }) }, '', 1, 0)), [], '频率是别的负数 → 数据库不自动填，这里也不提醒');
}

// ── H-6 ────────────────────────────────────────────────────────────────
const liveTables = { sheet_a: sheet('甲') };
const makeApi = (over = {}) => ({
  exportTableAsJson: () => liveTables,
  isTableFillInProgress: () => false,
  getTableHistoryContext: () => ({ version: 1, chatId: 'c1', isolationKey: '' }),
  getUpdateConfigParams: () => ({ autoUpdateFrequency: 1 }),
  ...over,
});
const overdueChat = () => [ai(), user(), filled(['sheet_a']), user(), ai()];

section('[H-6] 什么时候不算');
{
  const st = (env) => { const r = env.api.evaluate(); return `${r.status}:${r.list.length}`; };
  eq(st(makeEnv({ api: makeApi(), chat: overdueChat() })), 'ok:1', '正常：算出 1 张漏填');
  eq(st(makeEnv({ api: makeApi(), chat: overdueChat(), config: { overdueHint: false } })), 'off:0', '开关关着');
  eq(st(makeEnv({ api: null, chat: overdueChat() })), 'unsupported:0', '没有数据库');
  eq(st(makeEnv({ api: makeApi({ isTableFillInProgress: undefined }), chat: overdueChat() })), 'unsupported:0', '数据库没有 isTableFillInProgress（1.4.2 之前）');
  eq(st(makeEnv({ api: makeApi({ getTableHistoryContext: undefined }), chat: overdueChat() })), 'unsupported:0', '数据库没有 getTableHistoryContext');
  eq(st(makeEnv({ api: makeApi({ isTableFillInProgress: () => true }), chat: overdueChat() })), 'busy:0', '数据库说正在填表');
  eq(st(makeEnv({ api: makeApi({ isTableFillInProgress: () => { throw new Error('x'); } }), chat: overdueChat() })), 'busy:0', '问数据库忙不忙时抛错 → 当作忙（不乱亮）');
  for (const k of ['bulk', 'fill', 'catchup', 'generating']) {
    const env = makeEnv({ api: makeApi(), chat: overdueChat() });
    env.api.setBusy(k, (k === 'bulk' || k === 'generating') ? true : 7);
    eq(st(env), 'busy:0', k === 'generating' ? '酒馆正在生成回复（流式输出时新楼已在 chat 里，数据库还没轮到填）' : `前端自己正在写（${k}）`);
  }
  {
    // 酒馆漏发「生成结束」时 hostGenerating 会一直为真：停止按钮已经藏起来就不算
    const stuck = makeEnv({ api: makeApi(), chat: overdueChat(), stopButton: { display: 'none' } });
    stuck.api.setBusy('generating', true);
    eq(st(stuck), 'ok:1', '标记说在生成、但酒馆的停止按钮已藏起 → 不算在生成');
    const real = makeEnv({ api: makeApi(), chat: overdueChat(), stopButton: { display: 'flex' } });
    real.api.setBusy('generating', true);
    eq(st(real), 'busy:0', '停止按钮亮着 → 确实在生成');
  }
  eq(st(makeEnv({ api: makeApi(), chat: [] })), 'ok:0', '没有打开的聊天（getHostChat 给空数组）');
  eq(st(makeEnv({ api: makeApi(), chat: null })), 'ok:0', '拿不到聊天');
  eq(st(makeEnv({ api: makeApi({ getTableHistoryContext: () => null }), chat: overdueChat() })), 'ok:0', '数据库说聊天还没就绪');
  eq(st(makeEnv({ api: makeApi({ exportTableAsJson: () => ({ sheet_a: sheet('甲') }) }), chat: overdueChat() })), 'ok:0', '每次读到的都是新副本（零层模式）→ 不提醒');
  eq(st(makeEnv({ api: makeApi({ getUpdateConfigParams: () => ({ autoUpdateFrequency: 2 }) }), chat: overdueChat() })), 'ok:0', '全局频率取自 getUpdateConfigParams');
  eq(st(makeEnv({ api: makeApi({ getUpdateConfigParams: () => { throw new Error('x'); } }), chat: overdueChat() })), 'ok:1', '读不到全局频率 → 按 1');
}

// ── H-9 ────────────────────────────────────────────────────────────────
section('[H-9] 回复太短的楼：数据库自己会跳过，不算漏填');
{
  const { api } = makeEnv();
  const long = (extra = {}) => ai({ mes: 'x'.repeat(600), ...extra });
  const short = (extra = {}) => ai({ mes: 'x'.repeat(120), ...extra });
  const longFilled = (keys) => ({ ...filled(keys), mes: 'x'.repeat(600) });
  const T = { sheet_a: sheet('甲') };
  const base = () => [long(), user(), longFilled(['sheet_a']), user()];
  // compute(chat, tables, 隔离槽, 全局频率, 全局跳过, 全局每批几楼, 最小回复长度)
  const run = (chat, tables = T, freq = 1, skip = 0, batch = 3, min = 500) => api.compute(chat, tables, '', freq, skip, batch, min);

  eq(names(run(base().concat([short()]))), [], '最新一条回复只有 120 字、门槛 500 → 数据库会跳过这一批 → 不亮（旧版每条短回复都亮）');
  ok(run(base().concat([short()])).sheets.sheet_a.deferredShort === true, '并标明是「因为太短被数据库推后」');
  eq(names(run(base().concat([long()]))), ['甲:1/1'], '同样的位置换成 600 字的回复 → 照常算漏填');
  eq(names(run(base().concat([short()]), T, 1, 0, 3, 0)), ['甲:1/1'], '门槛是 0（用户关掉了这条限制）→ 短回复也算');
  eq(names(api.compute(base().concat([short()]), T, '', 1, 0)), ['甲:1/1'], '不传门槛（读不到设置）→ 等同旧行为');
  eq(names(run(base().concat([ai({ mes: 'x'.repeat(500) })]))), ['甲:1/1'], '正好 500 字 → 不算短（数据库是「小于」才跳过）');
  eq(names(run(base().concat([ai({ mes: undefined, message: 'y'.repeat(600) })]))), ['甲:1/1'], '正文在 message 字段上（数据库两处都读）');

  // 一批看的是「这一批的最后一楼」
  eq(names(run(base().concat([short(), user(), long()]))), ['甲:2/1'], '短 + 长 在同一批（每批 3 楼），最后一楼够长 → 数据库会一起填 → 算漏填');
  eq(names(run(base().concat([long(), user(), short()]))), [], '长 + 短 在同一批，最后一楼太短 → 数据库整批跳过 → 不亮');
  eq(names(run(base().concat([long(), user(), short()]), T, 1, 0, 1)), ['甲:2/1'], '每批 1 楼时：长的那楼自成一批 → 数据库会填 → 算漏填');
  eq(names(run(base().concat([short(), user(), short(), user(), short(), user(), long()]))), ['甲:4/1'], '短短短|长（每批 3 楼）：第二批够长 → 算漏填');
  eq(names(run(base().concat([long(), user(), long(), user(), short(), user(), short()]), T, 1, 0, 2)), ['甲:4/1'], '长长|短短（每批 2 楼）：第一批够长 → 算漏填');
  eq(names(run(base().concat([long(), user(), short(), user(), long(), user(), short()]), T, 1, 0, 2)), [], '长短|长短（每批 2 楼）：两批的最后一楼都太短 → 不亮');

  // 表自己的「每批几楼」优先；填了 0 / -1 / 不是数字 → 用全局的；全局也没有 → 按 3
  const two = base().concat([long(), user(), short()]);
  eq(names(run(two, { sheet_a: sheet('甲', { batchSize: 1 }) }, 1, 0, 3)), ['甲:2/1'], '表上写每批 1 楼 → 用表的');
  eq(names(run(two, { sheet_a: sheet('甲', { batchSize: 0 }) }, 1, 0, 1)), ['甲:2/1'], '表上写 0 → 用全局的（1）');
  eq(names(run(two, { sheet_a: sheet('甲', { batchSize: -1 }) }, 1, 0, 0)), [], '表上 -1、全局读不到 → 按 3（长短同批，最后一楼短）');

  // 切批前先去掉「跳过最新 N 层」：被跳过的那楼不参与
  eq(names(run(base().concat([long(), user(), short()]), T, 1, 1, 3)), ['甲:2/1'], '跳过最新 1 层：短的那楼本来就不填，剩下的长楼够长 → 算漏填');
  eq(names(run(base().concat([short(), user(), long()]), T, 1, 1, 3)), [], '跳过最新 1 层：只剩短的那楼要填 → 数据库跳过 → 不亮');

  // 从没填过的聊天：开场白在数据库的待填楼里占一个位置（前端只是不把它计入层数）
  eq(names(run([long(), user(), long(), user(), short()], T, 1, 0, 2)), ['甲:2/1'], '开场白+长 | 短（每批 2 楼）：第一批够长 → 算漏填');
  eq(names(run([long(), user(), short(), user(), long()], T, 1, 0, 2)), ['甲:2/1'], '开场白+短 | 长：第二批够长 → 算漏填');
  eq(names(run([long(), user(), short()], T, 1, 0, 2)), [], '开场白+短 同批，最后一楼短 → 不亮');

  // 旁白楼不是可填楼，不参与切批
  eq(names(run(base().concat([long(), ai({ extra: { type: 'narrator' }, mes: 's' })]), T, 1, 0, 3)), ['甲:1/1'], '末尾的旁白楼不占批里的位置');

  // 多张表各算各的
  const mixed = { sheet_a: sheet('甲'), sheet_b: sheet('乙', { batchSize: 1 }) };
  const chatM = [long(), user(), longFilled(['sheet_a', 'sheet_b']), user(), long(), user(), short()];
  eq(names(run(chatM, mixed, 1, 0, 3)), ['乙:2/1'], '甲每批 3 楼（长短同批 → 跳过），乙每批 1 楼（长的自成一批 → 会填）');
}
{
  // evaluate 从 getUpdateConfigParams 读门槛和每批几楼
  const long = () => ai({ mes: 'x'.repeat(600) });
  const short = () => ai({ mes: 'x'.repeat(120) });
  const chat = () => [long(), user(), { ...filled(['sheet_a']), mes: 'x'.repeat(600) }, user(), short()];
  const st = (params) => { const r = makeEnv({ api: makeApi({ getUpdateConfigParams: () => params }), chat: chat() }).api.evaluate(); return `${r.status}:${r.list.length}`; };
  eq(st({ autoUpdateFrequency: 1, updateBatchSize: 2, autoUpdateTokenThreshold: 500 }), 'ok:0', '数据库默认设置（门槛 500）+ 一条短回复 → 不亮');
  eq(st({ autoUpdateFrequency: 1, updateBatchSize: 2, autoUpdateTokenThreshold: 0 }), 'ok:1', '门槛 0 → 亮');
  eq(st({ autoUpdateFrequency: 1, updateBatchSize: 2, autoUpdateTokenThreshold: 100 }), 'ok:1', '门槛 100、回复 120 字 → 亮');
  eq(st({ autoUpdateFrequency: 1 }), 'ok:1', '接口没给门槛 → 当作没有这条限制');
  eq(st({ autoUpdateFrequency: 1, autoUpdateTokenThreshold: '500' }), 'ok:0', '门槛是数字字符串也认');
}
{
  // 认「跳过最新 N 层」时，剩下的楼里有太短的不算数（它没填上是因为短，不是因为被跳过）
  const long = () => ai({ mes: 'x'.repeat(600) });
  const short = () => ai({ mes: 'x'.repeat(120) });
  const F = () => ({ ...filled(['sheet_a']), mes: 'x'.repeat(600) });
  const params = { autoUpdateFrequency: 1, updateBatchSize: 1, autoUpdateTokenThreshold: 500 };
  const env = makeEnv({ api: makeApi({ getUpdateConfigParams: () => params }), chat: [long(), user(), F(), user(), long()] });
  env.api.evaluate();
  // 两次都是：长的那楼被填上、后面跟着一条太短没填的
  env.state.chat.splice(4, 1, F(), user(), short());
  env.api.evaluate();
  env.state.chat.splice(6, 1, F(), user(), short());
  env.api.evaluate();
  eq(env.api.learned(), 0, '连续两次「填完还剩 1 层」，但剩的都是太短的楼 → 不认成「跳过最新 1 层」');
  // 对照：剩下的是够长的楼，才是真被跳过
  const env2 = makeEnv({ api: makeApi({ getUpdateConfigParams: () => params }), chat: [long(), user(), F(), user(), long()] });
  env2.api.evaluate();
  env2.state.chat.splice(4, 1, F(), user(), long());
  env2.api.evaluate();
  env2.state.chat.splice(6, 1, F(), user(), long());
  env2.api.evaluate();
  eq(env2.api.learned(), 1, '对照：剩的是够长的楼 → 照常认到 1');
}

// ── H-7 ────────────────────────────────────────────────────────────────
section('[H-7] 认出全局「跳过最新 N 层」');
{
  // 用户开着「跳过最新一层」：每次填表都只填到倒数第二楼
  const env = makeEnv({ api: makeApi(), chat: [ai(), user(), filled(['sheet_a']), user(), ai()] });
  const len = () => env.api.evaluate().list.length;
  eq(len(), 1, '第一次看：还不知道 N，剩 1 层 → 亮');
  eq(env.api.learned(), 0, '第一次没有可比的前沿，不认');
  env.state.chat.splice(4, 1, filled(['sheet_a']), user(), ai());          // 第 3 楼被填、又来了第 4 楼
  eq(len(), 1, '看到一次「填完还剩 1 层」：先记着，还不改 → 仍亮');
  eq(env.api.learned(), 0, '一次不算');
  env.state.chat.splice(6, 1, filled(['sheet_a']), user(), ai());          // 第 4 楼被填、又来了第 5 楼
  eq(len(), 0, '连续第二次「填完还剩 1 层」→ 认定 N=1 → 不亮了');
  eq(env.api.learned(), 1, '认到 1');
  eq(env.store.get(env.api.KEY), '1', '存进了 localStorage');
  env.state.chat.push(user(), ai());                                        // 没填，又来一楼：剩 2 层
  eq(len(), 1, '真漏了一层（剩 2 层，2-1 >= 1）→ 亮');
  env.state.chat.splice(8, 1, filled(['sheet_a']));                         // 第 5 楼补上了，还剩最新的第 6 楼
  eq(len(), 0, '补上之后剩 1 层 → 不亮');
  // 用户把「跳过最新一层」关了：这次填到了最新一楼
  env.state.chat.splice(10, 1, filled(['sheet_a']));
  eq(len(), 0, '填到最新一楼，剩 0 层');
  eq(env.api.learned(), 0, '降低立刻生效');
  eq(env.store.get(env.api.KEY), '0', '存储也跟着改');
}
{
  // 填表中途失败只会偶然多剩几层：出现一次不改
  const env = makeEnv({ api: makeApi(), chat: [ai(), user(), filled(['sheet_a']), user(), ai(), user(), ai(), user(), ai()] });
  env.api.evaluate();
  env.state.chat.splice(4, 1, filled(['sheet_a']));                         // 只补到第 3 楼，后面还剩 2 层
  eq(env.api.evaluate().list.length, 1, '补到一半停了、还剩 2 层 → 照样亮');
  eq(env.api.learned(), 0, '只出现一次的数不认');
  env.state.chat.splice(8, 1, filled(['sheet_a']));                         // 下次填到最新
  env.api.evaluate();
  eq(env.api.learned(), 0, '之后正常填到头 → 仍是 0');
}
{
  const env = makeEnv({ api: makeApi(), chat: overdueChat(), store: { acu_overdue_global_skip: '1' } });
  eq(env.api.evaluate().list.length, 0, '刷新页面后沿用上次认到的数（剩 1 层、跳过 1 层 → 不亮）');
}
{
  // 换了聊天：不拿上一个聊天的前沿来比
  let chatId = 'c1';
  const env = makeEnv({ api: makeApi({ getTableHistoryContext: () => ({ version: 1, chatId, isolationKey: '' }) }), chat: [ai(), user(), filled(['sheet_a'])] });
  env.api.evaluate();
  // 连着换到两个更长的聊天，前沿一个比一个靠后、都剩 2 层：要是拿上一个聊天的前沿来比，就会连续两次「看到剩 2 层」
  chatId = 'c2';
  env.state.chat = [ai(), user(), ai(), user(), ai(), user(), filled(['sheet_a']), user(), ai(), user(), ai()];
  env.api.evaluate();
  chatId = 'c3';
  env.state.chat = [ai(), user(), ai(), user(), ai(), user(), ai(), user(), filled(['sheet_a']), user(), ai(), user(), ai()];
  eq(env.api.evaluate().list.length, 1, '换到的聊天里确实漏了 2 层 → 亮');
  eq(env.api.learned(), 0, '别的聊天的前沿更靠后，不当成「刚填过」');
}
{
  // 表自己设了跳过层数的不参与
  const tables = { sheet_a: sheet('甲', { skipFloors: 0 }) };
  const env = makeEnv({ api: makeApi({ exportTableAsJson: () => tables }), chat: [ai(), user(), filled(['sheet_a']), user(), ai()] });
  env.api.evaluate();
  env.state.chat.splice(4, 1, filled(['sheet_a']), user(), ai());
  env.api.evaluate();
  env.state.chat.splice(6, 1, filled(['sheet_a']), user(), ai());
  env.api.evaluate();
  eq(env.api.learned(), 0, '只看跟随全局的表');
}
{
  // 数据库以后直接给出这个数：用它的，不自己认
  const env = makeEnv({ api: makeApi({ getUpdateConfigParams: () => ({ autoUpdateFrequency: 1, skipUpdateFloors: 1 }) }), chat: overdueChat() });
  eq(env.api.evaluate().list.length, 0, 'getUpdateConfigParams 带 skipUpdateFloors=1 → 剩 1 层不亮');
  eq(env.store.has(env.api.KEY), false, '不往存储里写');
}
{
  const env = makeEnv({ api: makeApi(), storageFull: true, chat: [ai(), user(), filled(['sheet_a']), user(), ai()] });
  env.api.evaluate();
  env.state.chat.splice(4, 1, filled(['sheet_a']), user(), ai()); env.api.evaluate();
  env.state.chat.splice(6, 1, filled(['sheet_a']), user(), ai());
  eq(env.api.evaluate().list.length, 0, '存储写不进时，本次页面仍按认到的数算');
}

// ── H-8 ────────────────────────────────────────────────────────────────
section('[H-8] 画到 ⚡ 键上');
{
  const env = makeEnv({ api: makeApi(), chat: overdueChat() });
  env.api.schedule();
  eq(env.liveTimers().map(t => t.ms), [1500], '楼层事件后 1.5 秒再算');
  env.api.schedule(800);
  eq(env.liveTimers().map(t => t.ms), [800], '新的安排顶掉还没跑的那次（不叠加）');
  env.fire();
  ok(env.btn.classes.has(env.api.CLASS), '有漏填 → 加呼吸类');
  ok(env.btn.title.includes('甲') && env.btn.title.includes('攒了 1 层') && env.btn.title.includes('每 1 层一填'), '悬停文字写明哪张表、攒了几层、多久一填');
  eq(env.liveTimers().length, 0, '算完不再排下一次');

  env.state.chat.splice(4, 1, filled(['sheet_a']));
  env.api.run();
  ok(!env.btn.classes.has(env.api.CLASS), '补上了 → 去掉呼吸类');
  eq(env.btn.title, '立即手动更新', '悬停文字恢复');
}
{
  let busy = true;
  const env = makeEnv({ api: makeApi({ isTableFillInProgress: () => busy }), chat: overdueChat() });
  env.btn.classes.add(env.api.CLASS);
  env.api.run();
  ok(!env.btn.classes.has(env.api.CLASS), '正在填表 → 不呼吸');
  eq(env.liveTimers().map(t => t.ms), [4000], '4 秒后再看一次');
  env.fire();
  eq(env.liveTimers().map(t => t.ms), [4000], '还在忙 → 接着等');
  busy = false;
  env.fire();
  ok(env.btn.classes.has(env.api.CLASS), '填表结束后仍有漏填（比如填表失败）→ 亮起来');
  eq(env.liveTimers().length, 0, '不忙了就停止轮询');
}
{
  const env = makeEnv({ api: makeApi(), chat: overdueChat() });
  env.api.run();
  ok(env.btn.classes.has(env.api.CLASS), '起点：亮着');
  env.api.reset(3000);
  ok(!env.btn.classes.has(env.api.CLASS), '点了 ⚡ / 切了聊天 → 立刻停');
  eq(env.liveTimers().map(t => t.ms), [3000], '过一会儿重新算');
  env.fire();
  ok(env.btn.classes.has(env.api.CLASS), '没追平 → 又亮');
}
{
  const env = makeEnv({ api: makeApi(), chat: overdueChat(), noButton: true });
  let threw = false;
  try { env.api.run(); } catch (_) { threw = true; }
  ok(!threw, '导航栏上没有 ⚡ 键（被隐藏/还没渲染）时不报错');
  eq(env.api.list().length, 1, '结果照样记着，等按钮出现时由渲染补画');
}
{
  // 悬浮球形态：主球收着时跟着亮，展开（×）时不加
  const env = makeEnv({ api: makeApi(), chat: overdueChat(), ball: true });
  env.api.run();
  ok(env.ball.classes.has('acu-float-overdue'), '悬浮球形态：主球收着 → 主球也亮');
  ok(env.ball.title.includes('甲') && env.ball.title.includes('⚡'), '主球的悬停文字说明是哪张表、去哪里追平');
  env.state.chat.splice(4, 1, filled(['sheet_a']));
  env.api.run();
  ok(!env.ball.classes.has('acu-float-overdue'), '补上了 → 主球不亮');
  eq(env.ball.title, '数据库前端', '主球的悬停文字还回原样（浏览器场景里查出来的：之前熄灭后还留着漏填那句）');
  const open = makeEnv({ api: makeApi(), chat: overdueChat(), ball: true, ballActive: true });
  open.api.run();
  ok(!open.ball.classes.has('acu-float-overdue') && open.ball.title === '数据库前端', '主球展开着（×）→ 不加、不改它的文字');
  ok(open.btn.classes.has(open.api.CLASS), '窗口里的 ⚡ 照常亮');
  eq(open.api.summary(), '有 1 张表漏填：甲 攒了 1 层、每 1 层一填', '点 ⚡ 时弹的那句话（手机上看不到悬停文字）');
}
{
  const bad = overdueChat();
  bad[2] = slotMsg({ storageFrame: frame({ sheetTimelineEvents: 'x' }) });
  const env = makeEnv({ api: makeApi(), chat: bad });
  env.btn.classes.add(env.api.CLASS);
  let threw = false;
  try { env.api.run(); } catch (_) { threw = true; }
  ok(!threw && env.api.list().length === 0 && !env.btn.classes.has(env.api.CLASS), '聊天里有形状不对的存档帧 → 算不出来，不亮、不往外抛');
  env.api.run(); env.api.run();
  eq(env.warns.length, 1, '每次都会失败的事只在控制台说一次');
}
{
  const env = makeEnv({ api: makeApi({ exportTableAsJson: () => { throw new Error('炸了'); } }), chat: overdueChat() });
  let threw = false;
  try { env.api.run(); } catch (_) { threw = true; }
  ok(!threw && env.api.list().length === 0, '读表抛错 → 不亮、不往外抛');
}

report('overdue-hint');
