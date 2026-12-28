"""随机操作测试（手动跑，不在 run-all 里；需要 Python + Playwright + Chromium，和 browser-harness.py 一样）。

浏览器场景测试回放的是「想到的」那些场景；这个脚本反过来：在几种设置组合下对前端做几千次随机操作
（随机点前端里的任何东西、往输入框里填字、改下拉框、按 Esc、点外面），中间穿插数据库通知、填表开始、
不通知的数据变化、完整的一轮对话（发送 → 生成 → 新楼 → 填表）、删楼、切聊天 / 回首页、数据库忙碌状态，
每一步之后检查：
  · 没有未捕获的异常、没有 console.error（前端的 try/catch 会把渲染错误打到这里）；
  · 主面板、嵌入式仪表盘、行动选项、悬浮球、⚡ 键各自最多一个；
  · 悬浮球形态下有球、没有嵌入块；默认形态下没有球；首页没有嵌入块；
  · 嵌入块只挂在最新的 AI 楼上；最新楼是用户楼时不显示行动选项。
出问题时打印那一步之前的 12 个操作，同一个种子可以重放。

用法:  python3 -I tests/tools/random-actions.py index.js [种子=1] [每轮步数=300] [轮数=6]
假酒馆 / 假数据库沿用 browser-harness.py 的 MOCK，另外补上楼层事件、漏填提醒用到的接口和能写进去的 CRUD。
V17.8.8 时跑了约一万步（3 个种子 × 6 轮 × 600 步），没有发现问题。它证明不了「没有 bug」，只说明乱点不会点坏。
"""
import json, os, random, re, sys
from playwright.sync_api import sync_playwright

SCRIPT = open(sys.argv[1], encoding='utf-8').read()
HARNESS = open(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'browser-harness.py'), encoding='utf-8').read()
SEED = int(sys.argv[2]) if len(sys.argv) > 2 else 1
STEPS = int(sys.argv[3]) if len(sys.argv) > 3 else 300
ROUNDS = int(sys.argv[4]) if len(sys.argv) > 4 else 6
JQUERY = open('/usr/share/javascript/jquery/jquery.min.js', encoding='utf-8').read()
MOCK = re.search(r'^MOCK = r"""\n(.*?)^"""', HARNESS, re.S | re.M).group(1)

PAGE = """<!doctype html><html><head><meta charset="utf-8"></head><body>
<div id="sheld"><div id="chat"></div>
<div id="form_sheld"><textarea id="send_textarea"></textarea><div id="send_but">send</div><div id="mes_stop" style="display:none">stop</div></div></div>
</body></html>"""

EXTRA = r"""
// V17.8.10：酒馆的设置接口，让「设置随酒馆保存」也点得动
{ const ext = {}, old = window.SillyTavern.getContext; window.__server = {};
  window.SillyTavern.getContext = () => ({ ...old(), extensionSettings: ext, getRequestHeaders: () => ({}), saveSettingsDebounced: () => { window.__server = JSON.parse(JSON.stringify(ext)); } });
  window.fetch = async () => ({ ok: true, json: async () => ({ settings: JSON.stringify({ extension_settings: window.__server }) }) }); }
window.__busy = false;
window.__errs = [];
const __ce = console.error.bind(console);
console.error = (...a) => { window.__errs.push(a.map(x => (x && x.stack) ? x.stack : String(x)).join(' ')); __ce(...a); };
window.__data = {
  mate: { type: 'chatSheets', version: 1 },
  sheet_a: { name: '主角信息', orderNo: 0, content: [['row_id','姓名','等级','状态'], ['1','张三','5','健康']] },
  sheet_b: { name: '背包', orderNo: 1, updateConfig: { updateFrequency: 3 }, content: [['row_id','物品','数量'], ['1','药水','2'], ['2','长剑','3'], ['3','盾牌','5']] },
  sheet_c: { name: '重要人物表', orderNo: 2, content: [['row_id','姓名','关系','备注'], ['1','李四','朋友','话多'], ['2','王五','敌人','']] },
  sheet_e: { name: '空表', orderNo: 3, content: [['row_id','甲','乙']] },
  sheet_OptionsNew: { name: '选项', orderNo: 9, content: [['row_id','选项一','选项二','选项三'], ['1','去东边','去西边','原地等']] },
};
let __rid = 100;
const sheetByName2 = n => Object.values(window.__data).find(s => s && s.name === n);
Object.assign(window.AutoCardUpdaterAPI, {
  isTableFillInProgress: () => window.__busy,
  getTableHistoryContext: () => (window.__chat ? { version: 1, chatId: window.__chat, characterId: 0, groupId: null, isolationKey: '' } : null),
  getUpdateConfigParams: () => ({ autoUpdateThreshold: 3, autoUpdateFrequency: 1, updateBatchSize: 2, autoUpdateTokenThreshold: 0 }),
  updateRow: async (t, r, o) => { window.__calls.push(['updateRow', t, r, o]); const s = sheetByName2(t); if (!s || !s.content[r]) return false;
     const h = s.content[0]; Object.keys(o).forEach(k => { const i = h.indexOf(k); if (i > 0) s.content[r][i] = o[k]; }); window.__notify(); return true; },
  insertRow: async (t, o) => { window.__calls.push(['insertRow', t, o]); const s = sheetByName2(t); if (!s) return -1;
     const h = s.content[0]; const row = h.map((k, i) => i === 0 ? String(++__rid) : (o && o[k]) || ''); s.content.push(row); window.__notify(); return s.content.length - 1; },
  getManualSelectedTables: () => ({ selectedTables: [], hasManualSelection: false }),
  setManualSelectedTables: () => true,
  manualUpdate: async () => { window.__calls.push(['manualUpdate']); return true; },
  openSettings: () => { window.__calls.push(['openSettings']); },
  openVisualizer: () => { window.__calls.push(['openVisualizer']); },
});
const __ctx0 = window.SillyTavern.getContext;
window.SillyTavern.getContext = () => { const c = __ctx0(); Object.assign(c.eventTypes, { GENERATION_STARTED: 'generation_started',
  GENERATION_ENDED: 'generation_ended', GENERATION_STOPPED: 'generation_stopped', MESSAGE_RECEIVED: 'message_received',
  MESSAGE_SENT: 'message_sent', MESSAGE_SWIPED: 'message_swiped', MESSAGE_DELETED: 'message_deleted' }); return c; };
window.__emit = (e, ...a) => (listeners[e] || []).forEach(f => { try { f(...a); } catch (err) { window.__errs.push('listener ' + e + ': ' + (err.stack || err)); } });
window.__filled = (keys) => ({ is_user: false, mes: 'a', TavernDB_ACU_IsolatedData: { '': { storageFrame: { version: 2,
  logEntries: [{ source: 'auto_fill', filledSheetKeys: keys, changedSheetKeys: keys }] } } } });
window.__stChat.length = 0;
window.__renderChat = () => {
  const chat = document.getElementById('chat');
  // keep frontend-owned nodes that are direct children of #chat (wrapper in default mode)
  [...chat.querySelectorAll(':scope > .mes')].forEach(n => n.remove());
  const first = chat.firstChild;
  window.__stChat.forEach((m, i) => {
    const d = document.createElement('div'); d.className = 'mes'; d.setAttribute('mesid', i);
    d.setAttribute('is_user', String(!!m.is_user)); d.setAttribute('is_system', String(!!m.is_system));
    d.innerHTML = '<div class="mes_block"><span class="name_text">' + (m.is_user ? 'User' : 'Bot') + '</span><div class="mes_text">' + m.mes + '</div></div>';
    chat.insertBefore(d, first);
  });
};
window.__pushMsg = (isUser, filledKeys) => {
  const m = filledKeys ? window.__filled(filledKeys) : { is_user: !!isUser, mes: isUser ? 'u' : 'a' };
  m.is_user = !!isUser; m.send_date = String(Date.now() + Math.random()); window.__stChat.push(m); window.__renderChat();
};
window.__popMsg = () => { window.__stChat.pop(); window.__renderChat(); };
window.__pushMsg(false); window.__pushMsg(true); window.__pushMsg(false, ['sheet_a', 'sheet_b', 'sheet_c', 'sheet_e']);
window.__mutate = (seed) => {
  // database-side fill: replace the live object (immutable style) with a changed copy
  const d = JSON.parse(JSON.stringify(window.__data));
  const keys = ['sheet_a', 'sheet_b', 'sheet_c', 'sheet_e', 'sheet_OptionsNew'];
  const k = keys[seed % keys.length]; const s = d[k]; const kind = (seed >> 3) % 4;
  if (kind === 0) s.content.push(s.content[0].map((h, i) => i === 0 ? String(++__rid) : 'v' + seed));
  else if (kind === 1 && s.content.length > 1) s.content.splice(1 + (seed % (s.content.length - 1)), 1);
  else if (kind === 2 && s.content.length > 1) { const r = 1 + (seed % (s.content.length - 1)); const c = 1 + (seed % (s.content[0].length - 1)); s.content[r][c] = 'm' + seed; }
  else if (kind === 3 && k === 'sheet_OptionsNew') s.content = [s.content[0], ['1', '选' + seed, '', '走' + seed]];
  window.__data = d;
};
window.__switchChat = (id) => { window.__chat = id; if (id) { window.__data = JSON.parse(JSON.stringify(window.__data)); }
  (listeners.chat_changed || []).forEach(f => f()); window.__notify(); };
"""

ROOTS = '.acu-wrapper, #acu-float-ball, #acu-float-menu, #acu-float-options, .acu-embedded-dashboard-container, .acu-embedded-options-container, .acu-embedded-replaced-container, .acu-edit-overlay, .acu-cell-menu, .acu-quick-view-overlay, .acu-menu-backdrop'

PICK = """([roots, r1, r2]) => {
  const vis = el => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
  let scope = [...document.querySelectorAll(roots)];
  const modal = [...document.querySelectorAll('.acu-edit-overlay, .acu-cell-menu, .acu-quick-view-overlay')].filter(vis);
  if (modal.length && r2 < 0.85) scope = modal;
  const hot = /btn|cell|item|switch|check|tab|nav|opt|sub|ball|pill|circle|step|bar|card|close/;
  const els = [];
  const add = e => { if (!vis(e)) return; const t = e.tagName; const w = (/^(BUTTON|INPUT|SELECT|TEXTAREA|LABEL|SUMMARY)$/.test(t) || hot.test(String(e.className)) || e.getAttribute('role') === 'button') ? 4 : 1; for (let i = 0; i < w; i++) els.push(e); };
  scope.forEach(s => { add(s); s.querySelectorAll('*').forEach(add); });
  if (!els.length) return null;
  const el = els[Math.floor(r1 * els.length)];
  el.setAttribute('data-fz', '1');
  const desc = el.tagName + '#' + el.id + '.' + String(el.className).slice(0, 60) + ' "' + (el.textContent || '').trim().slice(0, 20) + '"';
  return { desc, tag: el.tagName, type: el.type || '' };
}"""

INVARIANTS = """() => {
  const out = [];
  const n = s => document.querySelectorAll(s).length;
  if (n('.acu-wrapper') > 1) out.push('wrappers=' + n('.acu-wrapper'));
  if (n('.acu-embedded-dashboard-container') > 1) out.push('dash containers=' + n('.acu-embedded-dashboard-container'));
  if (n('.acu-embedded-options-container') > 1) out.push('option containers=' + n('.acu-embedded-options-container'));
  if (n('#acu-float-ball') > 1) out.push('balls=' + n('#acu-float-ball'));
  if (n('#acu-btn-manual-update') > 1) out.push('bolt buttons=' + n('#acu-btn-manual-update'));
  let cfg = {}; try { cfg = JSON.parse(localStorage.getItem('acu_ui_config_v18') || '{}'); } catch (_) {}
  const settingsOpen = !!document.querySelector('.acu-edit-overlay');
  if (!settingsOpen) {
    if (cfg.floatBall === true && n('#acu-float-ball') !== 1) out.push('float on but ball count ' + n('#acu-float-ball'));
    if (cfg.floatBall !== true && n('#acu-float-ball, #acu-float-menu, #acu-float-options')) out.push('float off but float nodes present');
    if (cfg.floatBall === true && n('.acu-embedded-dashboard-container, .acu-embedded-options-container')) out.push('float on but embedded containers present');
    if (!window.__chat && n('.acu-embedded-dashboard-container, .acu-embedded-options-container, .acu-embedded-replaced-container')) out.push('home page but embeds present');
  }
  // embedded containers must sit in the latest AI message
  const mes = [...document.querySelectorAll('#chat > .mes')];
  const lastAi = [...mes].reverse().find(m => m.getAttribute('is_user') !== 'true');
  document.querySelectorAll('.acu-embedded-dashboard-container, .acu-embedded-options-container').forEach(c => {
    if (!lastAi || !lastAi.contains(c)) out.push('embed not in latest AI message: ' + c.className.slice(0, 40));
  });
  // options must not show while the latest message is the user's
  const last = mes[mes.length - 1];
  if (last && last.getAttribute('is_user') === 'true' && n('.acu-embedded-options-container')) out.push('options shown under user-latest chat');
  return { out, errs: window.__errs.splice(0), calls: window.__calls.length };
}"""

def run_round(p, seed, steps, config):
    rnd = random.Random(seed)
    b = p.chromium.launch()
    vp = rnd.choice([{'width': 1200, 'height': 900}, {'width': 390, 'height': 844}])
    pg = b.new_page(viewport=vp)
    perr = []
    pg.on('pageerror', lambda e: perr.append(str(e)))
    pg.on('dialog', lambda d: d.accept())
    pg.route('http://tavern.test/**', lambda r: r.fulfill(status=200, content_type='text/html; charset=utf-8', body=PAGE))
    pg.goto('http://tavern.test/')
    pg.add_script_tag(content=JQUERY)
    pg.evaluate("c => localStorage.setItem('acu_ui_config_v18', JSON.stringify(c))", config)
    pg.add_script_tag(content=MOCK)
    pg.add_script_tag(content=EXTRA)
    pg.add_script_tag(content=SCRIPT)
    pg.wait_for_selector('.acu-nav-btn', timeout=5000, state='attached')
    pg.wait_for_timeout(300)
    log = []
    problems = []
    def note(a): log.append(a)
    for step in range(steps):
        r = rnd.random()
        try:
            if r < 0.62:
                info = pg.evaluate(PICK, [ROOTS, rnd.random(), rnd.random()])
                if not info: note('nopick'); continue
                loc = pg.locator('[data-fz="1"]').first
                if info['tag'] in ('INPUT', 'TEXTAREA') and info['type'] not in ('checkbox', 'radio', 'range', 'color') and rnd.random() < 0.6:
                    txt = rnd.choice(['x', '改', '12', '', '<b>&"\'', 'null'])
                    note(f'type {info["desc"]} <- {txt!r}')
                    pg.evaluate("t => { const e = document.querySelector('[data-fz=\"1\"]'); e.focus(); e.value = t; e.dispatchEvent(new Event('input', {bubbles:true})); e.dispatchEvent(new Event('change', {bubbles:true})); }", txt)
                elif info['tag'] == 'SELECT':
                    note(f'select {info["desc"]}')
                    pg.evaluate("r => { const e = document.querySelector('[data-fz=\"1\"]'); const o = e.options; if (o.length) { e.selectedIndex = Math.floor(r * o.length); e.dispatchEvent(new Event('change', {bubbles:true})); } }", rnd.random())
                else:
                    note(f'click {info["desc"]}')
                    try: loc.click(timeout=400, force=rnd.random() < 0.3)
                    except Exception:
                        pg.evaluate("() => { const e = document.querySelector('[data-fz=\"1\"]'); if (e) e.click(); }")
                pg.evaluate("() => document.querySelectorAll('[data-fz]').forEach(e => e.removeAttribute('data-fz'))")
            elif r < 0.68:
                note('db mutate+notify'); pg.evaluate("s => { window.__mutate(s); window.__notify(); }", rnd.randrange(1, 10000))
            elif r < 0.71:
                note('db fillStart'); pg.evaluate("() => window.__fillStart()")
            elif r < 0.74:
                note('db silent mutate'); pg.evaluate("s => window.__mutate(s)", rnd.randrange(1, 10000))
            elif r < 0.80:
                # a normal turn: user sends, generation, AI message, db fills
                note('turn')
                pg.evaluate("() => { window.__emit('generation_started', 'normal', {}, false); document.getElementById('mes_stop').style.display = ''; window.__pushMsg(true); window.__emit('message_sent', window.__stChat.length - 1); }")
                pg.wait_for_timeout(rnd.choice([0, 30, 200]))
                pg.evaluate("s => { window.__pushMsg(false, (s % 3) ? ['sheet_a','sheet_b','sheet_c','sheet_e'] : null); window.__emit('message_received', window.__stChat.length - 1); document.getElementById('mes_stop').style.display = 'none'; window.__emit('generation_ended'); if (s % 3) { window.__mutate(s); window.__notify(); } }", rnd.randrange(1, 10000))
            elif r < 0.83:
                note('delete last msg'); pg.evaluate("() => { if (window.__stChat.length > 1) { window.__popMsg(); window.__emit('message_deleted', window.__stChat.length); } }")
            elif r < 0.86:
                tgt = rnd.choice(['A', 'B', '', 'A'])
                note(f'switch chat {tgt!r}'); pg.evaluate("id => { if (!id) { window.__saved = window.__stChat.splice(0); window.__renderChat(); window.__stChat.push({ is_user: false, is_system: false, mes: 'welcome' }); window.__renderChat(); } else if (window.__saved) { window.__stChat.length = 0; window.__saved.forEach(m => window.__stChat.push(m)); window.__saved = null; window.__renderChat(); } window.__switchChat(id); }", tgt)
            elif r < 0.90:
                note('escape'); pg.keyboard.press('Escape')
            elif r < 0.94:
                note('click outside'); pg.mouse.click(5, 5)
            elif r < 0.97:
                note('busy toggle'); pg.evaluate("() => { window.__busy = !window.__busy; }")
            else:
                w = rnd.choice([50, 400, 1700, 2600])
                note(f'wait {w}'); pg.wait_for_timeout(w)
            pg.wait_for_timeout(rnd.choice([0, 0, 20, 120]))
            inv = pg.evaluate(INVARIANTS)
        except Exception as e:
            problems.append((step, 'driver: ' + str(e)[:300])); break
        bad = inv['out'] + inv['errs'] + perr[:]
        perr.clear()
        if bad:
            problems.append((step, bad, log[-12:]))
            if len(problems) >= 4: break
    calls = pg.evaluate("() => { const c = {}; window.__calls.forEach(x => c[x[0]] = (c[x[0]]||0)+1); return c; }")
    b.close()
    kinds = {}
    for a in log: kinds[a.split(' ')[0]] = kinds.get(a.split(' ')[0], 0) + 1
    print('   操作', kinds, '写库调用', calls, flush=True)
    return problems, log

CONFIGS = [
    {'allowTableEdit': True, 'showOptionPanel': True},
    {'allowTableEdit': True, 'showOptionPanel': True, 'floatBall': True},
    {'allowTableEdit': True, 'showOptionPanel': True, 'dashboardPosition': 'panel', 'highlightNew': True},
    {'allowTableEdit': False, 'showOptionPanel': True, 'layout': 'horizontal', 'theme': 'traceline'},
    {'allowTableEdit': True, 'showOptionPanel': False, 'floatBall': True, 'highlightNew': True, 'clickOptionToAutoSend': True},
    {'allowTableEdit': True, 'showOptionPanel': True, 'clickOptionToAutoSend': True, 'frontendPosition': 'top', 'repBoxScope': 'all'},
]

with sync_playwright() as p:
    total = 0
    for i in range(ROUNDS):
        cfg = CONFIGS[i % len(CONFIGS)]
        seed = SEED * 1000 + i
        problems, log = run_round(p, seed, STEPS, cfg)
        print(f'== 第 {i} 轮 种子 {seed} 设置 {json.dumps(cfg, ensure_ascii=False)}：{len(problems)} 个问题，{len(log)} 步', flush=True)
        for pr in problems:
            total += 1
            print('  step', pr[0]); print('   ', json.dumps(pr[1], ensure_ascii=False)[:1500])
            if len(pr) > 2:
                for a in pr[2]: print('      ·', a)
    print('问题合计', total)
    sys.exit(1 if total else 0)
