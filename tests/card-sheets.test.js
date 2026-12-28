// 角色卡分表开关（V17.9.1，源自独立脚本「数据库·角色卡分表快捷开关」）
//
// 守的契约：
//   K-1 拼模板以当前聊天的为底：只动要开关的表，本聊天自己的表、改过的说明和频率不丢；不交回数据行
//   K-2 停更 = 频率 0；恢复时回到全局的频率；老模板里表示「跟随全局」的 0 不会被当成停更
//   K-3 记住的方案：只记和默认不同的；换了全局模板按名字对回来；旧脚本存的格式照样读
//   K-4 动态查询的引用：中文表名、单 / 双引号、as、db、<if>；不误报
//   K-5 提交：人已经切走就作废；数据库忙 / 拒绝时不记方案；成功后记在提交时的那张卡上
//
// 跑的是真实源码；数据库的模板接口是假的（真数据库上的整套流程见 tests/sheet-toggler-harness.py）。
'use strict';

const vm = require('vm');
const { section, ok, eq, report } = require('./helpers/harness');
const { readSource, sliceRange, sliceDecl, buildScope } = require('./helpers/extract');

const src = readSource(process.argv[2]);
const block = sliceRange(src, '    const CARD_SHEET_AUTO_DELAY_MS = ', '    // ── 同一张卡开新聊天时自动套用 ──', 'card sheets core');
const cellText = sliceDecl(src, '    const cellText = ', 'cellText');
const clone = v => JSON.parse(JSON.stringify(v));

const sheet = (name, i, extra = {}) => ({ uid: 'x', name, orderNo: i, content: [['row_id', 'a', 'b'], ...(extra.rows || [])],
  sourceData: { note: extra.note || '', ddl: extra.ddl || '' }, updateConfig: { uiSentinel: -1, updateFrequency: extra.freq === undefined ? -1 : extra.freq } });
const tpl = (sheets, sentinel = -1) => ({ mate: { type: 'chatSheets', version: 1, ...(sentinel === null ? {} : { updateConfigUiSentinel: sentinel }) }, ...sheets });
const GLOBAL = () => tpl({ sheet_g: sheet('全局数据表', 0), sheet_b: sheet('背包', 1, { rows: [['1', '新手包', '1']] }), sheet_t: sheet('任务', 2, { freq: 0 }), sheet_z: sheet('纪要表', 3, { freq: 2 }) });

function make(globalTpl, chatTpl, opts = {}) {
  const env = { plans: opts.plans || null, imported: [], busy: false, reject: null, ctx: { chatId: 'c1', characterId: 0, characters: [{ name: '阿离', avatar: 'ali.png' }, { name: '白夜', avatar: 'by.png' }], chat: [{ mes: 'hi' }] } };
  const db = {
    getTableTemplate: ({ scope }) => clone(scope === 'global' ? globalTpl : (env.chat || chatTpl || globalTpl)),
    isTableFillInProgress: () => env.busy,
    importTemplateFromData: async (t, o) => { env.imported.push([clone(t), clone(o)]); if (env.onImport) env.onImport(); if (env.reject) return { success: false, error: env.reject }; env.chat = clone(t); return { success: true }; },
  };
  const api = vm.runInNewContext(buildScope([
    cellText, "const isPlainObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);",
    'const getHostCtx = () => env.ctx, isNoChatOpen = (c) => !c.chatId, getCore = () => ({ getDB: () => env.db });',
    'const getCardSheetPlans = () => env.plans || { autoApplyOnNewChat: true, cards: {} }, saveCardSheetPlans = (p) => { env.plans = JSON.parse(JSON.stringify(p)); return true; };',
    block,
  ], '{ readCardSheetView, buildCardSheetTemplate, savedCardStates, rememberCardStates, findBrokenSheetQueries, mentionsName, applyCardSheets, submitCardSheets, getCurrentCard, defaultSheetState }'),
  { env, console: { ...console, error() {}, warn() {} }, window: {} });
  env.db = db;
  return { env, ...api };
}
const names = t => Object.keys(t).filter(k => k.startsWith('sheet_')).map(k => t[k]).sort((a, b) => a.orderNo - b.orderNo).map(s => s.name);
const byName = (t, n) => Object.values(t).find(s => s && s.name === n);

section('[K-1] 以当前聊天的模板为底');
{
  // 聊天里 key 被数据库重编过，带着当时的数据行，纪要表改过说明和频率，另有一张自己的表
  const chat = tpl({ sheet_quan: sheet('全局数据表', 0, { rows: [['1', '正在发生', 'x']] }), sheet_bei: sheet('背包', 1, { rows: [['1', '药水', '2']] }),
    sheet_own: sheet('好感度', 2, { note: '自己的' }), sheet_ren: sheet('任务', 3, { freq: 0 }), sheet_ji: sheet('纪要表', 4, { freq: 5, note: '改过' }) });
  const m = make(GLOBAL(), chat);
  const v = m.readCardSheetView();
  eq(clone(v.states), { sheet_g: 'on', sheet_b: 'on', sheet_t: 'freeze', sheet_z: 'on' }, '按名字对上聊天里重编过 key 的表');
  const { template: t } = m.buildCardSheetTemplate(v, { ...v.states, sheet_t: 'off' });
  eq(names(t), ['全局数据表', '背包', '好感度', '纪要表'], '只关掉任务，自己的表还在，顺序不变');
  eq([byName(t, '纪要表').updateConfig.updateFrequency, byName(t, '纪要表').sourceData.note], [5, '改过'], '改过的频率和说明不丢');
  eq(byName(t, '全局数据表').content, [['row_id', 'a', 'b']], '聊天当时的数据行不交回去当模板');
  eq(byName(t, '背包').content[1], ['1', '新手包', '1'], '全局模板的初始行照样带上');
  ok(!!t.sheet_bei && !t.sheet_b, '对得上的表沿用聊天里的 key');
  const fresh = m.buildCardSheetTemplate(v, v.states, true).template;
  eq([byName(fresh, '纪要表').updateConfig.updateFrequency, byName(fresh, '纪要表').sourceData.note, names(fresh).includes('好感度')], [2, '', true], '重新同步：换成全局的写法，自己的表留着');
}
{
  const m = make(GLOBAL(), tpl({ sheet_g: sheet('全局数据表', 0), sheet_t: sheet('别的表', 1), sheet_z: sheet('纪要表', 2) }));
  const v = m.readCardSheetView();
  const t = m.buildCardSheetTemplate(v, { sheet_g: 'on', sheet_b: 'on', sheet_t: 'off', sheet_z: 'on' }).template;
  eq(names(t).slice(0, 2), ['全局数据表', '背包'], '新打开的表插到它在全局模板里的前一张后面');
}
{
  // 聊天自己的表恰好占着全局那张表的 key
  const g = tpl({ sheet_g: sheet('全局数据表', 0), sheet_b: sheet('背包', 1) });
  const m = make(g, tpl({ sheet_b: sheet('全局数据表', 0) }));
  const v = m.readCardSheetView();
  eq(clone(v.states), { sheet_g: 'on', sheet_b: 'off' }, '名字优先于 key');
  eq(names(m.buildCardSheetTemplate(v, { sheet_g: 'on', sheet_b: 'on' }).template), ['全局数据表', '背包'], 'key 撞了也两张都在');
}

section('[K-2] 停更与恢复');
{
  const m = make(GLOBAL());
  const v = m.readCardSheetView();
  const freq = (st, n) => byName(m.buildCardSheetTemplate(v, { ...v.states, ...st }).template, n).updateConfig.updateFrequency;
  eq([v.states.sheet_t, m.defaultSheetState(v.globalTpl.sheets[2])], ['freeze', 'freeze'], '全局里频率为 0 的表，默认就是停更');
  eq([freq({ sheet_z: 'freeze' }, '纪要表'), freq({ sheet_z: 'on' }, '纪要表'), freq({ sheet_t: 'on' }, '任务')], [0, 2, -1], '停更写 0；恢复全局里也是 0 的表时跟随全局频率');
  const m2 = make(GLOBAL(), tpl({ sheet_z: sheet('纪要表', 0, { freq: 0 }) }));
  eq(byName(m2.buildCardSheetTemplate(m2.readCardSheetView(), { sheet_g: 'off', sheet_b: 'off', sheet_t: 'off', sheet_z: 'on' }).template, '纪要表').updateConfig.updateFrequency, 2, '恢复时回到全局的频率');
  const old = make(tpl({ sheet_g: sheet('全局数据表', 0, { freq: 0 }), sheet_b: sheet('背包', 1, { freq: 0 }) }, null));
  const ov = old.readCardSheetView();
  const t = old.buildCardSheetTemplate(ov, { sheet_g: 'on', sheet_b: 'freeze' }).template;
  eq([clone(ov.states), t.mate.updateConfigUiSentinel, byName(t, '全局数据表').updateConfig.updateFrequency, byName(t, '背包').updateConfig.updateFrequency],
    [{ sheet_g: 'on', sheet_b: 'on' }, -1, -1, 0], '老模板：0 是跟随全局；停更写的 0 不会被数据库换成跟随全局');
}
{
  const note = '说明\n- 检定建议表只能引用本表或重要角色表中已存在的基础属性/特有属性。';
  const g = tpl({ sheet_a: sheet('主角', 0, { note }), sheet_c: sheet('检定建议表', 1) });
  const m = make(g);
  let v = m.readCardSheetView();
  const off = m.buildCardSheetTemplate(v, { sheet_a: 'on', sheet_c: 'off' }).template;
  eq(byName(off, '主角').sourceData.note, '说明', '关掉检定建议表时拿掉别处引用它的那句');
  m.env.chat = off;
  v = m.readCardSheetView();
  eq(byName(m.buildCardSheetTemplate(v, { sheet_a: 'on', sheet_c: 'on' }).template, '主角').sourceData.note, note, '再打开时那句回来');
}

section('[K-3] 每张卡记住的方案');
{
  const m = make(GLOBAL());
  const s = m.readCardSheetView().globalTpl.sheets, card = { key: 'char::ali.png', name: '阿离' };
  m.rememberCardStates(card, s, { sheet_g: 'on', sheet_b: 'off', sheet_t: 'freeze', sheet_z: 'on' });
  eq(m.env.plans.cards[card.key].states, { sheet_b: 'off' }, '只记和默认不同的');
  const m2 = make(tpl({ sheet_new: sheet('背包', 0), sheet_add: sheet('新表', 1) }), null, { plans: m.env.plans });
  const s2 = m2.readCardSheetView().globalTpl.sheets;
  eq(clone(m2.savedCardStates(card.key, s2)), { sheet_new: 'off', sheet_add: 'on' }, '换了全局模板：按名字对回来，新加的表用默认');
  m2.rememberCardStates(card, s2, { sheet_new: 'on', sheet_add: 'on' });
  ok(!m2.env.plans.cards[card.key], '全是默认时不留记录');
  const old = make(GLOBAL(), null, { plans: { autoApplyOnNewChat: true, cards: { k: { cardName: 'x', states: { sheet_g: 'on', sheet_b: 'off', sheet_t: 'on', sheet_z: 'freeze' } } } } });
  eq(clone(old.savedCardStates('k', s)), { sheet_g: 'on', sheet_b: 'off', sheet_t: 'freeze', sheet_z: 'freeze' }, '旧脚本的记录：它的「开」就是照全局模板');
  eq(old.savedCardStates('没有', s), null, '没记过返回 null');
}

section('[K-4] 动态查询的引用');
{
  const hit = (note) => {
    const m = make(tpl({ sheet_a: sheet('纪要表', 0, { note }), sheet_b: sheet('技能表', 1, { ddl: 'CREATE TABLE skills (\n row_id INTEGER)' }) }));
    const v = m.readCardSheetView();
    return m.findBrokenSheetQueries(v, { sheet_a: 'on', sheet_b: 'off' }).length;
  };
  eq(['{[sql "SELECT a FROM 技能表"]}', "{[sql 'SELECT a FROM skills' as n]}", '{[db.技能表.count()]}', '<if db="技能表.count() > 1">x</if>', '<if sql="SELECT 1 FROM skills">x</if>'].map(hit), [1, 1, 1, 1, 1], '五种写法都认得');
  eq(['技能表很重要', '{[sql "SELECT a FROM 主角技能表"]}', '{[sql "SELECT a FROM skills_old"]}', ''].map(hit), [0, 0, 0, 0], '普通文字、名字只是别的词的一部分：不提醒');
}

(async () => {
  section('[K-5] 提交');
  const off = { sheet_g: 'on', sheet_b: 'off', sheet_t: 'freeze', sheet_z: 'on' };
  {
    const m = make(GLOBAL()), card = m.getCurrentCard();
    const r = await m.applyCardSheets({ card, states: off });
    eq([r.ok, r.count, m.env.imported[0][1].scope, m.env.imported[0][1].dataMode], [true, 3, 'chat', 'seed'], '只写当前聊天，行只当初始数据');
    ok(!!m.env.plans.cards['char::ali.png'], '成功后记住');
  }
  {
    const m = make(GLOBAL()), card = m.getCurrentCard();
    m.env.ctx.characterId = 1; m.env.ctx.chatId = 'c2';
    const r = await m.applyCardSheets({ card, states: off });
    eq([r.ok, r.switched, m.env.imported.length, m.env.plans], [false, true, 0, null], '人已经切到别的卡：一个字不写');
    m.env.ctx.characterId = 0;
    eq((await m.applyCardSheets({ card, states: off })).switched, true, '同一张卡的另一个聊天也算切走');
  }
  {
    const m = make(GLOBAL()), card = m.getCurrentCard();
    m.env.busy = true;
    eq([(await m.applyCardSheets({ card, states: off })).ok, m.env.imported.length, m.env.plans], [false, 0, null], '数据库正在填表：不提交、不记');
    m.env.busy = false; m.env.reject = '不行';
    eq([(await m.applyCardSheets({ card, states: off })).error, m.env.plans], ['不行', null], '数据库拒绝：带回原因、不记');
    m.env.reject = null;
    eq((await m.applyCardSheets({ card, states: { sheet_g: 'off', sheet_b: 'off', sheet_t: 'off', sheet_z: 'off' } })).ok, false, '全关掉不提交');
    m.env.onImport = () => { m.env.ctx.characterId = 1; m.env.ctx.chatId = 'c2'; };
    await m.applyCardSheets({ card, states: off });
    eq(Object.keys(m.env.plans.cards), ['char::ali.png'], '写到一半切走：方案记在提交时的那张卡上');
  }
  {
    const m = make(GLOBAL()), card = m.getCurrentCard();
    const got = [];
    for (const st of ['off', 'on', 'freeze']) m.submitCardSheets({ card, states: { ...off, sheet_b: st }, done: r => got.push([st, r.ok]) });
    await new Promise(r => setTimeout(r, 30));
    eq([got, m.env.imported.length, byName(m.env.chat, '背包').updateConfig.updateFrequency], [[['freeze', true]], 2, 0], '连点：中间的合并，只有最后一下回报结果');
  }
  report('card-sheets');
})();
