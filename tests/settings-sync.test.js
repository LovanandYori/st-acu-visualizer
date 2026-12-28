// 设置的导出 / 导入 / 随酒馆保存（V17.8.10，做法源自 弦九 的「可视化DLC · 配置导出与导入」）
//
// 守的契约：
//   Y-1 核对规则覆盖 DEFAULT_CONFIG 的每一项，默认值都能原样通过
//   Y-2 外来内容逐项核对：能拼进 HTML / CSS 的字符串进不来；类型不对的整项跳过、不动本机
//   Y-3 导出 → 导入一圈不变；认 DLC 导出的文件（同格式、null = 恢复默认）和裸的界面设置
//   Y-4 导入不改「允许手动编辑表格」
//   Y-5 多设备：一台打开，别的设备下次打开自动用上；本机原来的设置留一份
//   Y-6 没刷新的旧页面把酒馆里的记录盖回旧的 / 盖没了：本机记得更新的那份，下次打开补存回去
//   Y-7 浏览器存储满：换来的设置本次生效，且不会在下次打开时拿本机旧设置盖掉酒馆里的
//   Y-8 同一浏览器登录另一个酒馆账号：以那个账号的记录为准，不拿本机的去盖
//   Y-9 跟屏幕大小有关的两项不同步；没打开时一次都不碰酒馆设置
//
// 跑的是真实源码（设置读写 + 整块同步代码）；「酒馆」按 ST 1.20.1 的做法模拟：存设置 = 用本页内存整个覆盖。
'use strict';

const vm = require('vm');
const { section, ok, eq, report } = require('./helpers/harness');
const { readSource, sliceRange, sliceDecl, buildScope } = require('./helpers/extract');

const src = readSource(process.argv[2]);
const keysBlock = sliceRange(src, "    const STORAGE_KEY_TABLE_ORDER = ", '    // HTML 转义工具', 'storage keys');
const dashKey = sliceDecl(src, '    const STORAGE_KEY_DASH_CONFIG = ', 'dash key');
const defaults = sliceRange(src, '    const DEFAULT_CONFIG = {', '    // 毛玻璃类主题', 'defaults + themes');
const palettes = sliceRange(src, '        const FONTS = [', '    // 数据库UI玻璃风格 token', 'fonts + colors');
// 同步代码就在设置读写和缓存之后、快照代码之前，连着一起抽
const syncBlock = sliceRange(src, '    const getSavedTableOrder = ', '    // 高楼层/大数据量下 localStorage', 'settings read/write + sync');

const UI = 'acu_ui_config_v18', DASH = 'acu_dash_config_v1', ORDER = 'acu_table_order', HEIGHTS = 'acu_table_heights',
  POS = 'acu_float_ball_pos', HIDDEN = 'acu_hidden_tables', META = 'acu_settings_sync_meta', BACKUP = 'acu_settings_before_sync', REC = 'st_acu_visualizer_settings';
const clone = v => JSON.parse(JSON.stringify(v));

// 一台设备 = 一份浏览器存储；open() = 打开（刷新）一次酒馆页面
function makeDevice(server, name) {
  const store = new Map();
  const dev = { name, store, full: false, get: k => (store.has(k) ? JSON.parse(store.get(k)) : null), set: (k, v) => store.set(k, JSON.stringify(v)) };
  dev.open = (opts = {}) => {
    const ext = clone(server.ext);
    const page = { ext, saves: 0, toasts: [], timers: [] };
    const localStorage = {
      getItem: k => (store.has(k) ? store.get(k) : null),
      removeItem: k => { store.delete(k); },
      setItem: (k, v) => { if (dev.full === true || (dev.full === 'settings' && !k.startsWith('acu_settings_'))) throw new Error('QuotaExceededError'); store.set(k, String(v)); },
    };
    const save = () => { page.saves++; server.ext = clone(ext); };
    page.saveTavern = save; // 用户在这个页面随便改了一下酒馆设置
    const toast = m => page.toasts.push(m);
    const api = vm.runInNewContext(buildScope([
      "const EXT_VERSION = 'test';", keysBlock, dashKey, defaults, palettes,
      'const applyConfigStyles = () => {}, removeFloatBall = () => {}, renderInterface = () => {}, scheduleOverdueCheck = () => {}, showSettingsModal = () => {};',
      'const getHostCtx = () => __ctx; const getCore = () => ({});',
      syncBlock,
    ], `{ UI_CONFIG_RULES, DEFAULT_CONFIG, SETTINGS_ITEMS, cleanSettings, collectSettings, getConfig, saveConfig, saveDashConfig, getDashConfig, saveTableOrder, getSavedTableOrder,
         saveHiddenTables, getHiddenTables, saveTableHeights, getTableHeights, buildSettingsFile, parseSettingsFile, importSettings, syncSettingsOnLoad, pushSettingsToTavern,
         getSyncMeta, setSyncMeta, getTavernStore, writeSyncRecord, nextSyncStamp, getSyncRecord, mirrorSyncFromOtherTab }`), {
      __ctx: opts.noTavern ? {} : { extensionSettings: ext, saveSettingsDebounced: save },
      localStorage, console: { ...console, error() {}, warn() {} }, URL, Blob, navigator: {}, document: {},
      window: { innerWidth: 1200, addEventListener() {}, toastr: { info: toast, warning: toast, success: toast, error: toast } },
      setTimeout: (fn) => { page.timers.push(fn); return page.timers.length; }, clearTimeout: (id) => { page.timers[id - 1] = null; },
    });
    Object.assign(page, api);
    page.flush = () => { const t = page.timers.splice(0); t.forEach(f => f && f()); };
    page.enable = () => { // 对应设置里打开开关（服务器上还没有别人的记录）
      const st = api.getTavernStore(), rec = api.getSyncRecord(st), at = api.nextSyncStamp(rec);
      const id = rec ? rec.id : 'id-' + name;
      api.writeSyncRecord(st, { on: true, id, at, storage: api.collectSettings(false) });
      api.setSyncMeta({ on: true, id, at });
    };
    api.syncSettingsOnLoad();
    return page;
  };
  return dev;
}
const newServer = () => ({ ext: { other_extension: { keep: 1 } } });

section('[Y-1] 核对规则和默认设置对得上');
{
  const p = makeDevice(newServer(), 'a').open();
  const missing = Object.keys(p.DEFAULT_CONFIG).filter(k => k !== 'dbTransparentMap' && !p.UI_CONFIG_RULES[k]);
  eq(missing, [], '每一项默认设置都有核对规则');
  const lost = Object.keys(p.UI_CONFIG_RULES).filter(k => p.UI_CONFIG_RULES[k](p.DEFAULT_CONFIG[k]) !== p.DEFAULT_CONFIG[k]);
  eq(lost, [], '默认值都能原样通过');
}

section('[Y-2] 外来内容逐项核对');
{
  const d = makeDevice(newServer(), 'a');
  d.set(HIDDEN, ['背包']);
  const p = d.open();
  const evil = '#"><img src=x onerror=alert(1)>';
  const { items, skipped } = p.cleanSettings({
    [UI]: { theme: '"><script>', highlightColor: evil, titleColor: '#12345', fontSize: '14px;}body{display:none', cardWidth: 99999, layout: 'vertical', showDashboard: 'yes', surprise: evil },
    [HEIGHTS]: { 背包: '300px" onclick="x', 任务: 400, constructor: 300 },
    [DASH]: { slot_1_1: { isEmpty: false, title: '<b>', text: '背包', rule: 'evil', capCols: '1, 1fr) } body {', capCol: '2', showCols: [1, 'x', 3] }, __proto__x: { rule: 'kv' } },
    [ORDER]: ['背包', 5, null, 'constructor', '背包', '任务'],
    acu_action_order: ['acu-btn-settings', 'toString', 'evil'],
    acu_table_styles: { 背包: 'grid', 任务: 'evil' },
    [HIDDEN]: 'not-a-list',
  }, true);
  eq(items[UI], { cardWidth: 500, layout: 'vertical' }, '界面设置：认不出的值丢掉，超范围的数字收回范围内，没见过的键不要');
  eq(items[HEIGHTS], { 任务: 400 }, '面板高度只收数字，对象自带的名字不收');
  eq(items[DASH], { slot_1_1: { isEmpty: false, title: '<b>', text: '背包', showCols: [1, 3], capCol: 2 } }, '仪表盘卡槽只收认识的字段，拼进样式里的列数必须是数字');
  eq(items[ORDER], ['背包', '任务'], '表格顺序只收表名、去重');
  eq(items.acu_action_order, ['acu-btn-settings'], '按钮顺序只收前端自己的按钮');
  eq(items.acu_table_styles, { 背包: 'grid' }, '视图只收两种');
  ok(!(HIDDEN in items) && skipped === 1, '类型不对的整项跳过并计数');
  p.importSettings(items);
  eq(p.getHiddenTables(), ['背包'], '被跳过的那一项，本机原来的不动');
}

section('[Y-2b] 角色卡分表方案（V17.9.1）也导得出、核对过才进来');
{
  const KEY = 'acu_card_sheet_toggler_v1';
  const d = makeDevice(newServer(), 'a');
  const plan = { autoApplyOnNewChat: false, cards: { 'char::a.png': { cardName: '甲', states: { sheet_b: 'off' }, names: { sheet_b: '背包' }, updatedAt: 5 }, 'char::old.png': { cardName: '旧', states: { sheet_b: 'freeze' }, updatedAt: 1 } } };
  d.set(KEY, plan);
  eq(JSON.parse(d.open().buildSettingsFile()).storage[KEY], plan, '原样导出，旧脚本存的（没有 names）也保持没有');
  eq(JSON.parse(makeDevice(newServer(), 'b').open().buildSettingsFile()).storage[KEY], null, '没用过分表开关的导出 null');
  const { items } = d.open().cleanSettings({ [KEY]: { autoApplyOnNewChat: 'x', evil: 1, cards: { constructor: plan.cards['char::a.png'], k: { cardName: 3, states: { a: 'boom', b: 'off' }, names: { b: 9, z: 'q' } }, none: { states: {} }, bad: 7 } } }, false);
  const imp = (v) => { const e = makeDevice(newServer(), 'c'); e.set(KEY, plan); const p = e.open(); p.importSettings({ [KEY]: v }); return e.get(KEY); };
  eq(Object.keys(imp({ autoApplyOnNewChat: true, cards: { n: plan.cards['char::a.png'] } }).cards), ['char::a.png', 'char::old.png', 'n'], '导入按卡合并，不冲掉本机的');
  eq(imp(null), plan, '导入的文件里没有分表方案：本机的不动');
  eq(clone(items[KEY]), { autoApplyOnNewChat: true, cards: { k: { cardName: '', states: { b: 'off' }, names: {}, updatedAt: 0 } } }, '认不出的状态、名字、卡都丢掉');
}

section('[Y-3] 导出 / 导入');
{
  const a = makeDevice(newServer(), 'a').open();
  a.saveConfig({ theme: 'sakura', fontSize: 16, highlightColor: '#a1B2c3', floatBall: true });
  a.saveTableOrder(['乙', '甲']); a.saveHiddenTables(['丙']); a.saveTableHeights({ 甲: 640 });
  a.saveDashConfig({ slot_2_1: { isEmpty: false, title: '主角', text: '主角信息', rule: 'kv', card: '张三', showCols: [1, 2] } });
  const text = a.buildSettingsFile();
  const bDev = makeDevice(newServer(), 'b'); const b = bDev.open();
  const r = b.parseSettingsFile('```json\n' + text + '\n```');
  ok(r.ok && r.skipped === 0, '带代码围栏的粘贴内容也认');
  b.importSettings(r.items);
  eq(b.collectSettings(true), a.collectSettings(true), '导入后和导出那边一模一样（含面板高度）');
  eq(b.getConfig().theme, 'sakura', '当场生效');
  eq(bDev.get(ORDER), ['乙', '甲'], '写进了存储，刷新后还在');
  // DLC 导出的文件：同一个格式，没设过的键是 null
  const dlc = JSON.stringify({ format: 'st-acu-visualizer-config', version: 1, exportedAt: 'x', storage: { [UI]: { theme: 'dark' }, [ORDER]: null, [DASH]: null } });
  const r2 = b.parseSettingsFile(dlc); b.importSettings(r2.items);
  ok(r2.ok && b.getConfig().theme === 'dark' && b.getConfig().fontSize === 13 && b.getSavedTableOrder() === null, 'DLC 的文件能导入，null 恢复默认');
  const r3 = b.parseSettingsFile('{"theme":"forest"}');
  eq([r3.ok, r3.items[UI].theme], [true, 'forest'], '只有界面设置那一段也认');
  const old = b.parseSettingsFile(JSON.stringify({ storage: { [UI]: { dbStyle: 'clear', dbAppleGlass: true } } })); b.importSettings(old.items);
  eq(b.getConfig().dbGlassStyle, 'off', '很老的「透明玻璃」残留不会被当成开了苹果毛玻璃');
  for (const [bad, why] of [['', '空'], ['{"a":', '不完整'], ['[1]', '不是对象'], ['{"hello":1}', '没有前端的设置'], ['x'.repeat(3e6), '太大']]) ok(b.parseSettingsFile(bad).ok === false, `拒绝：${why}`);
}

section('[Y-4] 导入不改「允许手动编辑表格」');
{
  const p = makeDevice(newServer(), 'a').open();
  const r = p.importSettings({ [UI]: { theme: 'dark', allowTableEdit: true } });
  ok(r.editHeld === true && p.getConfig().allowTableEdit === false, '文件里开着、本机关着：保持关，并告诉调用方');
  p.saveConfig({ allowTableEdit: true });
  p.importSettings({ [UI]: { theme: 'ocean', allowTableEdit: false } });
  ok(p.getConfig().allowTableEdit === true && p.getConfig().theme === 'ocean', '本机开着：保持开');
  p.importSettings({ [UI]: null });
  ok(p.getConfig().allowTableEdit === true && p.getConfig().theme === 'aurora', '恢复默认也不动它');
}

section('[Y-5] 一台打开，别的设备自动用上');
{
  const server = newServer(), pc = makeDevice(server, 'pc'), phone = makeDevice(server, 'phone');
  phone.set(UI, { theme: 'modern', fontSize: 11 }); phone.set(HEIGHTS, { 背包: 300 });
  const p1 = pc.open(); p1.saveConfig({ theme: 'dark' }); p1.saveTableOrder(['乙', '甲']); p1.saveTableHeights({ 背包: 900 });
  p1.enable();
  eq(server.ext.other_extension, { keep: 1 }, '别的扩展的设置原样');
  let ph = phone.open();
  eq([ph.getConfig().theme, ph.getSavedTableOrder()], ['dark', ['乙', '甲']], '手机打开就是电脑那一份');
  eq([ph.saves, ph.toasts.length], [0, 1], '只读不存；第一次被换掉时说一声');
  eq(phone.get(BACKUP)[UI].theme, 'modern', '手机原来的设置留了一份');
  eq(ph.getTableHeights(), { 背包: 300 }, '面板高度各用各的');
  ph.saveConfig({ fontSize: 18 }); ph.saveHiddenTables(['丙']); ph.flush();
  eq(ph.saves, 1, '连着改几项只存一次');
  const p2 = pc.open();
  eq([p2.getConfig().fontSize, p2.getHiddenTables(), p2.saves, p2.toasts.length], [18, ['丙'], 0, 0], '电脑下次打开拿到手机的改动，不再提示');
  ok(pc.get(BACKUP) === null, '一直跟着同步的设备不用留备份');
  eq(pc.open().saves + phone.open().saves, 0, '两边一样时谁都不再存（不会来回存）');
  // 改完马上关页面，没来得及存：下次打开补上
  const p3 = pc.open(); p3.saveConfig({ theme: 'cyber' });
  eq(server.ext[REC].storage[UI].theme, 'dark', '（对照）关页面时还没存进去');
  eq([pc.open().saves, server.ext[REC].storage[UI].theme], [1, 'cyber'], '下次打开自动补存');
}

section('[Y-6] 没刷新的旧页面把记录盖回旧的 / 盖没了');
{
  const server = newServer(), pc = makeDevice(server, 'pc'), phone = makeDevice(server, 'phone');
  const stale0 = phone.open();                       // 打开同步之前就开着的手机页面
  const p1 = pc.open(); p1.saveConfig({ theme: 'dark' }); p1.enable();
  stale0.saveTavern();
  ok(!server.ext[REC], '（对照）旧页面存一次酒馆设置，记录整条没了');
  pc.open();
  eq(server.ext[REC]?.storage[UI].theme, 'dark', '电脑再打开时补存回去');
  const stale1 = phone.open();
  const p2 = pc.open(); p2.saveConfig({ theme: 'forest' }); p2.flush();
  stale1.saveTavern();
  eq(server.ext[REC].storage[UI].theme, 'dark', '（对照）旧页面把它换回了旧的');
  eq(pc.open().getConfig().theme, 'forest', '电脑不会被旧的盖掉');
  eq(phone.open().getConfig().theme, 'forest', '手机刷新后也是新的');
  // 关掉同样
  const p3 = pc.open(), stale2 = phone.open(); const st = p3.getTavernStore(), rec = p3.getSyncRecord(st), at = p3.nextSyncStamp(rec);
  p3.writeSyncRecord(st, { ...rec, on: false, at }); p3.setSyncMeta({ on: false, id: rec.id, at });
  stale2.saveTavern(); pc.open();
  eq([server.ext[REC].on, pc.get(META).on], [false, false], '关掉之后被旧页面重新打开，也以更新的「关」为准');
  phone.open(); eq(phone.get(META).on, false, '手机跟着关');
}

section('[Y-7] 浏览器存储满');
{
  const server = newServer(), pc = makeDevice(server, 'pc'), phone = makeDevice(server, 'phone');
  phone.set(UI, { theme: 'modern' });
  const p1 = pc.open(); p1.saveConfig({ theme: 'dark' }); p1.enable();
  phone.full = true;
  const ph = phone.open();
  eq(ph.getConfig().theme, 'dark', '写不进存储，这次打开照样用新的');
  eq(phone.get(UI).theme, 'modern', '（对照）存储里还是旧的');
  const again = phone.open();
  eq([again.getConfig().theme, server.ext[REC].storage[UI].theme], ['dark', 'dark'], '再打开仍是新的，没有拿本机旧的去盖酒馆');
  // 只剩一点点空间：设置写不进，几十个字节的编号写得进——编号不能说自己已经是最新
  phone.full = 'settings'; phone.open(); phone.full = false;
  eq([phone.open().getConfig().theme, server.ext[REC].storage[UI].theme], ['dark', 'dark'], '编号写得进、设置写不进时也一样');
}

section('[Y-8] 同一浏览器换酒馆账号');
{
  const s1 = newServer(), s2 = newServer(), pc = makeDevice(s1, 'pc'), other = makeDevice(s2, 'other');
  const o = other.open(); o.saveConfig({ theme: 'sky' }); o.enable();
  s2.ext[REC].at = 5; // 另一个账号的记录比本机的编号旧
  const p1 = pc.open(); p1.saveConfig({ theme: 'dark' }); p1.enable();
  const keep = clone(s2.ext[REC]);
  s1.ext = s2.ext; // 换账号登录：浏览器存储还是那份，酒馆设置是另一个人的
  eq([pc.open().getConfig().theme, s1.ext[REC]], ['sky', keep], '用那个账号的设置，没有动它的记录');
}

section('[Y-9] 没打开时不碰酒馆；没有接口时照常用');
{
  const server = newServer(), pc = makeDevice(server, 'pc');
  const p = pc.open(); p.saveConfig({ theme: 'dark' }); p.saveTableOrder(['a']); p.flush();
  eq([p.saves, REC in server.ext], [0, false], '没打开：一次都不存');
  const q = pc.open({ noTavern: true }); q.saveConfig({ theme: 'ocean' }); q.flush();
  eq(q.getConfig().theme, 'ocean', '酒馆没有这个接口：设置照常存在本机');
  p.enable();
  ok(!(HEIGHTS in server.ext[REC].storage) && !(POS in server.ext[REC].storage), '记录里没有面板高度和球的位置');
  // 另一个标签页：只换内存里的，不触发保存
  const tab2 = pc.open(); const tab1 = pc.open(); tab1.saveConfig({ theme: 'retro' }); tab1.flush();
  const before = tab2.saves; tab2.mirrorSyncFromOtherTab();
  eq([tab2.saves - before, tab2.ext[REC].at === tab1.ext[REC].at], [0, true], '别的标签页改了：本页内存跟上，但不替它存');
}

report('settings-sync');
