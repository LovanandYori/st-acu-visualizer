"""角色卡分表开关（V17.9.1）的浏览器场景测试：真数据库 + 假酒馆页面。

用法: python3 -I tests/sheet-toggler-harness.py index.js <数据库仓库根目录的 index.js> [场景名，如 S3]

数据库用的是它仓库根目录里的发布文件（不进本仓库），模板导入、隐藏 / 恢复表、按表名重编 key
都是数据库自己的代码在跑；假的只有酒馆这一层（SillyTavern / TavernHelper / toastr / 世界书）。
依据：原来的独立脚本（Gemini Custom Helper）在同一批场景（那时面板由脚本自己的入口打开）下 43 项挂 23 项。
"""
import sys, json
from playwright.sync_api import sync_playwright

SRC = open(sys.argv[1], encoding='utf-8').read()
DB = open(sys.argv[2], encoding='utf-8').read()
ONLY = sys.argv[3] if len(sys.argv) > 3 else ''
JQUERY = open('/usr/share/javascript/jquery/jquery.min.js', encoding='utf-8').read()

HOST = r"""
window.__toasts = [];
// 酒馆的 toastr 开了 escapeHtml：消息 / 标题不是字符串就抛错（见交接文档 5a）
const T = k => function (m, t) { for (const v of [m, t]) if (v && typeof v !== 'string') throw new TypeError('toastr arg'); window.__toasts.push([k, m, t || '']); return null; };
window.toastr = { info: T('info'), success: T('success'), warning: T('warning'), error: T('error'), clear() {}, options: {} };
const L = {};
const ET = new Proxy({}, { get: (_, k) => typeof k === 'string' ? String(k).toLowerCase() : undefined, has: () => true });
const bus = {
  on: (e, f) => (L[e] ||= []).push(f), makeLast: (e, f) => (L[e] ||= []).push(f), makeFirst: (e, f) => (L[e] ||= []).unshift(f),
  once: (e, f) => { const g = (...a) => { bus.removeListener(e, g); return f(...a); }; bus.on(e, g); },
  removeListener: (e, f) => { L[e] = (L[e] || []).filter(x => x !== f); }, off: (e, f) => bus.removeListener(e, f),
  emit: async (e, ...a) => { for (const f of [...(L[e] || [])]) { try { await f(...a); } catch (x) { console.log('EVERR', e, String(x)); } } },
};
window.__bus = bus; window.__L = L;
window.__chats = {};
const greet = (n) => [{ name: n, is_user: false, is_system: false, mes: '你好', send_date: 'd' + Math.random(), extra: {}, swipes: ['你好'], swipe_id: 0 }];
window.__greet = greet;
window.__st = { chatId: 'c1', characterId: 0, groupId: null, chat: greet('阿离'), chatMetadata: {}, groups: [],
  characters: [{ name: '阿离', avatar: 'ali.png', data: { extensions: {} } }, { name: '白夜', avatar: 'by.png', data: { extensions: {} } }] };
const ext = {};
window.SillyTavern = { libs: {}, getContext: () => ({ ...window.__st, extensionSettings: ext, eventSource: bus, eventTypes: ET, event_types: ET, name1: 'U', name2: '阿离',
  getCurrentChatId: () => window.__st.chatId, saveChat: async () => { window.__chats[window.__st.chatId] = JSON.stringify(window.__st.chat); },
  saveMetadata: async () => {}, saveMetadataDebounced() {}, saveSettingsDebounced() {}, saveSettings: async () => {}, getRequestHeaders: () => ({}),
  substituteParams: s => s, generate() {}, stopGeneration() {}, registerMacro() {}, registerFunctionTool() {}, addOneMessage() {}, reloadCurrentChat: async () => {},
  SlashCommandParser: { addCommandObject() {} }, getWorldInfoNames: () => [], loadWorldInfo: async () => ({ entries: {} }), saveWorldInfo: async () => {},
  chatCompletionSettings: {}, mainApi: 'openai', onlineStatus: 'x', t: s => s[0] }) };
const TH = { getCharWorldbookNames: () => ({ primary: 'wb', additional: [] }), getCurrentCharPrimaryLorebook: () => 'wb', getCharLorebooks: () => ({ primary: 'wb', additional: [] }),
  getLorebooks: () => ['wb'], getWorldbookNames: () => ['wb'], __e: [], __id: 1,
  getLorebookEntries: async () => JSON.parse(JSON.stringify(TH.__e)), getWorldbook: async () => JSON.parse(JSON.stringify(TH.__e)),
  createLorebookEntries: async (b, es) => { const a = (Array.isArray(es) ? es : [es]).map(e => ({ uid: TH.__id++, ...e })); TH.__e.push(...a); return { entries: TH.__e, new_uids: a.map(x => x.uid) }; },
  setLorebookEntries: async (b, es) => { for (const e of es) { const t = TH.__e.find(x => x.uid === e.uid); if (t) Object.assign(t, e); } return TH.__e; },
  deleteLorebookEntries: async (b, ids) => { TH.__e = TH.__e.filter(x => !ids.includes(x.uid)); return { entries: TH.__e, delete_occurred: true }; },
  triggerSlash: async () => '', getVariables: () => ({}), getLastMessageId: () => window.__st.chat.length - 1, getChatMessages: () => [], setChatMessages: async () => {},
  generate: async () => '', generateRaw: async () => '', stopAllGeneration() {}, getScriptId: () => 'x', getTavernVersion: () => '1.15.0', getTavernHelperVersion: () => '4.0.0' };
window.TavernHelper = TH;
window.__stash = () => { window.__chats[window.__st.chatId] = JSON.stringify(window.__st.chat); };
window.__open = async (id, chat, ch = 0) => { window.__stash(); const s = window.__st; s.chatId = id; s.characterId = ch; s.chat = chat || JSON.parse(window.__chats[id] || '[]'); s.chatMetadata = {}; await bus.emit('chat_changed', id); };
// 酒馆助手脚本 = 同源 iframe 里的一段代码（S11 用它模拟还开着的旧脚本）
window.__iframe = (src) => { document.getElementById('th')?.remove(); const f = document.createElement('iframe'); f.id = 'th'; f.style.display = 'none'; document.body.appendChild(f);
  const w = f.contentWindow; const s = w.document.createElement('script'); s.textContent = src; w.document.body.appendChild(s); };
const api = () => window.AutoCardUpdaterAPI;
const sheets = o => Object.values(o || {}).filter(s => s && s.name && s.content);
window.__names = (scope = 'chat') => sheets(api().getTableTemplate({ scope })).sort((a, b) => a.orderNo - b.orderNo).map(s => s.name);
window.__sheet = (name, scope = 'chat') => sheets(api().getTableTemplate({ scope })).find(s => s.name === name);
window.__live = name => sheets(api().exportTableAsJson()).find(s => s.name === name);
window.__row = name => [...document.querySelectorAll('.acu-st-row')].find(r => r.querySelector('.acu-st-row-name span')?.textContent === name);
window.__state = name => (window.__row(name)?.className.match(/is-(\w+)/) || [])[1];
window.__status = () => document.querySelector('.acu-st-status')?.textContent || '';
window.__freeze = name => window.__row(name).querySelector('.acu-st-freeze-btn').click();
window.__mem = () => JSON.parse(localStorage.getItem('acu_card_sheet_toggler_v1') || '{"cards":{}}');
// 改「当前聊天」的模板 / 换「全局」模板，都走数据库自己的接口
window.__editChat = async fn => { const t = api().getTableTemplate({ scope: 'chat' }); const all = sheets(t); fn(t, n => all.find(s => s.name === n)); for (const s of all) s.content = [s.content[0]]; return api().importTemplateFromData(t, { scope: 'chat', presetName: 'edit', dataMode: 'seed' }); };
window.__setGlobal = async fn => { const t = api().getTableTemplate({ scope: 'global' }); const all = sheets(t); fn(t, n => all.find(s => s.name === n)); const a = await api().importTemplateFromData(t, { scope: 'global', presetName: 'G' }); const b = await api().switchTemplatePreset('G', { scope: 'global' }); return [a.success, b.success, a.message, b.message]; };
window.__newSheet = (name, cols, rows = []) => ({ uid: 'sheet_own_x', name, orderNo: 50, content: [['row_id', ...cols], ...rows], sourceData: { note: '', initNode: '', insertNode: '', updateNode: '', deleteNode: '', ddl: '' }, updateConfig: { uiSentinel: -1, contextDepth: -1, updateFrequency: -1, batchSize: -1, skipFloors: -1, groupId: -1 } });
"""
PAGE = ('<!doctype html><html><head><meta charset="utf-8"><style id="extra"></style></head><body><div id="extensionsMenu"></div>'
        '<div id="chat"></div><textarea id="send_textarea"></textarea><div id="send_but"></div></body></html>')
results = []


def check(name, ok, detail=''):
    results.append(bool(ok))
    print(('PASS ' if ok else 'FAIL ') + name + ('' if ok or not detail else f'  [{str(detail)[:400]}]'), flush=True)


def boot(p, viewport=None, script=True, css='', setup=None):
    b = p.chromium.launch()
    pg = b.new_page(viewport=viewport or {'width': 1200, 'height': 900})
    pg.errs = []
    pg.logs = []
    pg.on('pageerror', lambda e: pg.errs.append(str(e)))
    pg.on('console', lambda m: pg.logs.append(m.text))
    pg.route('**/*', lambda r: r.fulfill(status=200, content_type='text/html; charset=utf-8', body=PAGE)
             if r.request.resource_type == 'document' else r.fulfill(status=404, body=''))
    pg.goto('http://127.0.0.1/')
    pg.add_script_tag(content=JQUERY)
    pg.add_script_tag(content=HOST)
    if css:
        pg.evaluate("c => { document.getElementById('extra').textContent = c; }", css)
    pg.add_script_tag(content=DB)
    pg.wait_for_function("() => { try { return window.__names('global').length > 0 && !!window.__live('纪要表'); } catch (_) { return false; } }", timeout=20000)
    pg.wait_for_timeout(1500)
    if setup:
        r = pg.evaluate(setup)
        if r is not None and '--v' in sys.argv:
            print('   setup:', json.dumps(r, ensure_ascii=False)[:300])
    if script:
        pg.add_script_tag(content=SRC)
        pg.wait_for_selector('.acu-nav-btn', timeout=8000, state='attached')
        pg.wait_for_timeout(700)
    pg.evaluate("() => { window.__toasts.length = 0; }")
    return b, pg


def panel(pg):
    """唯一的入口：全能设置 → 表格管理 → 角色卡分表开关"""
    pg.evaluate("() => document.querySelector('#acu-btn-settings').click()")
    pg.wait_for_timeout(80)
    pg.evaluate("() => document.querySelector('#btn-card-sheets').click()")
    pg.wait_for_timeout(100)


def settle(pg, ms=6000):
    """等到「正在同步」结束"""
    pg.wait_for_timeout(120)
    pg.wait_for_function("() => !/正在|排队/.test(window.__status())", timeout=ms + 4000)
    pg.wait_for_timeout(250)


def click(pg, name):
    pg.evaluate("n => window.__row(n).click()", name)


ALL8 = ['全局数据表', '主角信息表', '重要角色表', '主角技能表', '背包物品表', '任务与事件表', '纪要表', '选项表']
AI = "async () => { window.__st.chat.push({ name: 'U', is_user: true, mes: 'hi', extra: {}, send_date: 'u' + Math.random() }); window.__st.chat.push({ ...window.__greet('阿离')[0], mes: '回复' }); }"
SCEN = []


def scenario(f):
    SCEN.append(f)
    return f


@scenario
def S1(p):
    """没有批量快捷按钮（V17.9.2 去掉）；关几张再逐张开回来，顺序和全局一致；上次的方案能套回来"""
    b, pg = boot(p)
    panel(pg)
    chips = "() => [...document.querySelectorAll('.acu-st-chip')].map(b => b.textContent)"
    c = pg.evaluate(chips)
    check('S1a 面板上只剩「重新同步」一个按钮', c == ['按全局模板重新同步'], c)
    for n in ('主角信息表', '纪要表', '全局数据表'):
        click(pg, n)
        settle(pg)
    for n in ('纪要表', '全局数据表', '主角信息表'):
        click(pg, n)
        settle(pg)
    n = pg.evaluate("() => window.__names()")
    check('S1b 全部开回来：八张、顺序和全局一致', n == ALL8, n)
    # 在一个聊天里关掉选项表，再去这张卡的老聊天：出现「套用这张卡上次的」
    click(pg, '选项表')
    settle(pg)
    pg.evaluate("() => { const g = () => window.__greet('阿离')[0]; return window.__open('old', [g(), g(), g()]); }")
    pg.wait_for_timeout(2500)
    panel(pg)
    c = pg.evaluate(chips)
    pg.evaluate("() => document.querySelector('[data-act=saved]')?.click()")
    settle(pg)
    n = pg.evaluate("() => window.__names()")
    check('S1c 老聊天里能套用这张卡上次的方案', '套用这张卡上次的' in c and n == [x for x in ALL8 if x != '选项表'], [c, n])
    check('S1d 没有页面报错', not pg.errs, pg.errs)
    b.close()


ST_PHONE_CSS = "html{transform:translateZ(0);height:auto} body{position:fixed;overflow:hidden;width:100%;height:100vh;margin:0;top:0;left:0}"


@scenario
def S2(p):
    """酒馆手机布局：html 高度为 0，又是 fixed 元素的参照物"""
    b, pg = boot(p, viewport={'width': 390, 'height': 780}, css=ST_PHONE_CSS)
    panel(pg)
    r = pg.evaluate("() => { const f = s => { const r = document.querySelector(s).getBoundingClientRect(); return [r.top, r.bottom, r.left, r.right].map(Math.round); }; return { html: document.documentElement.getBoundingClientRect().height, card: f('.acu-st-dialog'), close: f('.acu-st-close'), foot: f('.acu-st-foot') }; }")
    ok = r['card'][0] >= 0 and r['card'][1] <= 780 and r['close'][0] >= 0 and r['foot'][1] <= 780 and r['card'][2] >= 0 and r['card'][3] <= 390
    check('S2a 手机布局下面板整个在屏幕里', ok, r)
    hit = pg.evaluate("() => { const r = document.querySelector('.acu-st-close').getBoundingClientRect(); const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!e && !!e.closest('.acu-st-close'); }")
    check('S2b 关闭按钮点得到', hit)
    b.close()


@scenario
def S3(p):
    """动一张表，不该连带改掉本聊天自己的表和自己的改动"""
    b, pg = boot(p)
    r = pg.evaluate("() => window.__editChat((t, s) => { s('纪要表').updateConfig.updateFrequency = 3; s('纪要表').sourceData.note += '【本聊天改过】'; t.sheet_own_x = window.__newSheet('好感度表', ['角色', '好感'], []); t.sheet_own_x.sourceData.ddl = 'CREATE TABLE own_x ( -- 好感度表\\n row_id INTEGER PRIMARY KEY, -- 行号\\n who TEXT, -- 角色\\n love TEXT -- 好感\\n);'; })")
    check('S3 前置：本聊天模板改好', r.get('success'), r)
    panel(pg)
    click(pg, '选项表')
    settle(pg)
    n = pg.evaluate("() => window.__names()")
    check('S3a 关掉选项表后，本聊天自己加的表还在', '好感度表' in n and '选项表' not in n, n)
    s = pg.evaluate("() => { const s = window.__sheet('纪要表'); return [s.updateConfig.updateFrequency, s.sourceData.note.includes('【本聊天改过】')]; }")
    check('S3b 纪要表在本聊天里改过的频率和说明还在', s == [3, True], s)
    g = pg.evaluate("() => [window.__names('global'), window.__sheet('纪要表', 'global').updateConfig.updateFrequency]")
    check('S3c 全局模板没被动过', g == [ALL8, -1], g)
    b.close()


@scenario
def S4(p):
    """有数据的聊天：关掉再开，数据回来；停更 / 恢复；别的表数据不动"""
    b, pg = boot(p)
    pg.evaluate(AI)
    ins = pg.evaluate("async () => [await AutoCardUpdaterAPI.insertRow('背包物品表', { 物品名称: '药水', 数量: '2' }), await AutoCardUpdaterAPI.insertRow('选项表', { 选项一: '去酒馆' })]")
    check('S4 前置：写入两行', all(i and i > 0 for i in ins), ins)
    panel(pg)
    click(pg, '背包物品表')
    settle(pg)
    gone = pg.evaluate("() => !window.__live('背包物品表')")
    click(pg, '背包物品表')
    settle(pg)
    r = pg.evaluate("() => [window.__live('背包物品表')?.content.length, JSON.stringify(window.__live('背包物品表')?.content[1] || []).includes('药水'), window.__live('选项表')?.content.length]")
    check('S4a 关掉再打开，数据还在', gone and r == [2, True, 2], [gone, r, pg.evaluate("() => window.__status()")])
    pg.evaluate("() => window.__freeze('背包物品表')")
    settle(pg)
    r = pg.evaluate("() => [window.__sheet('背包物品表').updateConfig.updateFrequency, window.__state('背包物品表'), window.__live('背包物品表').content.length]")
    check('S4b 仅停更：频率为 0，数据保留', r == [0, 'freeze', 2], r)
    pg.evaluate("() => window.__freeze('背包物品表')")
    settle(pg)
    r = pg.evaluate("() => [window.__sheet('背包物品表').updateConfig.updateFrequency, window.__state('背包物品表'), window.__live('背包物品表').content.length]")
    check('S4c 取消停更：频率恢复', r == [-1, 'on', 2], r)
    check('S4d 没有页面报错', not pg.errs, pg.errs)
    b.close()


@scenario
def S5(p):
    """面板开着时切到另一张卡"""
    b, pg = boot(p)
    panel(pg)
    pg.evaluate("() => window.__open('c2', window.__greet('白夜'), 1)")
    pg.wait_for_timeout(1500)
    still = pg.evaluate("() => !!document.querySelector('.acu-st-row')")
    if still:
        click(pg, '选项表')
        settle(pg)
    r = pg.evaluate("() => ({ names: window.__names(), mem: Object.keys(window.__mem().cards), sub: document.querySelector('.acu-st-sub')?.textContent || '' })")
    check('S5a 切卡后旧面板不能再改到新卡头上', not still or (r['names'] == ALL8), [still, r])
    b.close()
    # 点完立刻切卡：排队中的改动不能落到新卡上
    b, pg = boot(p)
    panel(pg)
    pg.evaluate("async () => { window.__row('选项表').click(); window.__row('背包物品表').click(); await window.__open('c2', window.__greet('白夜'), 1); }")
    pg.wait_for_timeout(5000)
    n = pg.evaluate("() => window.__names()")
    check('S5b 点完立刻切卡，新卡的表没被动', n == ALL8, n)
    b.close()


@scenario
def S6(p):
    """没生效的操作，界面和记忆都不能当成已生效"""
    b, pg = boot(p)
    panel(pg)
    pg.evaluate("() => { const a = AutoCardUpdaterAPI; a.__f = a.isTableFillInProgress; a.isTableFillInProgress = () => true; }")
    click(pg, '选项表')
    pg.wait_for_timeout(500)
    r = pg.evaluate("() => [window.__state('选项表'), window.__names().includes('选项表'), Object.keys(window.__mem().cards).length, window.__toasts.length > 0]")
    check('S6a 数据库正在填表：开关弹回原位、不记忆、有提示', r == ['on', True, 0, True], r)
    pg.evaluate("() => { const a = AutoCardUpdaterAPI; a.isTableFillInProgress = a.__f; a.__i = a.importTemplateFromData; a.importTemplateFromData = async () => ({ success: false, error: '假装失败' }); }")
    click(pg, '选项表')
    pg.wait_for_timeout(600)
    r = pg.evaluate("() => [window.__state('选项表'), Object.keys(window.__mem().cards).length, window.__status()]")
    check('S6b 数据库拒绝：开关弹回原位、不记忆、写明原因', r[0] == 'on' and r[1] == 0 and '假装失败' in r[2], r)
    pg.evaluate("() => { const a = AutoCardUpdaterAPI; a.importTemplateFromData = a.__i; }")
    click(pg, '选项表')
    settle(pg)
    r = pg.evaluate("() => [window.__state('选项表'), window.__names().includes('选项表'), Object.keys(window.__mem().cards).length]")
    check('S6c 之后再点能正常关掉并记住', r == ['off', False, 1], r)
    pg.evaluate("() => { const o = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === 'acu_card_sheet_toggler_v1') throw new Error('full'); return o.call(this, k, v); }; window.__toasts.length = 0; }")
    click(pg, '背包物品表')
    settle(pg)
    t = pg.evaluate("() => [...window.__toasts.map(x => x[1]), window.__status()].join('|')")
    check('S6d 浏览器存储满：告诉用户没记住', '记' in t and ('存储' in t), t)
    b.close()


@scenario
def S7(p):
    """全局模板里本来就停更的表"""
    b, pg = boot(p, setup="() => window.__setGlobal((t, s) => { s('任务与事件表').updateConfig.updateFrequency = 0; })")
    g = pg.evaluate("() => window.__sheet('任务与事件表', 'global').updateConfig.updateFrequency")
    check('S7 前置：全局里该表频率为 0', g == 0, g)
    panel(pg)
    click(pg, '选项表')
    settle(pg)
    click(pg, '选项表')
    settle(pg)
    r = pg.evaluate("() => [window.__state('任务与事件表'), window.__sheet('任务与事件表').updateConfig.updateFrequency, Object.keys(window.__mem().cards).length]")
    check('S7a 都开回来后，它仍显示停更，且等于默认、不留记忆', r == ['freeze', 0, 0], r)
    pg.evaluate("() => window.__freeze('任务与事件表')")
    settle(pg)
    r = pg.evaluate("() => [window.__state('任务与事件表'), window.__sheet('任务与事件表').updateConfig.updateFrequency]")
    check('S7b 点「停更中」能真的恢复填表', r == ['on', -1], r)
    panel(pg)
    r = pg.evaluate("() => window.__state('任务与事件表')")
    check('S7c 重开面板仍是启用', r == 'on', r)
    b.close()


SEED = "() => window.__setGlobal((t, s) => { const h = s('背包物品表').content[0]; const r = h.map(() => ''); r[0] = '1'; r[1] = '新手包'; s('背包物品表').content = [h, r]; })"


@scenario
def S8(p):
    """全局模板自带初始行：新聊天用了分表方案，初始行不能丢"""
    b, pg = boot(p, setup=SEED)
    g = pg.evaluate("() => window.__sheet('背包物品表', 'global').content.length")
    check('S8 前置：全局模板带一行初始数据', g == 2, g)
    pg.evaluate("() => window.__open('c8', window.__greet('阿离'))")
    pg.wait_for_timeout(1500)
    seeds = "() => { const g = JSON.stringify(window.__st.chat[0]); return g.includes('新手包') || JSON.stringify(AutoCardUpdaterAPI.exportTableAsJson()).includes('新手包'); }"
    panel(pg)
    click(pg, '选项表')
    settle(pg)
    one = pg.evaluate(seeds)
    click(pg, '全局数据表')
    settle(pg)
    two = pg.evaluate(seeds)
    check('S8a 关一张别的表后初始行还在；再关一张也还在', one and two, [one, two])
    # 数据库把初始行挂在表的 seedRows 上，填表时才写进去；这里只看挂着的和不碰开关时一样
    r = pg.evaluate("() => JSON.stringify(window.__live('背包物品表').seedRows)")
    check('S8b 数据库手里的初始行和不碰开关时一样', r == '[["1","新手包","","",""]]', r)
    b.close()


@scenario
def S9(p):
    """关掉的表被别的表的动态查询引用时要提醒"""
    cases = [("中文表名", '{[sql \\"SELECT 物品名称 FROM 背包物品表\\"]}'), ("单引号", "{[sql 'SELECT 1 FROM inventory']}"),
             ("as 变量", '{[sql \\"SELECT count(*) FROM inventory\\" as n]}'), ("db 写法", "{[db.背包物品表.count()]}"), ("if 条件", '<if db=\\"背包物品表.count() > 1\\">x</if>')]
    for label, text in cases:
        b, pg = boot(p, setup=f"() => window.__setGlobal((t, s) => {{ s('纪要表').sourceData.note = \"{text}\"; }})")
        panel(pg)
        click(pg, '背包物品表')
        settle(pg)
        w = pg.evaluate("() => document.querySelector('.acu-st-warn:not([style*=none])')?.textContent || ''")
        check(f'S9 引用提醒：{label}', '纪要表' in w and '背包物品表' in w, w or pg.evaluate("() => window.__sheet('纪要表','global').sourceData.note.slice(0,60)"))
        b.close()
    b, pg = boot(p, setup="() => window.__setGlobal((t, s) => { s('纪要表').sourceData.note = '{[sql \"SELECT 1 FROM 我的背包物品表格\"]} 背包物品表很重要'; })")
    panel(pg)
    click(pg, '背包物品表')
    settle(pg)
    w = pg.evaluate("() => document.querySelector('.acu-st-warn:not([style*=none])')?.textContent || ''")
    check('S9 不误报：名字只是别的词的一部分、或在普通文字里提到', w == '', w)
    b.close()


@scenario
def S10(p):
    """同一张卡开新聊天自动套用"""
    b, pg = boot(p)
    panel(pg)
    click(pg, '选项表')
    settle(pg)
    pg.evaluate("() => document.querySelector('.acu-st-close').click()")
    want = [n for n in ALL8 if n != '选项表']
    pg.evaluate("() => window.__open('n1', window.__greet('阿离'))")
    pg.wait_for_timeout(5000)
    n = pg.evaluate("() => window.__names()")
    check('S10a 有开场白的新聊天', n == want, n)
    pg.evaluate("() => window.__open('n2', [])")
    pg.wait_for_timeout(2000)
    pg.evaluate("async () => { window.__st.chat.push({ name: 'U', is_user: true, mes: 'hi', extra: {}, send_date: 'uu' }); await window.__bus.emit('message_sent', 0); }")
    pg.wait_for_timeout(6000)
    n = pg.evaluate("() => window.__names()")
    check('S10b 没有开场白的新聊天，发出第一条消息后套用', n == want, n)
    pg.evaluate("() => { const a = AutoCardUpdaterAPI; a.__f = a.isTableFillInProgress; a.isTableFillInProgress = () => true; setTimeout(() => { a.isTableFillInProgress = a.__f; }, 3000); window.__open('n3', window.__greet('阿离')); }")
    pg.wait_for_timeout(10000)
    n = pg.evaluate("() => window.__names()")
    check('S10c 打开新聊天时数据库正忙，忙完后补套', n == want, n)
    pg.evaluate("() => window.__open('o1', window.__greet('白夜'), 1)")
    pg.wait_for_timeout(3000)
    n = pg.evaluate("() => window.__names()")
    check('S10d 别的卡不受影响', n == ALL8, n)
    b.close()


LEGACY = """(() => { const w = window.parent, d = w.document; const el = d.createElement('div'); el.id = 'acu-sheet-toggler-menu-wrap'; d.getElementById('extensionsMenu').appendChild(el);
  const bus = w.SillyTavern.getContext().eventSource, h = () => { w.__legacyRuns = (w.__legacyRuns || 0) + 1; }; bus.on('chat_changed', h);
  w.ACUCardSheetToggler = { open() {}, close() {} };
  w.__ACU_SHEET_TOGGLER_CLEANUP__ = () => { el.remove(); bus.removeListener('chat_changed', h); }; })()"""


@scenario
def S11(p):
    """入口只有一个；旧的独立脚本还开着时收掉它的入口、接着用它记的方案"""
    b, pg = boot(p)
    r = pg.evaluate("() => [document.querySelectorAll('[id^=acu-sheet-toggler]').length, typeof window.ACUCardSheetToggler]")
    check('S11a 不往扩展菜单加东西、不挂全局入口', r == [0, 'undefined'], r)
    panel(pg)
    n = pg.evaluate("() => [document.querySelectorAll('.acu-edit-overlay').length, document.querySelectorAll('.acu-st-row').length]")
    check('S11b 设置里的入口打开面板，页面上只有这一个弹窗', n == [1, 8], n)
    pg.evaluate("() => document.querySelector('.acu-st-close').click()")
    # 旧脚本晚于前端加载；它存的方案是「每张表都记、没有 names」
    pg.evaluate("s => window.__iframe(s)", LEGACY)
    pg.evaluate("() => { const o = {}; for (const [k, v] of Object.entries(AutoCardUpdaterAPI.getTableTemplate({ scope: 'global' }))) if (k.startsWith('sheet_')) o[k] = v.name === '选项表' ? 'off' : 'on'; localStorage.setItem('acu_card_sheet_toggler_v1', JSON.stringify({ autoApplyOnNewChat: true, cards: { 'char::by.png': { cardName: '白夜', states: o, updatedAt: 1 } } })); }")
    pg.wait_for_timeout(5500)
    r = pg.evaluate("() => [document.querySelectorAll('[id^=acu-sheet-toggler]').length, typeof window.ACUCardSheetToggler, window.__toasts.some(t => t[1].includes('旧脚本'))]")
    check('S11c 旧脚本的菜单入口被收掉，并提醒关掉它', r == [0, 'undefined', True], r)
    pg.evaluate("() => window.__open('w1', window.__greet('白夜'), 1)")
    pg.wait_for_timeout(5000)
    r = pg.evaluate("() => [window.__names(), window.__legacyRuns || 0]")
    check('S11d 旧脚本记的方案直接能用，旧脚本自己不再动手', r == [[n for n in ALL8 if n != '选项表'], 0], r)
    check('S11e 没有页面报错', not pg.errs, pg.errs)
    b.close()


@scenario
def S12(p):
    """快速连点、列表滚动位置"""
    b, pg = boot(p, viewport={'width': 390, 'height': 500})
    panel(pg)
    pg.evaluate("() => { document.querySelector('.acu-st-body').scrollTop = 200; }")
    top0 = pg.evaluate("() => document.querySelector('.acu-st-body').scrollTop")
    for n in ('选项表', '纪要表', '背包物品表', '纪要表'):
        click(pg, n)
    top1 = pg.evaluate("() => document.querySelector('.acu-st-body').scrollTop")
    settle(pg, 15000)
    pg.wait_for_timeout(2500)
    n = pg.evaluate("() => window.__names()")
    check('S12a 连点四下，最后结果和界面一致', n == [x for x in ALL8 if x not in ('选项表', '背包物品表')], n)
    check('S12b 点开关后列表不跳回顶部', top0 > 0 and top1 == top0, [top0, top1])
    b.close()


@scenario
def S13(p):
    """列被隐藏过的表、反复开关：数据和列都不能坏"""
    b, pg = boot(p)
    pg.evaluate(AI)
    pg.evaluate("async () => AutoCardUpdaterAPI.insertRow('背包物品表', { 物品名称: '药水', 数量: '2', 类别: '消耗品' })")
    r = pg.evaluate("() => window.__editChat((t, s) => { const x = s('背包物品表'); const i = x.content[0].indexOf('类别'); x.content[0].splice(i, 1); x.sourceData.ddl = x.sourceData.ddl.split('\\n').filter(l => !l.includes('类别')).join('\\n').replace(/,(\\s*--[^\\n]*)\\n\\);?\\s*$/, '$1\\n);'); })")
    check('S13 前置：本聊天去掉一列', r.get('success'), r)
    before = pg.evaluate("() => JSON.stringify(window.__live('背包物品表').content)")
    panel(pg)
    for n in ('选项表', '纪要表', '选项表'):
        click(pg, n)
        settle(pg)
    after = pg.evaluate("() => JSON.stringify(window.__live('背包物品表').content)")
    check('S13a 开关别的表三次，这张表一字不变', before == after and '药水' in after, [before, after])
    click(pg, '背包物品表')
    settle(pg)
    click(pg, '背包物品表')
    settle(pg)
    after = pg.evaluate("() => JSON.stringify(window.__live('背包物品表')?.content || null)")
    check('S13b 关掉再开，药水还在', '药水' in after and '消耗品' in after, [after, pg.evaluate("() => window.__status()")])
    b.close()


@scenario
def S14(p):
    """重新同步：点两下才生效，盖掉本聊天对全局表的改动，自己的表留着"""
    b, pg = boot(p)
    pg.evaluate("() => window.__editChat((t, s) => { s('纪要表').updateConfig.updateFrequency = 3; t.sheet_own_x = window.__newSheet('好感度表', ['角色']); t.sheet_own_x.sourceData.ddl = 'CREATE TABLE own_x ( -- 好感度表\\n row_id INTEGER PRIMARY KEY, -- 行号\\n who TEXT -- 角色\\n);'; })")
    panel(pg)
    sub = pg.evaluate("() => document.querySelector('.acu-st-sub').textContent")
    check('S14a 面板上说明这个聊天自己的表不受影响', '好感度表' in sub, sub)
    f = "() => window.__sheet('纪要表').updateConfig.updateFrequency"
    pg.evaluate("() => document.querySelector('[data-act=resync]').click()")
    pg.wait_for_timeout(1500)
    one = pg.evaluate(f)
    pg.evaluate("() => document.querySelector('[data-act=resync]').click()")
    settle(pg)
    r = [one, pg.evaluate(f), pg.evaluate("() => window.__names().includes('好感度表')")]
    check('S14b 点一下不动，点两下才换成全局的写法，自己的表还在', r == [3, -1, True], r)
    b.close()


if __name__ == '__main__':
    with sync_playwright() as p:
        for f in SCEN:
            if ONLY and ONLY != '--v' and f.__name__ != ONLY:
                continue
            try:
                f(p)
            except Exception as e:  # 一个场景跑不下去不挡别的
                check(f'{f.__name__} 跑完', False, str(e).split('\n')[0])
    print(f'{sum(results)}/{len(results)} passed')
    sys.exit(0 if all(results) else 1)
