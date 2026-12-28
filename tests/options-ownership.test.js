// 行动选项的归属与显隐
//
// 用户拍板的规则（V17.7.5）：选项只属于「填出它的那一楼」。
// **当且仅当最新楼层是 AI 楼、且这一楼有自己的选项时才显示**；AI 楼一旦不再是最新楼层，它的选项就不出现。
//
// 此前的实现是「发送时藏起，最新 AI 楼一换就解除」——而新 AI 楼在**开始生成**那一刻就出现了，
// 于是第 3 个 AI 楼刚开始生成就把第 2 楼的旧选项挂上来，一直挂到新选项填完（用户实报）。
//
// 守的契约：
//   O-1 最新楼层身份：跳过隐藏/系统楼；用户楼 → null；含 swipe_id 与 send_date（滑新回复 / 删楼重生成都算另一楼）
//   O-2 用户实报场景逐步回放：发送 → 用户楼入楼 → 新 AI 楼生成中 → 生成中 DB 回退数据 → 生成结束 → 填表完成
//   O-3 滑动生成新回复 / 滑回已有回复 / 删楼后同楼号重新生成
//   O-4 后台（quiet / dryRun）生成不影响归属；生成被停止时撤销「发送时先藏」
//   O-5 拿不到聊天数据时保持旧行为（显示）
//   O-6 syncOptionsVisibility：该藏立刻拿掉、该显才重渲染（编辑中/目标楼未挂载时不打扰）
//   O-7 renderInterface 真的走这套规则（源码顺序检查：renderInterface 体量太大无法整体进 vm，如实标注）
//   O-9 点了发送酒馆却没去生成（斜杠命令 / 没连上 API：有「开始生成」没有「生成结束」）→ 约 4 秒后把选项放回来；
//       真在生成、数据库在做发送前任务、认不出酒馆状态时都不放（V17.8.8）
//   O-10 该显示选项却没有任何按钮（选项表为空）→ 楼层事件不再反复整体重绘（V17.8.8）
//   O-11 哪些表算选项表：导航栏和仪表盘卡槽的「绑定表格」共用同一个判断（V17.8.8：卡槽里以前能选到选项表）
'use strict';

const { section, ok, eq, report } = require('./helpers/harness');
const { readSource, sliceConstFn, buildScope } = require('./helpers/extract');
const vm = require('vm');

const src = readSource(process.argv[2]);

const decl = {
  latestKey: sliceConstFn(src, 'const getLatestFloorKey = () => {', 'getLatestFloorKey'),
  note: sliceConstFn(src, 'const noteOptionDataChange = (optionStr) => {', 'noteOptionDataChange'),
  show: sliceConstFn(src, 'const shouldShowOptions = () => {', 'shouldShowOptions'),
  sync: sliceConstFn(src, 'const syncOptionsVisibility = () => {', 'syncOptionsVisibility'),
  suppress: sliceConstFn(src, 'const suppressOptionsForSend = () => {', 'suppressOptionsForSend'),
  hostShows: sliceConstFn(src, 'const hostShowsGenerating = () => {', 'hostShowsGenerating'),
  watch: sliceConstFn(src, 'const armSendWatch = () => {', 'armSendWatch'),
  floorEvents: sliceConstFn(src, 'const trySubscribeFloorEvents = () => {', 'trySubscribeFloorEvents'),
};

const fwd = (name) => `const ${name} = (...a) => __deps.${name}(...a);`;

/**
 * 把真实源码装进同一个 strict 作用域：状态变量与生产代码同名，
 * 宿主事件通过真实的 trySubscribeFloorEvents 订阅到假事件总线上。
 */
function makeWorld({ chat = [], noChat = false } = {}) {
  const handlers = {};
  const timers = [];
  // 发送看门狗用的是秒级定时器：单独排队，由 w.tick() 一次走一格（混进上面的队列会在 emit 里被立刻跑完）
  const slowTimers = [];
  // 酒馆界面的「生成中」样子：stop=null 表示页面上没有停止按钮（认不出来）
  const host = { stop: 'none', generating: false };
  const fakeDoc = {
    getElementById: (id) => (id === 'mes_stop' && host.stop !== null ? { __stop: true } : null),
    body: { get dataset() { return host.generating ? { generating: 'true' } : {}; } },
  };
  const evTypes = Object.fromEntries(['GENERATION_STARTED', 'GENERATION_ENDED', 'GENERATION_STOPPED',
    'MESSAGE_SENT', 'MESSAGE_RECEIVED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED'].map(n => [n, n]));
  const dom = { optionsPresent: false, removed: 0, renders: 0, editing: false, targetMounted: true };
  const $ = (sel) => {
    if (sel !== '.acu-embedded-options-container') throw new Error('unexpected selector ' + sel);
    return { length: dom.optionsPresent ? 1 : 0, remove() { if (dom.optionsPresent) dom.removed++; dom.optionsPresent = false; } };
  };
  const deps = {
    getHostChat: () => (noChat ? null : chat),
    getCore: () => ({ $ }),
    inEditingContext: () => dom.editing,
    getEmbeddedTargetBlock: () => (dom.targetMounted ? {} : null),
    // 真实 renderInterface 会按 shouldShowOptions 决定是否注入选项；这里只模拟这一条
    renderInterface: () => { dom.renders++; dom.optionsPresent = api.shouldShow(); },
    getHostEventBus: () => ({ evSrc: { on: (n, fn) => { handlers[n] = fn; } }, evTypes }),
    // 与浏览器一样异步：先排队，事件处理返回后再统一执行（同步执行会让「已排程」标记永远清不掉）
    setTimeout: (cb, ms) => { if (ms >= 1000) { slowTimers.push(cb); return 1000 + slowTimers.length; } timers.push(cb); return timers.length; },
    clearTimeout: () => { slowTimers.length = 0; },
  };
  const api = vm.runInNewContext(buildScope([
    fwd('getHostChat'), fwd('getCore'), fwd('inEditingContext'), fwd('getEmbeddedTargetBlock'),
    fwd('renderInterface'), fwd('getHostEventBus'), fwd('setTimeout'), fwd('clearTimeout'),
    'const $ = (...a) => __deps.getCore().$(...a);',
    "let lastOptionDataCheck = '';", 'let optionsOwnerFloorKey = null;',
    'let hostGenerating = false;', 'let optionsSendSuppressedKey = null;',
    'let sendWatchTimer = null;', 'let optionsNothingToShowKey = null;', 'const SEND_WATCH_MS = 2000;',
    // 悬浮球形态（V17.8.1）另有分支，这里测的是默认形态
    'const isFloatMode = () => false;',
    // 漏填提醒（V17.8.7）也挂在这些楼层事件上，它自己的行为由 overdue-hint 套件守
    'const scheduleOverdueCheck = () => {};',
    'let cardSheetAutoTimer = null; const scheduleCardSheetAuto = () => {};',
    decl.latestKey, decl.note, decl.show, decl.sync, decl.hostShows, decl.watch, decl.suppress, decl.floorEvents,
  ], `{
    latestKey: getLatestFloorKey, note: noteOptionDataChange, shouldShow: shouldShowOptions,
    sync: syncOptionsVisibility, suppress: suppressOptionsForSend, subscribe: trySubscribeFloorEvents,
    state: () => ({ owner: optionsOwnerFloorKey, generating: hostGenerating, suppressed: optionsSendSuppressedKey }),
    setNothingKey: (v) => { optionsNothingToShowKey = v; }, nothingKeyNow: () => lastOptionDataCheck + '|' + getLatestFloorKey(),
  }`), { __deps: deps, Array, String, Number, Object, console,
         window: { document: fakeDoc }, document: fakeDoc, getComputedStyle: () => ({ display: host.stop }) });
  api.subscribe();
  // 一次渲染 = 记下选项数据 + 按规则决定挂不挂（与 renderInterface 中的调用顺序一致）
  const render = (optionStr) => { api.note(optionStr); dom.optionsPresent = api.shouldShow(); };
  const emit = (name, ...args) => {
    if (handlers[name]) handlers[name](...args);
    while (timers.length) timers.shift()();
  };
  // 看门狗走一格（2 秒）：跑掉当前排着的那一个，它自己可能再排下一个
  const tick = () => { const cb = slowTimers.shift(); if (cb) cb(); while (timers.length) timers.shift()(); };
  return { api, chat, dom, host, render, emit, tick, pendingTicks: () => slowTimers.length, visible: () => dom.optionsPresent };
}

let clock = 1000;
const ai = (extra = {}) => ({ name: 'A', mes: 'x', send_date: String(clock++), ...extra });
const user = () => ({ is_user: true, mes: 'u', send_date: String(clock++) });

section('[O-1] 最新楼层身份');
{
  const w = makeWorld({ chat: [user(), ai({ swipe_id: 0, send_date: 'd1' })] });
  eq(w.api.latestKey(), '1|0|d1', 'AI 楼 → 楼号|swipe_id|send_date');
  w.chat.push(user());
  eq(w.api.latestKey(), null, '最新是用户楼 → null（不显示）');
  w.chat.push({ is_system: true, mes: 'note', send_date: 'sys' });
  eq(w.api.latestKey(), null, '末尾的隐藏/系统楼被跳过，看的是它前面那楼（用户楼 → null）');
  w.chat.splice(2);
  w.chat.push({ is_system: true, mes: 'note', send_date: 'sys' });
  eq(w.api.latestKey(), '1|0|d1', 'AI 楼后面跟一条隐藏/系统楼 → 仍认这个 AI 楼');
  w.chat.splice(2);
  w.chat[1].swipe_id = undefined;
  eq(w.api.latestKey(), '1|0|d1', '新楼尚无 swipe_id → 按 0 计（与生成结束后补上的 0 同一身份）');
  ok(makeWorld({ chat: [] }).api.latestKey() === null, '空聊天 → null');
}

section('[O-2] 用户实报场景：新 AI 楼开始生成时不得显示上一楼的选项');
{
  const w = makeWorld({ chat: [user(), ai(), user(), ai()] }); // 第 2 个 AI 楼是最新楼
  w.render('O2');
  ok(w.visible(), '第 2 个 AI 楼是最新楼且有选项 → 显示');

  w.api.suppress();
  ok(!w.visible(), '点发送（或点选项自动发送）→ 立即藏起');
  w.render('O2');
  ok(!w.visible(), '用户楼尚未入楼期间（剧情推进等）有渲染 → 仍藏着');

  w.chat.push(user()); w.emit('MESSAGE_SENT', 4);
  ok(!w.visible(), '用户楼入楼 → 最新楼不是 AI 楼 → 不显示');

  w.emit('GENERATION_STARTED', 'normal', {}, false);
  w.chat.push(ai());
  w.render('O2');
  ok(!w.visible(), '第 3 个 AI 楼开始生成 → 不显示第 2 楼的选项（本次修复的核心）');

  w.render('O2-rollback');
  ok(!w.visible(), '生成中 DB 发来的数据变化（回退/重放）→ 不认领，仍不显示');
  ok(w.api.state().owner !== w.api.latestKey(), '且归属没有被挪给正在生成的新楼');

  w.emit('GENERATION_ENDED', 5);
  w.render('O2-rollback');
  ok(!w.visible(), '生成结束但新选项还没填 → 仍不显示');

  w.render('O3');
  ok(w.visible(), '填表写入新选项 → 归属第 3 个 AI 楼并显示');
  eq(w.api.state().suppressed, null, '「发送时先藏」已随生成结束撤销');
}

section('[O-3] 滑动 / 滑回 / 删楼后重新生成');
{
  const w = makeWorld({ chat: [user(), ai({ swipe_id: 0 })] });
  w.render('S0');
  ok(w.visible(), '起点：最新 AI 楼有选项');

  w.chat[1].swipe_id = 1; w.emit('MESSAGE_SWIPED', 1);
  ok(!w.visible(), '滑到新回复 → 这一版还没有选项 → 立即撤掉');
  w.emit('GENERATION_STARTED', 'swipe', {}, false);
  w.render('S-prev-floor');
  ok(!w.visible(), '生成中 DB 回退到上一楼的选项 → 不显示');
  w.emit('GENERATION_ENDED', 1);
  w.render('S1');
  ok(w.visible(), '新回复填完选项 → 显示');

  w.chat[1].swipe_id = 0; w.emit('MESSAGE_SWIPED', 1);
  ok(!w.visible(), '滑回旧回复（不生成）→ 先撤掉');
  w.render('S0');
  ok(w.visible(), 'DB 换回该回复的数据 → 归属它并显示');

  const r = makeWorld({ chat: [user(), ai({ swipe_id: 0 })] });
  r.render('R0');
  const sameIndex = '1|0|';
  r.chat.splice(1, 1); r.emit('MESSAGE_DELETED', 1);
  r.emit('GENERATION_STARTED', 'regenerate', {}, false);
  r.chat.push(ai({ swipe_id: 0 }));
  ok(r.api.latestKey().startsWith(sameIndex) && !r.visible(), '删楼后同楼号重新生成 → 视为另一楼，不显示旧选项');
}

section('[O-4] 后台生成不影响归属；停止生成撤销「先藏」');
{
  const w = makeWorld({ chat: [user(), ai()] });
  w.emit('GENERATION_STARTED', 'quiet', {}, false);
  w.emit('GENERATION_STARTED', 'normal', {}, true);
  w.emit('GENERATION_STARTED', 'normal', { quiet_prompt: 'x' }, false);
  ok(w.api.state().generating === false, 'quiet / dryRun / quiet_prompt 都不算前台生成');
  w.render('Q1');
  ok(w.visible(), '因而此时的数据变化照常认领');

  w.api.suppress();
  ok(!w.visible(), '点了发送 → 藏起');
  w.emit('GENERATION_STOPPED');
  ok(w.api.shouldShow(), '生成被停止、最新楼没变 → 撤销「先藏」，原选项可再显示');
  ok(w.dom.renders === 1 && w.visible(), '并通过一次常规渲染挂回来');
}

section('[O-5] 拿不到聊天数据时保持旧行为');
{
  const w = makeWorld({ noChat: true });
  w.render('X');
  ok(w.visible(), 'getHostChat 为 null → 无从判断，照常显示');
}

section('[O-6] syncOptionsVisibility：该藏立刻拿掉、该显才重渲染');
{
  const w = makeWorld({ chat: [user(), ai()] });
  w.render('A');
  w.chat.push(user());
  w.api.sync();
  ok(!w.visible() && w.dom.removed === 1 && w.dom.renders === 0, '不该显示 → 直接移除，不做整体重渲染');
  w.chat.pop();
  w.dom.editing = true;
  w.api.sync();
  ok(w.dom.renders === 0, '该显示但用户正在编辑 → 不打扰（下一次渲染自然补上）');
  w.dom.editing = false;
  w.dom.targetMounted = false;
  w.api.sync();
  ok(w.dom.renders === 0, '该显示但目标楼没挂载（虚拟化翻到别处）→ 不空渲染');
  w.dom.targetMounted = true;
  w.api.sync();
  ok(w.dom.renders === 1 && w.visible(), '该显示且缺 → 一次常规渲染挂回来');
  w.api.sync();
  ok(w.dom.renders === 1, '已显示 → 不重复渲染');
}

section('[O-9] 点了发送酒馆却没去生成：约 4 秒后把选项放回来');
{
  // 斜杠命令：有「开始生成」，没有用户楼、没有「生成结束」，停止按钮从头到尾没亮
  let w = makeWorld({ chat: [user(), ai()] });
  w.render('S1');
  w.api.suppress();
  w.emit('GENERATION_STARTED', 'normal', {}, false);
  ok(!w.visible() && w.api.state().generating === true, '点发送 → 藏起，酒馆发了「开始生成」');
  w.tick();
  ok(!w.visible(), '2 秒时只看到一次「不在生成」→ 还不放（给酒馆留出亮停止按钮的时间）');
  w.tick();
  ok(w.visible() && w.api.state().suppressed === null, '4 秒时第二次看到「不在生成」、楼层也没变 → 选项放回来');
  ok(w.api.state().generating === false, '同时把卡住的「生成中」标记复位');
  eq(w.pendingTicks(), 0, '放回来之后看门狗停掉');

  // 真在生成：停止按钮亮着（或 body 带 data-generating）→ 一直不放
  w = makeWorld({ chat: [user(), ai()] });
  w.render('S2');
  w.api.suppress();
  w.host.stop = 'flex';
  w.tick(); w.tick(); w.tick();
  ok(!w.visible() && w.pendingTicks() === 1, '停止按钮亮着（生成中 / 数据库在做发送前任务）→ 不放，继续看');
  w.host.stop = 'none'; w.host.generating = true;
  w.tick(); w.tick();
  ok(!w.visible(), 'body 带 data-generating 也算生成中');
  w.host.generating = false;
  w.tick();
  ok(!w.visible(), '刚不忙的第一次 → 重新从头数，不放');
  w.tick();
  ok(w.visible(), '连续两次不忙 → 放回来');

  // 正常发送：用户楼入楼后看门狗自己退出
  w = makeWorld({ chat: [user(), ai()] });
  w.render('S3');
  w.api.suppress();
  w.chat.push(user()); w.emit('MESSAGE_SENT', 2);
  w.tick();
  ok(!w.visible() && w.pendingTicks() === 0, '用户楼入楼（最新楼变了）→ 看门狗退出，不再排下一次');

  // 生成结束先到：事件已经解除了「先藏」，看门狗不重复处理
  w = makeWorld({ chat: [user(), ai()] });
  w.render('S4');
  w.api.suppress();
  w.emit('GENERATION_STOPPED');
  const rendersAfterStop = w.dom.renders;
  w.tick();
  ok(w.dom.renders === rendersAfterStop && w.pendingTicks() === 0, '「生成结束/停止」已解除 → 看门狗退出，不多渲染');

  // 认不出酒馆状态（页面上没有停止按钮）：保持旧行为，不放
  w = makeWorld({ chat: [user(), ai()] });
  w.render('S5');
  w.api.suppress();
  w.host.stop = null;
  w.tick(); w.tick();
  ok(!w.visible() && w.pendingTicks() === 0, '页面上找不到停止按钮 → 什么都不做（保持原行为）');

  // 最新楼是用户楼时点发送：没有可放回的选项，不起看门狗
  w = makeWorld({ chat: [user(), ai(), user()] });
  w.api.suppress();
  eq(w.pendingTicks(), 0, '最新楼不是 AI 楼 → 不起看门狗');

  // 连点两次发送：只留一个看门狗
  w = makeWorld({ chat: [user(), ai()] });
  w.render('S6');
  w.api.suppress(); w.api.suppress();
  eq(w.pendingTicks(), 1, '连点两次发送 → 只有一个看门狗在排队');
}

section('[O-10] 没有可显示的选项时，楼层事件不反复整体重绘');
{
  const w = makeWorld({ chat: [user(), ai()] });
  w.api.note('EMPTY-OPTIONS-TABLE');           // 选项表存在但没有任何选项：归属认领了，却画不出按钮
  w.api.setNothingKey(w.api.nothingKeyNow());  // renderInterface 在这种情况下记下的标记
  w.api.sync(); w.api.sync();
  eq(w.dom.renders, 0, '选项数据和最新楼层都没变 → 不重绘');
  w.api.note('NEW-OPTIONS');
  w.api.sync();
  eq(w.dom.renders, 1, '选项数据变了 → 照常重绘一次');
  w.dom.optionsPresent = false;
  w.api.setNothingKey(w.api.nothingKeyNow());
  w.chat.push(user()); w.chat.push(ai());
  w.api.note('NEW-OPTIONS-2');
  w.api.sync();
  eq(w.dom.renders, 2, '最新楼层变了 → 照常重绘');
  const r0 = src.indexOf('const renderInterface = (forceRefresh = false) => {');
  const body = src.slice(r0, src.indexOf('insertHtmlToPage(html);', r0));
  ok(/optionsNothingToShowKey = \(!optionBtnContent && shouldShowOptions\(\)\) \? `\$\{lastOptionDataCheck\}\|\$\{getLatestFloorKey\(\)\}` : null;/.test(body),
    'renderInterface 每次渲染都重新记这个标记（画出了按钮就清掉）');
}

section('[O-11] 哪些表算选项表');
{
  const isOpt = vm.runInNewContext(buildScope([sliceConstFn(src, 'const isOptionSheetEntry = (name, sheet) => {', 'isOptionSheetEntry')], 'isOptionSheetEntry'),
    { Array, String });
  ok(isOpt('行动选项', { key: 'sheet_x', headers: ['row_id', '甲'] }), '表名含「选项」→ 是');
  ok(isOpt('随便', { key: 'sheet_OptionsNew', headers: ['row_id', '甲'] }), '默认选项表的 key（sheet_OptionsNew）→ 是');
  ok(isOpt('下一步', { key: 'sheet_y', headers: ['row_id', '选项一', '选项二', ' 选项三'] }), '除 row_id 外的列名都以「选项」开头 → 是');
  ok(!isOpt('任务表', { key: 'sheet_t', headers: ['row_id', '任务', '可选项'] }), '只是某一列带「选项」字样 → 不是');
  ok(!isOpt('背包', { key: 'sheet_b', headers: ['row_id', '物品', '数量'] }), '普通表 → 不是');
  ok(!isOpt('空表头', { key: 'sheet_e', headers: ['row_id'] }), '只有 row_id 一列 → 不是');
  ok(!isOpt('没有表头', { key: 'sheet_n' }), '没有表头信息 → 不是');
  ok(!isOpt(123, { key: 'sheet_n', headers: ['row_id', '甲'] }), '表名是数字也不抛错');
  // 接线（源码检查，非行为测试）：两处用的是同一个函数
  const r0 = src.indexOf('const renderInterface = (forceRefresh = false) => {');
  const navBody = src.slice(r0, src.indexOf('insertHtmlToPage(html);', r0));
  ok(/if \(isOptionSheetEntry\(k, sheet\)\) \{/.test(navBody), '导航栏分表时用它把选项表分出去');
  const s0 = src.indexOf('const showDashSlotSettings = (slotId) => {');
  const slotBody = src.slice(s0, src.indexOf('<select id="slot-table"', s0));
  ok(/const tableNames = Object\.keys\(processedTables\)\.filter\(n => !isOptionSheetEntry\(n, processedTables\[n\]\)\);/.test(slotBody),
    '仪表盘卡槽的「绑定表格」列表里去掉选项表（浏览器场景 T25 守实际行为）');
}

section('[O-7] renderInterface 接线（源码顺序检查，非行为测试）');
{
  const r0 = src.indexOf('const renderInterface = (forceRefresh = false) => {');
  const body = src.slice(r0, src.indexOf('insertHtmlToPage(html);', r0));
  const noteAt = body.indexOf('noteOptionDataChange(optionStr);');
  const gate = body.match(/optionTables\.length > 0 && shouldShowOptions\(\)/g) || [];
  ok(r0 > 0 && noteAt > 0, '渲染时先把选项数据交给 noteOptionDataChange 认领归属');
  eq(gate.length, 1, '生成选项按钮恰好一处，且受 shouldShowOptions 门控');
  ok(noteAt < body.search(/optionTables\.length > 0 && shouldShowOptions/), '认领发生在门控判断之前（否则本次渲染用的是旧归属）');
  ok(!/hideOptionsUntilUpdate|hiddenOptionsAnchor/.test(src), '旧的「换楼即解除隐藏」状态已彻底移除（防新旧两套规则并存）');
}

section('[O-8] 首页（关掉聊天后）：助手欢迎语不是楼层');
{
  // 宿主关聊天后欢迎页先于其他 CHAT_CHANGED 监听执行，往 chat[] 塞一条非用户、非系统的助手欢迎语；
  // DB 因 chat[] 非空不清表，仍留着上一个聊天的选项 → 用户实报「首页出现选项」。
  const hostDecl = {
    noChat: sliceConstFn(src, 'const isNoChatOpen = (ctx) => {', 'isNoChatOpen'),
    ctx: sliceConstFn(src, 'const getHostCtx = () => {', 'getHostCtx'),
    chat: sliceConstFn(src, 'const getHostChat = () => {', 'getHostChat'),
    has: sliceConstFn(src, 'const hostHasNoChatOpen = () => {', 'hostHasNoChatOpen'),
    aiMesid: sliceConstFn(src, 'const getLatestAiMesidFromChat = () => {', 'getLatestAiMesidFromChat'),
    target: sliceConstFn(src, 'const getEmbeddedTargetBlock = () => {', 'getEmbeddedTargetBlock'),
    floors: sliceConstFn(src, 'const collectAiMessageFloors = () => {', 'collectAiMessageFloors'),
  };
  const greeting = { name: 'Assistant', mes: 'hi', is_user: false, is_system: false, send_date: 'g', extra: { type: 'assistant_message' } };
  const welcomePrompt = { name: 'System', mes: 'prompt', is_user: false, is_system: true, send_date: 'p' };
  const mount = (host) => {
    const domMes = [{ tag: 'greeting-mes' }];
    const $ = (sel) => {
      if (sel === '#chat > .mes') return { get: () => domMes };
      return { length: 1, find: () => ({ length: 1 }), closest: () => ({ attr: () => '0' }) };
    };
    const ST = { getContext: () => host };
    return vm.runInNewContext(buildScope([
      'const getCore = () => ({ $: __deps.$ });',
      'const detectTTBounded = () => __deps.bounded;',
      'const isEmbeddableAiMes = () => true;', // DOM 上欢迎语与 AI 楼无异
      'const blockOfMes = () => ({ block: true });',
      "let lastOptionDataCheck = '';", 'let optionsOwnerFloorKey = null;',
      'let hostGenerating = false;', 'let optionsSendSuppressedKey = null;',
      hostDecl.noChat, hostDecl.ctx, hostDecl.chat, hostDecl.has, hostDecl.aiMesid, hostDecl.target, hostDecl.floors,
      decl.latestKey, decl.note, decl.show,
    ], `{ target: getEmbeddedTargetBlock, floors: collectAiMessageFloors, note: noteOptionDataChange,
         show: shouldShowOptions, latest: getLatestFloorKey, chat: getHostChat }`),
      { __deps: { $, bounded: !!host.__bounded }, window: { SillyTavern: ST }, Array, String, Number, Object, console });
  };

  for (const bounded of [false, true]) {
    const tag = bounded ? '（虚拟化）' : '（非虚拟化）';
    const home = { chat: [greeting, welcomePrompt], getCurrentChatId: () => undefined, __bounded: bounded };
    const h = mount(home);
    h.note('上一个聊天残留的选项');
    ok(!h.show(), '首页 + DB 残留选项 → 不显示选项' + tag);
    ok(h.target() === null, '首页 → 没有可挂的目标楼（仪表盘/原文框也不挂）' + tag);
    eq(h.floors().length, 0, '首页 → 「全部 AI 楼」范围也为空' + tag);
  }
  {
    const open = { chat: [greeting], getCurrentChatId: () => 'chat-1' };
    const h = mount(open);
    h.note('S');
    ok(h.show() && h.target() !== null, '打开了聊天（即便首楼是同样形态的开场白）→ 照常显示');
  }
  {
    const old = { chat: [greeting] }; // 宿主没有 getCurrentChatId
    const h = mount(old);
    h.note('S');
    ok(h.show(), '宿主不提供 getCurrentChatId → 保持旧行为');
  }
  {
    const h = mount({ chat: [greeting], getCurrentChatId: () => { throw new Error('boom'); } });
    ok(Array.isArray(h.chat()) && h.chat().length === 1, 'getCurrentChatId 抛错 → 按有聊天处理，不吞掉聊天数据');
  }
}

report('options-ownership');
