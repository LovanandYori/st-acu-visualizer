"""Offline regression harness: mock SillyTavern page + mock database 1.2.9 public API.

Usage: python3 -I harness.py <index.js>
Each test prints PASS/FAIL. Database behaviour mirrors upstream AlbusKen/shujuku 1.2.9:
- exportTableAsJson returns the live runtime object (no getCurrentData)
- CRUD awaits and notifies table-update callbacks before resolving
- automatic fills notify table-update but NOT fill-start (planManaged path, 1.2.7+;
  the default storage mode never sent it)
- chat messages that hold saved tables carry TavernDB_ACU_* fields (T11-T13)
Manual table editing is off by default since V17.6.9, so every run enables it.
"""
import json, sys
from playwright.sync_api import sync_playwright

SCRIPT = open(sys.argv[1], encoding='utf-8').read()
JQUERY = open('/usr/share/javascript/jquery/jquery.min.js', encoding='utf-8').read()

MOCK = r"""
// 假 toastr 照真酒馆的脾气来（V17.8.9）：酒馆 public/script.js 把 toastr 设成 escapeHtml:true，
// toastr 会对「消息」和「标题」（第二个参数）调 .replace，不是字符串就抛 TypeError。
// 以前这里什么参数都收，前端把选项对象写在第二个参数上（toastr.info('…', { timeOut })）测试全绿，
// 真酒馆里那一行直接抛错、后面的代码全不执行（批量删除没反应就是这么来的）。
// 用 getter/setter：后面的场景把 window.toastr.info 换成自己的记录函数时，参数检查仍然在。
(() => {
  const impl = { info(){}, success(){}, error(m){ (window.__toastErr ||= []).push(m); }, warning(){} };
  const strict = {};
  for (const k of Object.keys(impl)) Object.defineProperty(strict, k, {
    get: () => function (message, title) {
      for (const [what, v] of [['message', message], ['title', title]]) {
        if (v && typeof v !== 'string') { (window.__toastMisuse ||= []).push(k + ':' + what); throw new TypeError('toastr.' + k + ': ' + what + '.replace is not a function'); }
      }
      return impl[k].apply(this, arguments);
    },
    set: (f) => { impl[k] = f; },
  });
  window.toastr = strict;
})();
const mk = (chat) => ({
  mate: { type: 'chatSheets', version: 1 },
  sheet_a: { name: '主角信息', orderNo: 0, content: [['row_id','姓名','等级'], ['1', chat === 'A' ? '张三' : '李四', '5']] },
  sheet_b: { name: '背包', orderNo: 1, content: [['row_id','物品','数量'], ['1','药水','2'], ['2','长剑','3'], ['3','盾牌','5']] },
});
window.__chat = 'A';
window.__data = mk('A');
window.__mk = mk;
window.__stChat = window.__stChat || [];
const upd = [], fill = [];
window.__calls = [];
window.__notify = () => upd.forEach(cb => cb(window.__data, { persisted: true }));
window.__fillStart = () => fill.forEach(cb => cb());
const sheetByName = n => Object.values(window.__data).find(s => s && s.name === n);
window.AutoCardUpdaterAPI = {
  exportTableAsJson: () => window.__data,
  registerTableUpdateCallback: cb => upd.push(cb),
  unregisterTableUpdateCallback: cb => { const i = upd.indexOf(cb); if (i > -1) upd.splice(i, 1); },
  registerTableFillStartCallback: cb => fill.push(cb),
  updateCell: async (t, r, c, v) => { window.__calls.push(['updateCell', t, r, c, v]); sheetByName(t).content[r][c] = v; window.__notify(); return true; },
  updateRow: async (t, r, o) => { window.__calls.push(['updateRow', t, r, o]); return true; },
  insertRow: async (t, o) => { window.__calls.push(['insertRow', t, o]); return -1; },
  deleteRow: async (t, r) => { window.__calls.push(['deleteRow', t, r]); sheetByName(t).content.splice(r, 1); window.__notify(); return true; },
};
const listeners = {};
const bus = { on: (e, f) => (listeners[e] ||= []).push(f), removeListener: (e, f) => { listeners[e] = (listeners[e] || []).filter(x => x !== f); } };
window.SillyTavern = { getContext: () => ({
  getCurrentChatId: () => window.__chat, characterId: 0, groupId: null, chat: window.__stChat,
  eventTypes: { CHAT_CHANGED: 'chat_changed', MESSAGE_UPDATED: 'message_updated' },
  eventSource: bus,
}) };
window.__switchChat = (id) => { window.__chat = id; window.__data = mk(id); (listeners.chat_changed || []).forEach(f => f()); window.__notify(); };
"""

HEADER_ONLY = r"""
window.__data = {
  mate: { type: 'chatSheets', version: 1 },
  sheet_g: { name: '全局数据表', orderNo: 0, content: [['row_id','时间','地点']] },
  sheet_p: { name: '主角信息表', orderNo: 1, content: [['row_id','姓名','等级']] },
  sheet_i: { name: '背包物品表', orderNo: 2, content: [['row_id','物品','数量']] },
};
"""

PAGE = """<!doctype html><html><head><meta charset="utf-8"></head><body>
<div id="chat">
  <div class="mes" mesid="0" is_user="true"><div class="mes_block"><span class="name_text">User</span><div class="mes_text">hi</div></div></div>
  <div class="mes" mesid="1" is_user="false"><div class="mes_block"><span class="name_text">Bot</span><div class="mes_text">hello</div></div></div>
</div><textarea id="send_textarea"></textarea></body></html>"""

results = []
def check(name, ok, detail=''):
    results.append(ok)
    print(('PASS ' if ok else 'FAIL ') + name + (f'  [{detail}]' if detail else ''))

def boot(p, config=None, pre=None, post_mock=None, before_mock=None, viewport=None, wait_state='visible'):
    b = p.chromium.launch()
    pg = b.new_page(viewport=viewport or {'width': 1200, 'height': 900})
    errors = []
    pg.on('pageerror', lambda e: errors.append(str(e)))
    pg.route('http://tavern.test/**', lambda r: r.fulfill(status=200, content_type='text/html; charset=utf-8', body=PAGE))
    pg.goto('http://tavern.test/')
    pg.add_script_tag(content=JQUERY)
    cfg = {'allowTableEdit': True, **(config or {})}
    pg.evaluate("c => localStorage.setItem('acu_ui_config_v18', JSON.stringify(c))", cfg)
    if before_mock: pg.evaluate(before_mock)
    pg.add_script_tag(content=MOCK)
    if post_mock: pg.add_script_tag(content=post_mock)
    if pre: pg.evaluate(pre)
    pg.add_script_tag(content=SCRIPT)
    pg.wait_for_selector('.acu-nav-btn', timeout=5000, state=wait_state)
    pg.wait_for_timeout(300)
    return b, pg, errors

def open_tab(pg, name):
    pg.evaluate("n => [...document.querySelectorAll('.acu-nav-btn')].find(b => b.dataset.table === n).click()", name)
    pg.wait_for_timeout(250)

def dash_text(pg):
    pg.evaluate("() => { const b = document.querySelector('.acu-dash-ctrl-bar'); const w = document.querySelector('.acu-dash-content-wrapper'); if (b && w && getComputedStyle(w).opacity === '0') b.click(); }")
    pg.wait_for_timeout(200)
    return pg.evaluate("() => document.querySelector('.acu-embedded-dashboard-container .acu-dash-content-wrapper')?.textContent || ''")

def settings_tables(pg):
    pg.evaluate("() => document.querySelector('#acu-btn-settings').click()"); pg.wait_for_timeout(300)
    pg.evaluate("() => document.querySelector('[data-target=\"sec-table-mgmt\"]').click()"); pg.wait_for_timeout(300)
    return pg.evaluate("""() => ({ hint: document.querySelector('.acu-table-empty-hint')?.textContent || '',
        report: document.querySelector('.acu-read-report')?.textContent || '',
        open: !!document.querySelector('.acu-read-diagnostics')?.open,
        labels: [...document.querySelectorAll('#sec-table-mgmt .acu-label-main')].map(e => e.textContent.trim()) })""")

STORED_CHAT = "() => { window.__stChat = [{ is_user: true, mes: 'hi' }, { is_user: false, mes: 'hello', TavernDB_ACU_IsolatedData: { 'k': { independentData: {} } } }]; }"

with sync_playwright() as p:
    # T1/T2: auto-fill (no fill-start) highlights only what this fill changed; unchanged notify keeps them.
    b, pg, errs = boot(p, {'highlightNew': True, 'showDashboard': False})
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(300)  # the database notifies once after loading the chat
    pg.evaluate("() => { window.__data.sheet_b.content[2][2] = '9'; window.__notify(); }")
    pg.wait_for_timeout(400); open_tab(pg, '背包')
    n = pg.evaluate("() => document.querySelectorAll('#acu-data-area .acu-highlight-changed').length")
    check('T1 auto-fill without fill-start highlights changed cell', n > 0, f'highlights={n}')
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(400)
    if not pg.evaluate("() => !!document.querySelector('#acu-data-area.visible')"): open_tab(pg, '背包')
    n2 = pg.evaluate("() => document.querySelectorAll('#acu-data-area .acu-highlight-changed').length")
    check('T2 unchanged notification keeps highlights', n2 > 0, f'highlights={n2}')
    # T2b: a second auto-fill highlights only its own change, not the earlier one.
    pg.evaluate("() => { window.__data.sheet_b.content[3][2] = '7'; window.__notify(); }"); pg.wait_for_timeout(400)
    if not pg.evaluate("() => !!document.querySelector('#acu-data-area.visible')"): open_tab(pg, '背包')
    cards = pg.evaluate("""() => [...document.querySelectorAll('#acu-data-area .acu-data-card')].map(c => ({
        idx: c.querySelector('.acu-card-index')?.textContent, hl: !!c.querySelector('.acu-highlight-changed') || c.classList.contains('acu-highlight-changed') }))""")
    hl = sorted(c['idx'] for c in cards if c['hl'])
    check('T2b second auto-fill highlights only its own row', hl == ['#3'], json.dumps(cards, ensure_ascii=False))
    check('T0 no page errors (highlight run)', not errs, '; '.join(errs)[:200])
    b.close()

    # T3: highlight OFF -> changed rows must not jump to the top.
    b, pg, errs = boot(p, {'highlightNew': False, 'showDashboard': False})
    pg.evaluate("() => { window.__fillStart(); window.__data.sheet_b.content[3][2] = '8'; window.__notify(); }")
    pg.wait_for_timeout(400); open_tab(pg, '背包')
    first = pg.evaluate("() => document.querySelector('#acu-data-area .acu-card-index')?.textContent")
    check('T3 highlight off keeps original row order', first == '#1', f'first card={first}')
    # T6: search ignores hidden row_id column.
    pg.evaluate("() => document.querySelector('#acu-btn-search-toggle')?.click()")
    pg.evaluate("() => { const i = document.querySelector('#acu-search-input'); i.style.display=''; i.value = '1'; i.dispatchEvent(new Event('input', { bubbles: true })); }"); pg.wait_for_timeout(500)
    cards = pg.evaluate("() => document.querySelectorAll('#acu-data-area .acu-data-card').length")
    check('T6 search does not match hidden row_id', cards == 0, f'cards={cards}')
    # T5: drag-select from inside dialog to backdrop must not close it; a real backdrop click does.
    pg.evaluate("() => document.querySelector('#acu-btn-settings').click()"); pg.wait_for_timeout(300)
    pg.evaluate("""() => { const o = document.querySelector('.acu-edit-overlay'); const inner = o.querySelector('.acu-edit-dialog') || o.firstElementChild;
        inner.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        o.dispatchEvent(new MouseEvent('click', { bubbles: true })); }""")
    still = pg.evaluate("() => !!document.querySelector('.acu-edit-overlay')")
    check('T5a drag out of dialog keeps it open', still)
    pg.evaluate("""() => { const o = document.querySelector('.acu-edit-overlay'); if (!o) return;
        o.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        o.dispatchEvent(new MouseEvent('click', { bubbles: true })); }""")
    gone = pg.evaluate("() => !document.querySelector('.acu-edit-overlay')")
    check('T5b real backdrop click closes it', gone)
    check('T0 no page errors (order/search/dialog run)', not errs, '; '.join(errs)[:200])
    b.close()

    # T4: auto-configured 主角信息 dashboard slot follows the first row in another chat.
    b, pg, errs = boot(p, {'showDashboard': True, 'dashboardPosition': 'embedded'})
    pg.evaluate("() => window.__switchChat('B')"); pg.wait_for_timeout(600)
    txt = dash_text(pg)
    cfg = pg.evaluate("() => JSON.parse(localStorage.getItem('acu_dash_config_v1') || '{}').slot_2_1 || null")
    check('T4 dashboard slot follows first row after chat switch', '李四' in txt and (cfg or {}).get('card') is None, f'{txt.strip()[:60]} cfg={cfg}')
    # T8: dashboard open state survives a new reply (container re-created on a new message).
    pg.evaluate("""() => { const m = document.createElement('div'); m.className = 'mes'; m.setAttribute('is_user','false'); m.setAttribute('mesid','2');
        m.innerHTML = '<div class="mes_block"><span class="name_text">Bot</span><div class="mes_text">next</div></div>';
        document.querySelector('#chat').appendChild(m); window.__stChat.push({ is_user: false, mes: 'next' }); window.__notify(); }""")
    pg.wait_for_timeout(1900)
    op = pg.evaluate("() => { const w = document.querySelector('.acu-embedded-dashboard-container .acu-dash-content-wrapper'); return w ? getComputedStyle(w).opacity : 'none'; }")
    moved = pg.evaluate("() => [...document.querySelectorAll('#chat > .mes')].pop().querySelector('.acu-embedded-dashboard-container') !== null")
    check('T8 opened dashboard stays open on the new reply', moved and op == '1', f'moved={moved} opacity={op}')
    check('T0 no page errors (dashboard run)', not errs, '; '.join(errs)[:200])
    b.close()

    # T9: batch delete via multi-select deletes the right row and leaves no false "changed" highlights.
    b, pg, errs = boot(p, {'highlightNew': True, 'showDashboard': False})
    pg.evaluate("() => { window.__fillStart(); window.__notify(); }"); pg.wait_for_timeout(300)
    open_tab(pg, '背包')
    pg.evaluate("() => document.querySelector('#acu-btn-multiselect').click()"); pg.wait_for_timeout(150)
    pg.evaluate("() => { const c = document.querySelector('#acu-data-area .acu-card-checkbox'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); }")
    pg.evaluate("() => document.querySelector('#acu-btn-refresh').click()"); pg.wait_for_timeout(300)
    pg.evaluate("() => document.querySelector('.acu-custom-confirm-ok, [data-confirm=\"ok\"], .acu-confirm-ok')?.click()"); pg.wait_for_timeout(700)
    calls = pg.evaluate("() => window.__calls")
    left = pg.evaluate("() => window.__data.sheet_b.content.map(r => r[1])")
    check('T9a multi-select delete removes 背包 row 1', calls == [['deleteRow', '背包', 1]] and left == ['物品', '长剑', '盾牌'], json.dumps([calls, left], ensure_ascii=False))
    if not pg.evaluate("() => !!document.querySelector('#acu-data-area.visible')"): open_tab(pg, '背包')
    n = pg.evaluate("() => document.querySelectorAll('#acu-data-area .acu-highlight-changed').length")
    check('T9b no false highlights after delete', n == 0, f'highlights={n}')
    check('T0 no page errors (delete run)', not errs, '; '.join(errs)[:200])
    b.close()

    # T10: phone width smoke test.
    b, pg, errs = boot(p, {}, viewport={'width': 390, 'height': 844})
    open_tab(pg, '背包')
    pg.evaluate("() => document.querySelector('#acu-btn-settings').click()"); pg.wait_for_timeout(300)
    over = pg.evaluate("() => document.documentElement.scrollWidth > window.innerWidth")
    check('T10 390px: no errors, no horizontal overflow', not errs and not over, f'errors={errs[:1]} overflow={over}')
    b.close()

    # T11: header-only tables while the chat has saved table data (frontend attached to an empty database copy).
    b, pg, errs = boot(p, {'showDashboard': True, 'dashboardPosition': 'embedded'}, before_mock=STORED_CHAT, post_mock=HEADER_ONLY)
    txt = dash_text(pg)
    check('T11a dashboard explains empty read instead of "未找到表格"', '未找到表格' not in txt and '读到的是空表' in txt, txt.strip()[:90])
    open_tab(pg, '背包物品表')
    panel = pg.evaluate("() => document.querySelector('#acu-data-area .acu-panel-content')?.textContent || ''")
    check('T11b empty table panel shows the duplicate-database hint', '装了两份' in panel, panel.strip()[:60])
    s = settings_tables(pg)
    check('T11c settings: red hint, diagnostics open, row counts', '装了两份' in s['hint'] and s['open'] and '数据行：共 0 行' in s['report']
          and '保存过表格的楼层：1' in s['report'] and any(l.endswith('0 行') for l in s['labels']), json.dumps(s, ensure_ascii=False)[:240])
    check('T0 no page errors (empty-read run)', not errs, '; '.join(errs)[:200])
    b.close()

    # T12: genuinely new chat (nothing saved yet) — plain "暂无数据", no false duplicate warning.
    b, pg, errs = boot(p, {'showDashboard': True, 'dashboardPosition': 'embedded'}, post_mock=HEADER_ONLY)
    txt = dash_text(pg)
    open_tab(pg, '背包物品表')
    panel = pg.evaluate("() => document.querySelector('#acu-data-area .acu-panel-content')?.textContent || ''")
    s = settings_tables(pg)
    check('T12 new empty chat: "暂无数据" without duplicate warning', '暂无数据' in txt and '装了两份' not in panel + s['hint'] and '还没有数据' in s['hint'],
          json.dumps([txt.strip()[:60], panel.strip()[:30], s['hint'][:40]], ensure_ascii=False))
    check('T0 no page errors (new-chat run)', not errs, '; '.join(errs)[:200])
    b.close()

    # T13: an old slot config with no table name is treated as unconfigured, not "未找到表格:".
    b, pg, errs = boot(p, {'showDashboard': True, 'dashboardPosition': 'embedded'},
                       before_mock="() => localStorage.setItem('acu_dash_config_v1', JSON.stringify({ slot_1_1: { isEmpty: false, title: '', text: '', rule: 'kv' } }))")
    txt = dash_text(pg)
    check('T13 slot without table name is not shown as "未找到表格:"', '未找到表格' not in txt and '张三' in txt, txt.strip()[:80])
    check('T0 no page errors (blank-slot run)', not errs, '; '.join(errs)[:200])
    b.close()

    # T14: chat switch the way the database does it (cleared notify, CHAT_CHANGED, load notify), then an auto-fill.
    b, pg, errs = boot(p, {'highlightNew': True, 'showDashboard': False})
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(300)
    pg.evaluate("() => { window.__data.sheet_b.content[1][2] = '6'; window.__notify(); }"); pg.wait_for_timeout(300)
    pg.evaluate("() => { window.__chat = 'B'; window.__data = {}; window.__notify(); }")  # database clears its runtime first
    pg.evaluate("() => { window.__switchChat('B'); }"); pg.wait_for_timeout(500)
    open_tab(pg, '背包')
    n0 = pg.evaluate("() => document.querySelectorAll('#acu-data-area .acu-highlight-changed').length")
    pg.evaluate("() => { window.__data.sheet_b.content[2][2] = '4'; window.__notify(); }"); pg.wait_for_timeout(400)
    if not pg.evaluate("() => !!document.querySelector('#acu-data-area.visible')"): open_tab(pg, '背包')
    n1 = pg.evaluate("() => document.querySelectorAll('#acu-data-area .acu-highlight-changed').length")
    check('T14 after chat switch: no stale highlights, next fill highlighted', n0 == 0 and n1 == 1, f'after switch={n0} after fill={n1}')
    check('T0 no page errors (chat-switch run)', not errs, '; '.join(errs)[:200])
    b.close()

    # T15: no jQuery click/input handler on any ancestor of ST's message edit controls.
    # 泉此方悬浮窗 7.5+ audits these ancestors and blocks native editing if a foreign one exists
    # (V17.7.9 had click.acu_autoclose on body). The outside-click auto-close must still work.
    b, pg, errs = boot(p, {'showDashboard': False})
    open_tab(pg, '背包')
    foreign = pg.evaluate("""() => {
        const mes = document.querySelector('#chat .mes[mesid="1"] .mes_block');
        mes.insertAdjacentHTML('afterbegin', '<div class="mes_buttons"><div class="mes_edit"></div></div><textarea id="curEditTextarea" class="edit_textarea"></textarea>');
        const out = [];
        for (const sel of ['.mes_edit', '#curEditTextarea']) {
          const target = document.querySelector(sel);
          for (let n = target; n && n !== document; n = n.parentNode) {
            for (const type of ['click', 'input']) {
              const list = jQuery._data(n, 'events')?.[type] || [];
              list.forEach((h, i) => {
                const direct = i >= (list.delegateCount || 0);
                let hit = direct;
                for (let el = target; !hit && el && el !== n; el = el.parentNode) if (el.nodeType === 1 && el.matches(h.selector)) hit = true;
                if (hit) out.push(`${sel}<-${n.id || n.className || n.nodeName}:${type}.${h.namespace}`);
              });
            }
          }
        }
        return out; }""")
    vis = "() => !!document.querySelector('#acu-data-area.visible')"
    was_open = pg.evaluate(vis)
    pg.evaluate("() => document.querySelector('#chat .mes[mesid=\"0\"] .mes_text').click()"); pg.wait_for_timeout(300)
    check('T15 no foreign jQuery handler above edit controls; outside click still closes panel',
          not foreign and was_open and not pg.evaluate(vis), f'foreign={foreign} open={was_open}')
    check('T0 no page errors (edit-guard run)', not errs, '; '.join(errs)[:200])
    b.close()

    # T16: floating-ball form (V17.8.1). Nothing is shown under the messages; one draggable ball.
    # Tap → vertical sub-balls (dashboard / tables / action options); each opens its own window.
    # Outside click or tapping the ball (now ×) closes everything; the open table is restored next time.
    # Dragging snaps to an edge and is remembered; switching back to the default form restores the old layout.
    FLOAT_OPTS = "() => { window.__data.sheet_o = { name: '行动选项', orderNo: 2, content: [['row_id','选项一','选项二'], ['1','去酒馆','回家']] }; }"
    FLOAT_CHAT = "() => { window.__stChat = [{ is_user: true, mes: 'hi', send_date: 'u1' }, { is_user: false, mes: 'hello', send_date: 'a1' }]; }"
    ball_box = "() => { const b = document.getElementById('acu-float-ball'); const r = b?.getBoundingClientRect(); return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, w: r.width, dot: b.classList.contains('acu-float-has-dot') } : null; }"
    shown = "s => { const w = document.querySelector(s); return !!w && getComputedStyle(w).display !== 'none'; }"
    subs = "() => [...document.querySelectorAll('#acu-float-menu.acu-float-open .acu-float-sub')].map(e => { const r = e.getBoundingClientRect(); return { v: e.dataset.view, l: r.left, t: r.top, b: r.bottom }; })"
    def tap_sub(pg, view):
        pg.evaluate("v => { const r = document.querySelector(`#acu-float-menu .acu-float-sub[data-view='${v}'] .acu-float-sub-btn`).getBoundingClientRect(); window.__pt = [r.left + r.width / 2, r.top + r.height / 2]; }", view)
        pt = pg.evaluate("() => window.__pt"); pg.mouse.click(pt[0], pt[1]); pg.wait_for_timeout(300)
    for vp, label in (({'width': 1200, 'height': 900}, 'desktop'), ({'width': 390, 'height': 844}, 'phone')):
        b, pg, errs = boot(p, {'floatBall': True, 'showOptionPanel': True}, viewport=vp, wait_state='attached', before_mock=FLOAT_CHAT, pre=FLOAT_OPTS)
        pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(300)
        bb = pg.evaluate(ball_box)
        place = pg.evaluate("() => ({ onBody: document.querySelector('.acu-wrapper')?.parentNode === document.body, inChat: document.querySelectorAll('#chat .acu-wrapper, #chat .acu-embedded-dashboard-container, #chat .acu-embedded-options-container').length })")
        check(f'T16 [{label}] only a ball: nothing under the messages, panel on body and hidden, option dot shown',
              bool(bb) and place['onBody'] and place['inChat'] == 0 and not pg.evaluate(shown, '.acu-wrapper') and bb['dot'], f'ball={bb} place={place}')
        pg.mouse.click(bb['x'], bb['y']); pg.wait_for_timeout(300)
        items = pg.evaluate(subs)
        views = [i['v'] for i in items]
        check(f'T16 [{label}] tap → sub-balls stacked vertically, on screen, no window yet',
              views == ['dash', 'table', 'options'] and len({round(i['l']) for i in items}) == 1 and all(0 <= i['t'] and i['b'] <= vp['height'] for i in items)
              and not pg.evaluate(shown, '.acu-wrapper') and not pg.evaluate(shown, '#acu-float-options'), json.dumps(items))
        tap_sub(pg, 'table')
        menu_hidden = not pg.evaluate(shown, '#acu-float-menu')
        open_tab(pg, '背包')
        geo = pg.evaluate("""() => { const w = document.querySelector('.acu-wrapper').getBoundingClientRect(); const d = document.querySelector('#acu-data-area.visible')?.getBoundingClientRect();
            return { wl: w.left, wr: w.right, dTop: d ? d.top : null, cards: document.querySelectorAll('#acu-data-area .acu-data-card').length }; }""")
        check(f'T16 [{label}] tables ball opens the panel; table panel fits on screen',
              menu_hidden and geo['dTop'] is not None and geo['dTop'] >= 0 and geo['wl'] >= 0 and geo['wr'] <= vp['width'] and geo['cards'] == 3, json.dumps(geo))
        pg.evaluate("() => document.querySelector('#chat .mes[mesid=\"0\"] .mes_text').click()"); pg.wait_for_timeout(250)
        closed = not pg.evaluate(shown, '.acu-wrapper') and not pg.evaluate(shown, '#acu-float-menu')
        pg.mouse.click(bb['x'], bb['y']); pg.wait_for_timeout(250); tap_sub(pg, 'table')
        restored = pg.evaluate("() => !!document.querySelector('#acu-data-area.visible .acu-data-card')")
        pg.mouse.click(bb['x'], bb['y']); pg.wait_for_timeout(250)
        check(f'T16 [{label}] outside click closes all; tables ball restores the table; tapping the ball (×) closes',
              closed and restored and not pg.evaluate(shown, '.acu-wrapper'), f'closed={closed} restored={restored}')
        pg.mouse.click(bb['x'], bb['y']); pg.wait_for_timeout(250); tap_sub(pg, 'dash')
        dash = pg.evaluate("() => !!document.querySelector('#acu-data-area.visible .acu-dash-container')")
        pg.mouse.click(bb['x'], bb['y']); pg.wait_for_timeout(250)
        check(f'T16 [{label}] dashboard ball shows the dashboard in the panel', dash)
        pg.mouse.click(bb['x'], bb['y']); pg.wait_for_timeout(250); tap_sub(pg, 'options')
        og = pg.evaluate("""() => { const w = document.querySelector('#acu-float-options'); const r = w?.getBoundingClientRect();
            return r ? { shown: getComputedStyle(w).display !== 'none', top: r.top, l: r.left, r: r.right, btns: [...w.querySelectorAll('.acu-opt-btn')].map(b => b.textContent) } : null; }""")
        pg.evaluate("() => document.querySelector('#acu-float-options .acu-opt-btn').click()"); pg.wait_for_timeout(300)
        ta = pg.evaluate("() => document.querySelector('#send_textarea').value")
        check(f'T16 [{label}] options ball opens the options window; picking one fills the input and closes it',
              og and og['shown'] and og['top'] >= 0 and og['r'] <= vp['width'] and og['btns'] == ['去酒馆', '回家'] and ta == '去酒馆'
              and not pg.evaluate(shown, '#acu-float-options'), f'{og} input={ta!r}')
        pg.mouse.move(bb['x'], bb['y']); pg.mouse.down(); pg.mouse.move(bb['x'] - 120, bb['y'] + 40, steps=6); pg.mouse.move(40, 300, steps=6); pg.mouse.up(); pg.wait_for_timeout(350)
        nb = pg.evaluate(ball_box)
        saved = pg.evaluate("() => JSON.parse(localStorage.getItem('acu_float_ball_pos') || 'null')")
        not_toggled = not pg.evaluate(shown, '#acu-float-menu')
        pg.mouse.click(nb['x'], nb['y']); pg.wait_for_timeout(300)
        lab = pg.evaluate("() => { const m = document.getElementById('acu-float-menu'); const l = m.querySelector('.acu-float-sub-label').getBoundingClientRect(); return { left: m.classList.contains('acu-float-side-left'), labelL: l.left }; }")
        check(f'T16 [{label}] drag snaps to the left edge, is remembered, does not toggle; labels move to the right side',
              nb and abs(nb['left'] - 8) < 1 and saved and saved.get('side') == 'left' and not_toggled and lab['left'] and lab['labelL'] > nb['left'] + 40,
              f'ball={nb} saved={saved} label={lab}')
        pg.mouse.click(nb['x'], nb['y']); pg.wait_for_timeout(250)
        if label == 'desktop':
            pg.mouse.click(nb['x'], nb['y']); pg.wait_for_timeout(250); tap_sub(pg, 'table')
            pg.evaluate("() => document.querySelector('#acu-btn-settings').click()"); pg.wait_for_timeout(300)
            pg.evaluate("() => document.querySelector('[data-target=\"sec-layout\"]').click()"); pg.wait_for_timeout(300)
            pg.select_option('#cfg-float-ball', 'default'); pg.wait_for_timeout(300)
            pg.evaluate("() => document.querySelector('#dlg-close').click()"); pg.wait_for_timeout(300)
            back = pg.evaluate("""() => ({ ball: !!document.getElementById('acu-float-ball') || !!document.getElementById('acu-float-menu') || !!document.getElementById('acu-float-options'),
                inChat: !!document.querySelector('#chat > .acu-wrapper'), dash: !!document.querySelector('#chat .acu-embedded-dashboard-container'),
                cfg: JSON.parse(localStorage.getItem('acu_ui_config_v18')).floatBall })""")
            check('T16 switching back to the default form removes the balls and restores the bottom bar and embedded dashboard',
                  not back['ball'] and back['inChat'] and back['dash'] and back['cfg'] is False and pg.evaluate(shown, '.acu-wrapper'), json.dumps(back))
        check(f'T0 no page errors (float-ball {label} run)', not errs, '; '.join(errs)[:200])
        b.close()

    # T17: floating-ball edge cases — chat switch while open (no duplicates, window kept), sort mode
    # (ball and outside click ignored), small viewport (keyboard), a refresh mid-drag keeps the drag state,
    # TauriTavern virtualization (panel stays on body, no TT classes).
    b, pg, errs = boot(p, {'floatBall': True}, wait_state='attached')
    def fball(pg):
        r = pg.evaluate("() => { const r = document.getElementById('acu-float-ball').getBoundingClientRect(); return [r.left + 23, r.top + 23]; }")
        pg.mouse.click(r[0], r[1]); pg.wait_for_timeout(250)
    def fsub(pg, v):
        pg.evaluate("v => document.querySelector(`#acu-float-menu .acu-float-sub[data-view='${v}']`).click()", v); pg.wait_for_timeout(300)
    fball(pg); fsub(pg, 'table'); open_tab(pg, '背包')
    pg.evaluate("() => window.__switchChat('B')"); pg.wait_for_timeout(500)
    st = pg.evaluate("() => ({ balls: document.querySelectorAll('#acu-float-ball').length, wrappers: document.querySelectorAll('.acu-wrapper').length, menus: document.querySelectorAll('#acu-float-menu').length })")
    check('T17 chat switch while open: one ball/panel/menu, window kept', st == {'balls': 1, 'wrappers': 1, 'menus': 1} and pg.evaluate(shown, '.acu-wrapper'), json.dumps(st))
    pg.evaluate("() => document.querySelector('#acu-btn-settings').click()"); pg.wait_for_timeout(300)
    pg.evaluate("() => document.querySelector('#btn-enter-sort').click()"); pg.wait_for_timeout(400)
    fball(pg); pg.evaluate("() => document.querySelector('#chat .mes_text').click()"); pg.wait_for_timeout(300)
    in_sort = pg.evaluate(shown, '.acu-wrapper')
    pg.evaluate("() => document.querySelector('#acu-btn-cancel-mode')?.click()"); pg.wait_for_timeout(400)
    check('T17 sort mode: ball tap and outside click do not close the window', in_sort and pg.evaluate(shown, '.acu-wrapper'))
    pg.set_viewport_size({'width': 1200, 'height': 400}); pg.wait_for_timeout(400)
    g = pg.evaluate("() => { const w = document.querySelector('.acu-wrapper').getBoundingClientRect(); const x = document.getElementById('acu-float-ball').getBoundingClientRect(); return { wt: w.top, wb: w.bottom, bt: x.top, bb: x.bottom }; }")
    check('T17 viewport shrinks (keyboard): ball and window stay on screen', g['bt'] >= 0 and g['bb'] <= 400 and g['wt'] >= 0 and g['wb'] <= 400, json.dumps(g))
    pg.set_viewport_size({'width': 1200, 'height': 900}); pg.wait_for_timeout(300)
    fball(pg)
    r0 = pg.evaluate("() => { const r = document.getElementById('acu-float-ball').getBoundingClientRect(); return [r.left + 23, r.top + 23]; }")
    pg.mouse.move(r0[0], r0[1]); pg.mouse.down(); pg.mouse.move(r0[0] - 50, r0[1] + 50, steps=5)
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(200)
    dragging = pg.evaluate("() => document.getElementById('acu-float-ball').classList.contains('dragging')")
    pg.mouse.up(); pg.wait_for_timeout(300)
    check('T17 a table refresh mid-drag keeps the drag state', dragging)
    # second outside click must not forget the open table; a refresh must not replay the open animation
    fball(pg); fsub(pg, 'table')
    if not pg.evaluate("() => !!document.querySelector('#acu-data-area.visible .acu-data-card')"): open_tab(pg, '背包')
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(50)
    anim = pg.evaluate("() => getComputedStyle(document.querySelector('.acu-wrapper')).animationName")
    pg.evaluate("() => document.querySelector('#chat .mes_text').click()"); pg.wait_for_timeout(250)
    pg.evaluate("() => document.querySelector('#chat .mes_text').click()"); pg.wait_for_timeout(250)
    fball(pg); fsub(pg, 'table')
    kept = pg.evaluate("() => !!document.querySelector('#acu-data-area.visible .acu-data-card')")
    reanim = pg.evaluate("() => getComputedStyle(document.querySelector('.acu-wrapper')).animationName")
    check('T17 refresh while open does not replay the open animation; reopening does', anim == 'none' and reanim == 'acuFloatIn', f'{anim} / {reanim}')
    check('T17 clicking outside twice still remembers the open table', kept)
    fball(pg)
    check('T0 no page errors (float-ball edge run)', not errs, '; '.join(errs)[:200])
    b.close()
    b, pg, errs = boot(p, {'floatBall': True}, wait_state='attached', before_mock="() => { window.__TAURITAVERN__ = { api: { chatSurface: { isManagedOwnershipRequired: () => true } } }; }")
    fball(pg); fsub(pg, 'table'); open_tab(pg, '背包')
    pg.evaluate("() => { const m = document.createElement('div'); m.className = 'mes'; m.setAttribute('mesid', '2'); m.innerHTML = '<div class=\"mes_block\"><div class=\"mes_text\">x</div></div>'; document.getElementById('chat').appendChild(m); }"); pg.wait_for_timeout(300)
    st = pg.evaluate("() => { const w = document.querySelector('.acu-wrapper'); return { onBody: w.parentNode === document.body, tt: [...w.classList].filter(c => c.startsWith('acu-tt')), cards: document.querySelectorAll('#acu-data-area .acu-data-card').length }; }")
    check('T17 TT virtualization: panel stays on body without TT classes and works', st == {'onBody': True, 'tt': [], 'cards': 3} and not errs, json.dumps(st) + str(errs)[:200])
    b.close()

    # T18 (V17.8.2): 「允许手动编辑表格」点了没反应——设置写不进 localStorage、或表全是空表没有单元格可点。
    TOAST_SPY = "() => { window.__warn = []; window.__info = []; window.toastr.warning = m => window.__warn.push(m); window.toastr.info = m => window.__info.push(m); }"
    def toggle_edit(pg):
        pg.evaluate("() => document.querySelector('#acu-btn-settings').click()"); pg.wait_for_timeout(300)
        pg.evaluate("() => document.querySelector('[data-target=\"sec-table-mgmt\"]').click()"); pg.wait_for_timeout(300)
        pg.evaluate("() => document.querySelector('#cfg-allow-edit').click()"); pg.wait_for_timeout(300)
        pg.evaluate("() => document.querySelector('#dlg-close').click()"); pg.wait_for_timeout(300)
    # (a) 存储一直写不进：本次页面里仍然生效，并提示一次
    b, pg, errs = boot(p, {'allowTableEdit': False, 'showDashboard': False})
    pg.evaluate(TOAST_SPY)
    pg.evaluate("() => { const o = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === 'acu_ui_config_v18') throw new DOMException('full', 'QuotaExceededError'); return o.call(this, k, v); }; }")
    toggle_edit(pg); open_tab(pg, '背包')
    pg.evaluate("() => document.querySelector('#acu-data-area .acu-cell').click()"); pg.wait_for_timeout(200)
    st = pg.evaluate("() => ({ menu: !!document.querySelector('.acu-cell-menu'), warn: window.__warn.length, stored: JSON.parse(localStorage.getItem('acu_ui_config_v18')).allowTableEdit, info: window.__info.join('|') })")
    check('T18 storage full: toggle still enables editing for this page', st['menu'] and st['stored'] is False, json.dumps(st, ensure_ascii=False))
    check('T18 storage full: one warning, no claim it was saved', st['warn'] == 1 and '本次打开页面期间有效' in st['info'], json.dumps(st, ensure_ascii=False))
    check('T0 no page errors (storage full run)', not errs, '; '.join(errs)[:200])
    b.close()
    # (b) 存储满是被前端自己的高亮快照占的：腾掉快照后设置能保存下来
    b, pg, errs = boot(p, {'allowTableEdit': False, 'showDashboard': False})
    pg.evaluate(TOAST_SPY)
    pg.evaluate("() => { localStorage.setItem('acu_data_snapshot_v18_5', 'x'.repeat(1000)); const o = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === 'acu_ui_config_v18' && localStorage.getItem('acu_data_snapshot_v18_5') !== null) throw new DOMException('full', 'QuotaExceededError'); return o.call(this, k, v); }; }")
    toggle_edit(pg)
    st = pg.evaluate("() => ({ stored: JSON.parse(localStorage.getItem('acu_ui_config_v18')).allowTableEdit, snap: localStorage.getItem('acu_data_snapshot_v18_5'), warn: window.__warn.length })")
    check('T18 storage full of our snapshot: snapshot freed, setting persisted, no warning', st == {'stored': True, 'snap': None, 'warn': 0}, json.dumps(st))
    b.close()
    # (c) 全是空表：开了编辑后空表面板有「新增一行」，点了插入一行再能点单元格；只读时没有这个按钮
    INSERT_OK = "() => { window.AutoCardUpdaterAPI.insertRow = async (t, o) => { window.__calls.push(['insertRow', t, o]); const s = Object.values(window.__data).find(x => x && x.name === t); s.content.push([String(s.content.length), ...s.content[0].slice(1).map(h => o[h] ?? '')]); window.__notify(); return s.content.length - 1; }; }"
    b, pg, errs = boot(p, {'allowTableEdit': False, 'showDashboard': False}, post_mock=HEADER_ONLY)
    open_tab(pg, '背包物品表')
    check('T18 read-only empty table: no add-row button', pg.evaluate("() => !document.querySelector('#acu-btn-add-first-row')"))
    b.close()
    b, pg, errs = boot(p, {'showDashboard': False}, post_mock=HEADER_ONLY)
    pg.evaluate(INSERT_OK); pg.evaluate(TOAST_SPY)
    open_tab(pg, '背包物品表')
    has_btn = pg.evaluate("() => !!document.querySelector('#acu-btn-add-first-row')")
    pg.evaluate("() => document.querySelector('#acu-btn-add-first-row').click()"); pg.wait_for_timeout(400)
    if not pg.evaluate("() => !!document.querySelector('#acu-data-area.visible')"): open_tab(pg, '背包物品表')
    st = pg.evaluate("() => ({ calls: window.__calls.filter(c => c[0] === 'insertRow').map(c => [c[1], c[2]]), cards: document.querySelectorAll('#acu-data-area .acu-data-card').length })")
    check('T18 empty table: add-row button inserts a blank row and a card appears', has_btn and st == {'calls': [['背包物品表', {'物品': '', '数量': ''}]], 'cards': 1}, json.dumps(st, ensure_ascii=False))
    pg.evaluate("() => document.querySelector('#acu-data-area .acu-cell').click()"); pg.wait_for_timeout(200)
    check('T18 empty table: the new row is editable', pg.evaluate("() => !!document.querySelector('.acu-cell-menu')"))
    check('T0 no page errors (empty-table edit run)', not errs, '; '.join(errs)[:200])
    b.close()
    # (d) 打开设置开启编辑时表全是空的：提示里告诉用户从「新增一行」开始
    b, pg, errs = boot(p, {'allowTableEdit': False, 'showDashboard': False}, post_mock=HEADER_ONLY)
    pg.evaluate(TOAST_SPY); toggle_edit(pg)
    check('T18 enabling with only empty tables explains where to start', '新增一行' in pg.evaluate("() => window.__info.join('|')"))
    b.close()

    # T19 (V17.8.3): 酒馆手机布局——html 带 transform: translateZ(0)、body 是 position:fixed，
    # html 高度为 0 却成了 fixed 元素的包含块。旧代码用 bottom 定位的表格/选项窗口和向上展开的小球列
    # 都跑到屏幕顶端上方（反馈：点了表格小球什么都没出来，只剩一个 ×）。
    ST_PHONE_CSS = "() => { const s = document.createElement('style'); s.textContent = 'html { transform: translateZ(0); } body { position: fixed; margin: 0; width: 100%; height: 100%; overflow: hidden; }'; document.head.appendChild(s); }"
    on_screen = "([s, h]) => { const e = document.querySelector(s); if (!e || getComputedStyle(e).display === 'none') return null; const r = e.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), ok: r.top >= 0 && r.bottom <= h && r.height > 0 }; }"
    for y, where in ((0.3, 'upper'), (0.75, 'lower')):
        b, pg, errs = boot(p, {'floatBall': True, 'showOptionPanel': True}, viewport={'width': 390, 'height': 844}, wait_state='attached',
                           before_mock=f"() => {{ ({ST_PHONE_CSS})(); localStorage.setItem('acu_float_ball_pos', JSON.stringify({{ side: 'right', y: {y} }})); ({FLOAT_CHAT})(); }}", pre=FLOAT_OPTS)
        pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(300)
        cb = pg.evaluate("() => document.documentElement.getBoundingClientRect().height")
        bb = pg.evaluate(ball_box)
        pg.mouse.click(bb['x'], bb['y']); pg.wait_for_timeout(300)
        items = pg.evaluate(subs)
        menu_ok = len(items) == 3 and all(0 <= i['t'] and i['b'] <= 844 for i in items)
        tap_sub(pg, 'table'); open_tab(pg, '背包')
        nav = pg.evaluate(on_screen, ['#acu-nav-bar', 844]); panel = pg.evaluate(on_screen, ['#acu-data-area.visible', 844])
        pg.mouse.click(bb['x'], bb['y']); pg.wait_for_timeout(250)
        pg.mouse.click(bb['x'], bb['y']); pg.wait_for_timeout(250); tap_sub(pg, 'options')
        opts = pg.evaluate(on_screen, ['#acu-float-options .acu-option-panel', 844])
        check(f'T19 ST phone layout (html 0 high, ball {where}): sub-balls, table window and options window are on screen',
              cb == 0 and menu_ok and nav and nav['ok'] and panel and panel['ok'] and opts and opts['ok'],
              f'html={cb} subs={json.dumps(items)} nav={nav} panel={panel} opts={opts}')
        check(f'T0 no page errors (ST phone layout {where})', not errs, '; '.join(errs)[:200])
        b.close()

    # T20 (V17.8.4, 移植 Crino V17.7.7): 关掉聊天回到首页。ST 的欢迎页用 makeFirst 抢在其他 CHAT_CHANGED
    # 监听之前往 chat[] 塞一条非用户、非系统的助手欢迎语；数据库随后看到 chat[] 非空，不清表，
    # 仍留着上一个聊天的数据并通知。旧代码会把仪表盘和行动选项挂到首页的欢迎语下面。
    CLOSE_CHAT = """() => { window.__chat = undefined;
        document.querySelector('#chat').innerHTML = '<div class="mes" mesid="0" is_user="false" is_system="false"><div class="mes_block"><span class="name_text">Assistant</span><div class="mes_text">welcome</div></div></div>'
          + '<div class="mes smallSysMes" mesid="1" is_user="false" is_system="true"><div class="mes_block"><div class="mes_text">prompt</div></div></div>';
        window.__stChat = [{ name: 'Assistant', mes: 'welcome', is_user: false, is_system: false, send_date: 'w', extra: { type: 'assistant_message' } },
                           { name: 'System', mes: 'prompt', is_user: false, is_system: true, send_date: 'p' }];
        (listeners.chat_changed || []).forEach(f => f(undefined)); window.__notify(); }"""
    REOPEN_CHAT = """() => { window.__chat = 'A';
        document.querySelector('#chat').innerHTML = '<div class="mes" mesid="0" is_user="true"><div class="mes_block"><div class="mes_text">hi</div></div></div>'
          + '<div class="mes" mesid="1" is_user="false"><div class="mes_block"><span class="name_text">Bot</span><div class="mes_text">hello</div></div></div>';
        window.__stChat = [{ is_user: true, mes: 'hi', send_date: 'u1' }, { is_user: false, mes: 'hello', send_date: 'a2' }];
        (listeners.chat_changed || []).forEach(f => f('A')); window.__notify(); }"""
    embeds = "() => ({ dash: document.querySelectorAll('#chat .acu-embedded-dashboard-container').length, opts: document.querySelectorAll('#chat .acu-embedded-options-container').length })"
    b, pg, errs = boot(p, {'showDashboard': True, 'dashboardPosition': 'embedded', 'showOptionPanel': True}, before_mock=FLOAT_CHAT, pre=FLOAT_OPTS)
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(500)
    before = pg.evaluate(embeds)
    pg.evaluate(CLOSE_CHAT); pg.wait_for_timeout(900)
    home = pg.evaluate(embeds)
    check('T20 home page after closing the chat: no dashboard / options on the welcome message',
          before == {'dash': 1, 'opts': 1} and home == {'dash': 0, 'opts': 0}, f'before={before} home={home}')
    pg.evaluate(REOPEN_CHAT); pg.wait_for_timeout(900)
    back = pg.evaluate(embeds)
    check('T20 reopening a chat brings the dashboard back', back['dash'] == 1, f'back={back}')
    check('T0 no page errors (home page run)', not errs, '; '.join(errs)[:200])
    b.close()
    b, pg, errs = boot(p, {'floatBall': True, 'showOptionPanel': True}, wait_state='attached', before_mock=FLOAT_CHAT, pre=FLOAT_OPTS)
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(300)
    dot_before = pg.evaluate(ball_box)['dot']
    pg.evaluate(CLOSE_CHAT); pg.wait_for_timeout(900)
    dot_home = pg.evaluate(ball_box)['dot']
    pg.mouse.click(*[pg.evaluate(ball_box)[k] for k in ('x', 'y')]); pg.wait_for_timeout(300)
    views = [i['v'] for i in pg.evaluate(subs)]
    check('T20 float form on the home page: no option dot, no option sub-ball', dot_before and not dot_home and 'options' not in views,
          f'dot {dot_before}->{dot_home} subs={views}')
    check('T0 no page errors (home page float run)', not errs, '; '.join(errs)[:200])
    b.close()

    # T21 (V17.8.5): ⚡ 手动更新走数据库 V2 工作台。数据库 1.3 把追平按钮改名为「一键追平还没填的内容」，
    # 旧代码只认「一键追平所选表未填楼层」，点⚡后找不到按钮。另外追平按钮点下去后要等用户在确认框里点确认，
    # 按钮这段时间一直 disabled；旧代码只看数据有没有变，确认框开着超过 4.5 秒就先报「追平完成」并停掉实时刷新。
    FAKE_V2 = r"""() => {
      window.__catch = { clicks: 0, t0: 0 };
      window.__succ = []; window.toastr.success = m => window.__succ.push([Date.now() - window.__catch.t0, m]);
      window.toastr.info = () => {}; window.toastr.warning = () => {};
      window.AutoCardUpdaterV2API = { open: async () => {
        let app = document.getElementById('acu-app-v2');
        if (app) return;
        app = document.createElement('div'); app.id = 'acu-app-v2';
        app.innerHTML = '<button data-page-id="form-fill">填表工作台</button><div class="page"></div>';
        document.body.appendChild(app);
        app.querySelector('[data-page-id]').onclick = () => setTimeout(() => {
          const pgEl = app.querySelector('.page');
          pgEl.innerHTML = '<button class="sel">全选</button><button class="run">执行手动填表</button><button class="cu">一键追平还没填的内容</button>';
          const cu = pgEl.querySelector('.cu');
          cu.onclick = () => {
            window.__catch.clicks++; window.__catch.t0 = Date.now();
            cu.disabled = true; cu.textContent = '正在补齐…';
            const done = () => { cu.disabled = false; cu.textContent = '一键追平还没填的内容'; };
            if (window.__catchMode === 'cancel') { setTimeout(done, 2000); return; }
            // 用户读确认框 6 秒后点确认，随后分两批写入（工作台追平中途不通知前端）
            setTimeout(() => { window.__data.sheet_b.content.push(['4', '火把', '1']); }, 6000);
            setTimeout(() => { window.__data.sheet_b.content.push(['5', '绳子', '1']); done(); }, 7500);
          };
        }, 50);
      } };
    }"""
    for mode in ('confirm', 'cancel'):
        b, pg, errs = boot(p, {'showDashboard': False}, pre=FAKE_V2)
        pg.evaluate(f"() => {{ window.__catchMode = '{mode}'; }}")
        open_tab(pg, '背包')
        pg.evaluate("() => document.querySelector('#acu-btn-manual-update').click()")
        pg.wait_for_timeout(1500)
        clicked = pg.evaluate("() => window.__catch.clicks")
        if mode == 'confirm':
            pg.wait_for_timeout(4700)   # 第 6.2 秒：确认框还开着，数据还没写
            early = pg.evaluate("() => window.__succ.slice()")
            pg.wait_for_timeout(1300)   # 第一批已写入：应已实时刷新
            if not pg.evaluate("() => !!document.querySelector('#acu-data-area.visible')"): open_tab(pg, '背包')
            mid = pg.evaluate("() => document.querySelector('#acu-data-area').textContent.includes('火把')")
            pg.wait_for_timeout(7000)
            late = pg.evaluate("() => window.__succ.slice()")
            if not pg.evaluate("() => !!document.querySelector('#acu-data-area.visible')"): open_tab(pg, '背包')
            final = pg.evaluate("() => document.querySelector('#acu-data-area').textContent.includes('绳子')")
            check('T21 ⚡ finds the renamed catch-up button (DB 1.3+)', clicked == 1, f'clicks={clicked}')
            check('T21 no "catch-up done" while the confirm dialog is still open; live refresh shows the first batch',
                  early == [] and mid, f'early={early} mid={mid}')
            check('T21 catch-up done reported once after writing finishes, data refreshed',
                  len(late) == 1 and late[0][0] > 7500 and final, f'late={late} final={final}')
        else:
            pg.wait_for_timeout(7500)
            succ = pg.evaluate("() => window.__succ.slice()")
            check('T21 cancelled in the confirm dialog: no "catch-up done" toast', clicked == 1 and succ == [], f'clicks={clicked} succ={succ}')
        check(f'T0 no page errors (catch-up {mode} run)', not errs, '; '.join(errs)[:200])
        b.close()

    # T22 (V17.8.5): 一批交互缺陷（代码审查发现，每条在旧代码上都会挂）
    act = "() => document.querySelector('.acu-nav-btn.active')?.getAttribute('data-table') || null"
    enter_sort = "() => { document.querySelector('#acu-btn-settings').click(); document.querySelector('#btn-enter-sort').click(); }"
    # (a) 排序模式里到达的填表通知不能丢：退出后要显示新数据
    b, pg, errs = boot(p, {'showDashboard': False})
    open_tab(pg, '背包')
    pg.evaluate(enter_sort); pg.wait_for_timeout(300)
    pg.evaluate("() => { window.__data.sheet_b.content.push(['4', '火把', '1']); window.__notify(); }"); pg.wait_for_timeout(200)
    pg.evaluate("() => document.querySelector('#acu-btn-cancel-mode').click()"); pg.wait_for_timeout(300)
    open_tab(pg, '背包')
    check('T22 a fill that lands during sort mode shows up after leaving it',
          pg.evaluate("() => document.querySelector('#acu-data-area').textContent.includes('火把')"))
    # (b) 保存排序不能把隐藏的表从顺序里删掉
    pg.evaluate("() => { localStorage.setItem('acu_table_order', JSON.stringify(['背包', '主角信息'])); localStorage.setItem('acu_hidden_tables', JSON.stringify(['主角信息'])); window.dispatchEvent(new StorageEvent('storage', { key: 'acu_hidden_tables' })); window.__notify(); }")
    pg.wait_for_timeout(300)
    pg.evaluate(enter_sort); pg.wait_for_timeout(300)
    pg.evaluate("() => document.querySelector('#acu-btn-save-mode').click()"); pg.wait_for_timeout(300)
    order = pg.evaluate("() => JSON.parse(localStorage.getItem('acu_table_order'))")
    check('T22 saving the tab order keeps hidden tables in it', order == ['背包', '主角信息'], json.dumps(order, ensure_ascii=False))
    check('T0 no page errors (sort-mode run)', not errs, '; '.join(errs)[:200])
    b.close()
    # (c) 搜索后：多选能点、页码栏跟着搜索结果走
    b, pg, errs = boot(p, {'showDashboard': False, 'itemsPerPage': 2})
    open_tab(pg, '背包')
    pages0 = pg.evaluate("() => document.querySelectorAll('#acu-data-area .acu-page-btn[data-page]').length")
    pg.evaluate("() => { const i = document.querySelector('#acu-search-input'); i.style.display = ''; i.value = '盾牌'; i.dispatchEvent(new Event('input', { bubbles: true })); }")
    pg.wait_for_timeout(400)
    pages1 = pg.evaluate("() => document.querySelectorAll('#acu-data-area .acu-page-btn').length")
    pg.evaluate("() => { const i = document.querySelector('#acu-search-input'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); }")
    pg.wait_for_timeout(400)
    pages2 = pg.evaluate("() => document.querySelectorAll('#acu-data-area .acu-page-btn').length")
    check('T22 search rebuilds the page footer (gone for 1 hit, back after clearing)', pages0 > 0 and pages1 == 0 and pages2 == pages0, f'{pages0}->{pages1}->{pages2}')
    pg.evaluate("() => document.querySelector('#acu-btn-multiselect').click()"); pg.wait_for_timeout(200)
    pg.evaluate("() => { const i = document.querySelector('#acu-search-input'); i.style.display = ''; i.value = '长剑'; i.dispatchEvent(new Event('input', { bubbles: true })); }")
    pg.wait_for_timeout(400)
    pg.evaluate("() => document.querySelector('#acu-data-area .acu-data-card .acu-card-body').click()"); pg.wait_for_timeout(200)
    sel = pg.evaluate("() => ({ badge: !!document.querySelector('#acu-data-area .acu-badge-pending'), checked: !!document.querySelector('#acu-data-area .acu-card-checkbox:checked') })")
    check('T22 multi-select works on search results', sel == {'badge': True, 'checked': True}, json.dumps(sel))
    check('T0 no page errors (search run)', not errs, '; '.join(errs)[:200])
    b.close()
    # (d) 隐藏正开着的表：面板收起，不留一个没有导航按钮、点什么都没反应的面板
    b, pg, errs = boot(p, {'showDashboard': False})
    open_tab(pg, '背包')
    pg.evaluate("() => { localStorage.setItem('acu_hidden_tables', JSON.stringify(['背包'])); window.dispatchEvent(new StorageEvent('storage', { key: 'acu_hidden_tables' })); window.__notify(); }")
    pg.wait_for_timeout(300)
    st = pg.evaluate("() => ({ open: !!document.querySelector('#acu-data-area.visible'), active: document.querySelector('.acu-nav-btn.active')?.getAttribute('data-table') || null })")
    check('T22 hiding the open table closes its panel', st == {'open': False, 'active': None}, json.dumps(st, ensure_ascii=False))
    b.close()
    # (e) 没有通知的数据变化（工作台追平等）在切表时被发现：新行要高亮
    b, pg, errs = boot(p, {'showDashboard': False, 'highlightNew': True})
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(200)
    open_tab(pg, '主角信息')
    pg.evaluate("() => { const c = window.__data.sheet_b.content; window.__data.sheet_b = { ...window.__data.sheet_b, content: [...c, ['4', '火把', '1']] }; }")
    open_tab(pg, '背包')
    hl = pg.evaluate("() => [...document.querySelectorAll('#acu-data-area .acu-data-card')].filter(c => c.querySelector('.acu-highlight-changed')).map(c => c.querySelector('.acu-editable-title').textContent)")
    check('T22 silent change found on tab switch: the new row is highlighted', hl == ['火把'], json.dumps(hl, ensure_ascii=False))
    check('T0 no page errors (silent-change run)', not errs, '; '.join(errs)[:200])
    b.close()
    # (f) 数字表名（如「2024」）：标签能正常高亮/收起；(g) 加了新列、老行没补齐：卡片上也有新列
    NUM_NAME = "window.__data.sheet_a.name = '2024'; window.__data.sheet_b.content[0].push('耐久');"
    b, pg, errs = boot(p, {'showDashboard': False}, post_mock=NUM_NAME)
    open_tab(pg, '2024')
    a1 = pg.evaluate(act)
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(300)
    a2 = pg.evaluate(act)
    check('T22 numeric table name stays the active tab across a refresh', a1 == '2024' and a2 == '2024', f'{a1} -> {a2}')
    open_tab(pg, '背包')
    col = pg.evaluate("() => document.querySelector('#acu-data-area').textContent.includes('耐久')")
    check('T22 a column added after the rows were written is shown on the cards', col)
    check('T0 no page errors (name/column run)', not errs, '; '.join(errs)[:200])
    b.close()

    # (h) 仪表盘卡槽绑定了「任务表」，排在前面的「主线任务表」不能抢走（以前只做包含匹配）
    QUESTS = "window.__data.sheet_q1 = { name: '主线任务表', orderNo: 2, content: [['row_id','名称'], ['1','屠龙']] }; window.__data.sheet_q2 = { name: '任务表', orderNo: 3, content: [['row_id','名称'], ['1','采药']] };"
    b, pg, errs = boot(p, {'showDashboard': True, 'dashboardPosition': 'embedded'}, post_mock=QUESTS,
                       before_mock="() => localStorage.setItem('acu_dash_config_v1', JSON.stringify({ slot_6_1: { isEmpty: false, title: '任务', text: '任务表', rule: 'capsule', capCol: 1 } }))")
    txt = dash_text(pg)
    check('T22 dashboard slot bound to 任务表 shows 任务表, not 主线任务表', '采药' in txt and '屠龙' not in txt, txt[:160])
    b.close()

    # T23 (V17.8.6): 第二轮代码审查发现的缺陷（每条在旧代码上都会挂）
    # (a) 批量删除进行中再点一次「保存删除」：数据库每删一行要等近 1 秒，按钮期间没有变化。
    #     旧代码会再起一轮，两轮各按自己记下的行号删，结果删掉了没勾选的「盾牌」。
    SLOW_DELETE = r"""
    window.__data.sheet_b.content = [['row_id','物品','数量'], ['1','药水','2'], ['2','长剑','3'], ['3','盾牌','5'], ['4','弓','1'], ['5','箭','9'], ['6','靴子','1']];
    window.AutoCardUpdaterAPI.deleteRow = async (t, r) => {
      window.__calls.push(['deleteRow', t, r, sheetByName(t).content[r][1]]);
      sheetByName(t).content.splice(r, 1);
      window.__notify();
      await new Promise(res => setTimeout(res, 800));
      return true;
    };
    """
    b, pg, errs = boot(p, {'showDashboard': False}, post_mock=SLOW_DELETE)
    open_tab(pg, '背包')
    pg.evaluate("() => document.querySelector('#acu-btn-multiselect').click()"); pg.wait_for_timeout(200)
    pg.evaluate("""() => { for (const c of document.querySelectorAll('.acu-data-card')) {
        const t = c.querySelector('.acu-editable-title').textContent; if (t === '长剑' || t === '弓') c.querySelector('.acu-card-checkbox').click(); } }""")
    pg.wait_for_timeout(200)
    pg.evaluate("() => document.querySelector('#acu-btn-refresh').click()"); pg.wait_for_timeout(300)
    pg.evaluate("() => { const b = document.querySelector('#acu-btn-refresh'); if (b) b.click(); }")
    pg.wait_for_timeout(3500)
    deleted = pg.evaluate("() => window.__calls.filter(c => c[0] === 'deleteRow').map(c => c[3])")
    left = pg.evaluate("() => window.__data.sheet_b.content.slice(1).map(r => r[1])")
    check('T23 clicking save-deletes again mid-batch does not delete an unselected row',
          sorted(deleted) == sorted(['弓', '长剑']) and left == ['药水', '盾牌', '箭', '靴子'],
          json.dumps({'deleted': deleted, 'left': left}, ensure_ascii=False))
    shown = pg.evaluate("() => [...document.querySelectorAll('#acu-data-area .acu-editable-title')].map(e => e.textContent)")
    check('T23 after the batch the panel shows the remaining rows', shown == ['药水', '盾牌', '箭', '靴子'], json.dumps(shown, ensure_ascii=False))
    check('T0 no page errors (batch-delete run)', not errs, '; '.join(errs)[:200])
    b.close()

    # (b) 输入框里按回车不一定是发送：手机上酒馆默认回车换行，输入法选字的回车也不发送。
    #     旧代码只要按回车就把行动选项藏起来，要等下一次生成结束才回来。
    #     假页面按酒馆的写法补一个挂在 document 上的回车处理：__sendOnEnter 为真才 preventDefault（= 真的发送）。
    OPT_ENTER = r"""
    window.__data.sheet_OptionsNew = { name: '选项', orderNo: 9, content: [['row_id','选项一','选项二'], ['1','去东边','去西边']] };
    window.__stChat = [{ is_user: true, mes: 'hi', send_date: 1 }, { is_user: false, mes: 'hello', send_date: 2 }];
    window.__sendOnEnter = false;
    document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && window.__sendOnEnter) e.preventDefault(); });
    """
    b, pg, errs = boot(p, {'showDashboard': False, 'showOptionPanel': True}, post_mock=OPT_ENTER)
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(300)
    opts = lambda: pg.evaluate("() => document.querySelectorAll('.acu-embedded-options-container .acu-opt-btn').length")
    n0 = opts()
    pg.focus('#send_textarea'); pg.keyboard.type('abc'); pg.keyboard.press('Enter'); pg.wait_for_timeout(300)
    n1 = opts()
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(300)
    n2 = opts()
    check('T23 Enter that only inserts a newline keeps the action options', n0 == 2 and n1 == 2 and n2 == 2, f'{n0}->{n1}->{n2}')
    pg.evaluate("() => { window.__sendOnEnter = true; }")
    pg.focus('#send_textarea'); pg.keyboard.press('Enter'); pg.wait_for_timeout(300)
    n3 = opts()
    check('T23 Enter that sends still hides the action options right away', n3 == 0, f'options={n3}')
    check('T0 no page errors (enter-key run)', not errs, '; '.join(errs)[:200])
    b.close()

    # (c) 浏览器存储满时「被替换的正文」框点开后收不起来（旧代码每次都从存储读回旧状态）
    REP_FULL = "window.__stChat = [{ is_user: true, mes: 'hi' }, { is_user: false, mes: 'hello', extra: { _acu_original_content: '原文原文' } }];"
    b, pg, errs = boot(p, {'showDashboard': False}, post_mock=REP_FULL)
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(300)
    pg.evaluate("() => { Storage.prototype.setItem = function() { throw new DOMException('full', 'QuotaExceededError'); }; }")
    mh = lambda: pg.evaluate("() => { const w = document.querySelector('.acu-rep-content-wrapper'); return w ? w.style.maxHeight : null; }")
    s0 = mh()
    pg.evaluate("() => document.querySelector('.acu-rep-ctrl-bar').click()"); pg.wait_for_timeout(100); s1 = mh()
    pg.evaluate("() => document.querySelector('.acu-rep-ctrl-bar').click()"); pg.wait_for_timeout(100); s2 = mh()
    check('T23 replaced-text box still collapses when storage is full', s0 == '0px' and s1 == '260px' and s2 == '0px', f'{s0}->{s1}->{s2}')
    check('T0 no page errors (rep-box run)', not errs, '; '.join(errs)[:200])
    b.close()

    # (d) 换主题后点弹窗外面关闭设置：嵌入的行动选项框、被替换正文框要跟着换（旧代码只有点「关闭」按钮才重绘）
    THEME_MIX = OPT_ENTER + "window.__stChat[1].extra = { _acu_original_content: '原文原文' };"
    b, pg, errs = boot(p, {'showDashboard': True, 'showOptionPanel': True, 'theme': 'aurora'}, post_mock=THEME_MIX)
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(300)
    pg.evaluate("() => document.querySelector('#acu-btn-settings').click()"); pg.wait_for_timeout(300)
    pg.evaluate("() => { const s = document.querySelector('#cfg-theme'); s.value = 'traceline'; s.dispatchEvent(new Event('change', { bubbles: true })); }"); pg.wait_for_timeout(200)
    pos = pg.evaluate("() => { const r = document.querySelector('.acu-edit-overlay').getBoundingClientRect(); return [r.left + 3, r.top + 3]; }")
    pg.mouse.click(pos[0], pos[1]); pg.wait_for_timeout(400)
    th = pg.evaluate("""() => { const t = (sel) => ((document.querySelector(sel)?.className || '').match(/acu-theme-[a-zA-Z0-9_-]+/g) || []).join(',');
        return { closed: !document.querySelector('.acu-edit-overlay'), wrapper: t('.acu-wrapper'), opts: t('.acu-embedded-options-container'),
                 dash: t('.acu-embedded-dashboard-container'), rep: t('.acu-embedded-replaced-container') }; }""")
    want = 'acu-theme-traceline'
    check('T23 closing settings by clicking outside applies the new theme to every embedded block',
          th == {'closed': True, 'wrapper': want, 'opts': want, 'dash': want, 'rep': want}, json.dumps(th, ensure_ascii=False))
    check('T0 no page errors (theme run)', not errs, '; '.join(errs)[:200])
    b.close()

    # T24 (V17.8.7): 漏填提醒。假数据库补上 1.4.2 起才有的 isTableFillInProgress，以及 getTableHistoryContext /
    # getUpdateConfigParams；聊天里第 2 楼带一条「主角信息、背包都填过」的 V2 记录，后面又来了两楼 AI。
    OVERDUE_DB = r"""
window.__busy = false;
Object.assign(window.AutoCardUpdaterAPI, {
  isTableFillInProgress: () => window.__busy,
  getTableHistoryContext: () => ({ version: 1, chatId: window.__chat, characterId: 0, groupId: null, isolationKey: '' }),
  getUpdateConfigParams: () => ({ autoUpdateThreshold: 3, autoUpdateFrequency: 1, updateBatchSize: 2, autoUpdateTokenThreshold: 0 }),
});
window.__filled = (keys) => ({ is_user: false, mes: 'a', TavernDB_ACU_IsolatedData: { '': { storageFrame: { version: 2,
  logEntries: [{ source: 'auto_fill', filledSheetKeys: keys, changedSheetKeys: keys }] } } } });
window.__data.sheet_b.updateConfig = { updateFrequency: 3 };
const __ctx0 = window.SillyTavern.getContext;
window.SillyTavern.getContext = () => { const c = __ctx0(); Object.assign(c.eventTypes, { GENERATION_STARTED: 'generation_started',
  GENERATION_ENDED: 'generation_ended', MESSAGE_RECEIVED: 'message_received' }); return c; };
window.__emit = (e, ...a) => (listeners[e] || []).forEach(f => f(...a));
window.__infos = [];
window.toastr.info = (m) => window.__infos.push(String(m));
window.__stChat = [{ is_user: false, mes: 'greeting' }, { is_user: true, mes: 'u' }, window.__filled(['sheet_a', 'sheet_b']),
                   { is_user: true, mes: 'u' }, { is_user: false, mes: 'a' }, { is_user: true, mes: 'u' }, { is_user: false, mes: 'a' }];
"""
    hint = """() => { const b = document.querySelector('#acu-btn-manual-update'); const cs = getComputedStyle(b);
        return { on: b.classList.contains('acu-overdue-breath'), title: b.title, anim: cs.animationName,
                 ring: getComputedStyle(b, '::after').content !== 'none' }; }"""
    b, pg, errs = boot(p, post_mock=OVERDUE_DB)
    early = pg.evaluate(hint)
    pg.wait_for_timeout(3000)
    h = pg.evaluate(hint)
    check('T24 overdue table makes the ⚡ button breathe shortly after load (not instantly)',
          not early['on'] and h['on'] and h['anim'] == 'acuOverdueScale' and h['ring'], json.dumps([early, h], ensure_ascii=False))
    check('T24 tooltip names the overdue table only (背包 fills every 3 floors, has 2)',
          '主角信息' in h['title'] and '攒了 2 层' in h['title'] and '背包' not in h['title'], h['title'])
    open_tab(pg, '背包')
    check('T24 hint survives a re-render that rebuilds the nav bar', pg.evaluate(hint)['on'])
    # 数据库开始填表：通知一来就停；填表结束但没填上（失败）：几秒后自己再亮
    pg.evaluate("() => { window.__busy = true; window.__notify(); }"); pg.wait_for_timeout(1200)
    busy = pg.evaluate(hint)
    pg.evaluate("() => { window.__busy = false; }"); pg.wait_for_timeout(4600)
    after_fail = pg.evaluate(hint)
    check('T24 no hint while the database reports a fill in progress; comes back by itself if the fill left the gap',
          not busy['on'] and busy['title'] == '立即手动更新' and after_fail['on'], json.dumps([busy, after_fail], ensure_ascii=False))
    # 填上了：最新一楼带了填表记录，数据库发通知
    pg.evaluate("() => { window.__stChat[6] = window.__filled(['sheet_a']); window.__notify(); }"); pg.wait_for_timeout(1200)
    done = pg.evaluate(hint)
    check('T24 hint clears once the latest floor carries a fill record', not done['on'] and done['title'] == '立即手动更新', json.dumps(done, ensure_ascii=False))
    # 又来两楼没填：背包也攒够 3 层（第 3、4 楼 + 这一楼）……先只来一楼
    pg.evaluate("() => { window.__stChat.push({ is_user: true, mes: 'u' }, { is_user: false, mes: 'a' }); window.__notify(); }"); pg.wait_for_timeout(1200)
    again = pg.evaluate(hint)
    check('T24 a new unfilled floor lights it up again, now with both tables', again['on'] and '主角信息' in again['title'] and '背包' in again['title'], again['title'])
    # 数据库发「填表开始」（1.4.2 起自动填表也发）：立刻停；这一轮没填上，稳定轮询结束后自己再亮
    pg.evaluate("() => window.__fillStart()"); pg.wait_for_timeout(200)
    fs_off = pg.evaluate(hint)
    pg.wait_for_timeout(12500)
    fs_back = pg.evaluate(hint)
    check('T24 fill-start stops the breathing at once; it returns after the fill poll settles with the gap still there',
          not fs_off['on'] and fs_back['on'], json.dumps([fs_off['on'], fs_back['on']]))
    # 酒馆开始生成回复：立刻停。流式输出时新楼已经进了 chat、数据库中途还发了通知，也不能把它当成漏填亮起来
    pg.evaluate("() => window.__emit('generation_started', 'normal', {}, false)"); pg.wait_for_timeout(300)
    gen_off = pg.evaluate(hint)
    pg.evaluate("() => { window.__stChat.push({ is_user: true, mes: 'u' }, { is_user: false, mes: 'streaming…' }); window.__notify(); }"); pg.wait_for_timeout(1500)
    gen_mid = pg.evaluate(hint)
    pg.evaluate("() => { window.__emit('message_received', window.__stChat.length - 1); window.__emit('generation_ended', window.__stChat.length - 1); }"); pg.wait_for_timeout(2200)
    gen_done = pg.evaluate(hint)
    check('T24 no hint while the host is generating (even with the streaming floor already in chat); back once it ends unfilled',
          not gen_off['on'] and not gen_mid['on'] and gen_done['on'] and '攒了 2 层' in gen_done['title'], json.dumps([gen_off['on'], gen_mid['on'], gen_done['title']], ensure_ascii=False))
    # 点 ⚡：先弹一句是哪几张表（手机上没有悬停），立刻停
    pg.evaluate("() => { window.__infos.length = 0; document.querySelector('#acu-btn-manual-update').click(); }"); pg.wait_for_timeout(200)
    said = pg.evaluate("() => window.__infos.filter(m => m.includes('漏填'))")
    check('T24 tapping the breathing ⚡ says which tables are overdue', len(said) == 1 and '主角信息' in said[0] and '背包' in said[0], json.dumps(said, ensure_ascii=False))
    clicked = pg.evaluate(hint)
    pg.wait_for_timeout(3400)
    relit = pg.evaluate(hint)
    check('T24 clicking ⚡ stops the breathing at once; it resumes if nothing was caught up', not clicked['on'] and relit['on'], json.dumps([clicked['on'], relit['on']]))
    # 设置里关掉
    pg.evaluate("() => document.querySelector('#acu-btn-settings').click()"); pg.wait_for_timeout(300)
    row = pg.evaluate("() => { const c = document.querySelector('#cfg-overdue-hint'); return c ? c.checked : null; }")
    pg.evaluate("() => document.querySelector('#cfg-overdue-hint').click()"); pg.wait_for_timeout(300)
    off = pg.evaluate(hint)
    pg.evaluate("() => document.querySelector('#cfg-overdue-hint').click()"); pg.wait_for_timeout(300)
    on_again = pg.evaluate(hint)
    check('T24 settings switch (on by default) turns the hint off and back on', row is True and not off['on'] and on_again['on'], f'checked={row} off={off["on"]} on={on_again["on"]}')
    # 切到别的聊天：先停；新聊天没有漏填就一直不亮
    pg.evaluate("() => { window.__stChat = [{ is_user: false, mes: 'greeting' }]; window.__switchChat('B'); }"); pg.wait_for_timeout(300)
    sw = pg.evaluate(hint)
    pg.wait_for_timeout(2000)
    sw2 = pg.evaluate(hint)
    check('T24 switching to a chat with only a greeting: hint goes away and stays away', not sw['on'] and not sw2['on'], json.dumps([sw['on'], sw2['on']]))
    check('T0 no page errors (overdue hint run)', not errs, '; '.join(errs)[:200])
    b.close()
    # 数据库没有 isTableFillInProgress（1.4.2 之前）：不提醒
    b, pg, errs = boot(p, post_mock=OVERDUE_DB + "delete window.AutoCardUpdaterAPI.isTableFillInProgress;")
    pg.wait_for_timeout(3200)
    old = pg.evaluate(hint)
    check('T24 older database without isTableFillInProgress: never hints', not old['on'] and old['title'] == '立即手动更新', json.dumps(old, ensure_ascii=False))
    check('T0 no page errors (overdue hint, old db run)', not errs, '; '.join(errs)[:200])
    b.close()
    # 悬浮球形态：⚡ 在收起的窗口里，类照样加上（打开表格窗口就能看到）
    b, pg, errs = boot(p, {'floatBall': True}, wait_state='attached', post_mock=OVERDUE_DB)
    pg.wait_for_timeout(3200)
    fl = pg.evaluate(hint)
    check('T24 float-ball form: the ⚡ inside the (closed) window still gets the hint', fl['on'], json.dumps(fl, ensure_ascii=False))
    fball = "() => { const b = document.getElementById('acu-float-ball'); return { on: b.classList.contains('acu-float-overdue'), title: b.title, ring: getComputedStyle(b, '::before').animationName }; }"
    b0 = pg.evaluate(fball)
    bb = pg.evaluate("() => { const r = document.getElementById('acu-float-ball').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; }")
    pg.mouse.click(bb[0], bb[1]); pg.wait_for_timeout(300)
    b1 = pg.evaluate(fball)
    pg.mouse.click(bb[0], bb[1]); pg.wait_for_timeout(300)
    b2 = pg.evaluate(fball)
    check('T24 float-ball form: the main ball breathes while collapsed, not while expanded (×), and again after collapsing',
          b0['on'] and b0['ring'] == 'acuOverdueSheen' and '主角信息' in b0['title'] and not b1['on'] and b1['title'] == '收起' and b2['on'],
          json.dumps([b0, b1, b2], ensure_ascii=False))
    pg.evaluate("() => { window.__stChat[6] = window.__filled(['sheet_a']); window.__notify(); }"); pg.wait_for_timeout(1200)
    b3 = pg.evaluate(fball)
    check('T24 float-ball form: the ball stops once the gap is filled', not b3['on'] and b3['title'] == '数据库前端', json.dumps(b3, ensure_ascii=False))
    check('T0 no page errors (overdue hint, float run)', not errs, '; '.join(errs)[:200])
    b.close()

    # T25 (V17.8.8)
    # (a) 回复太短：数据库自动填表会跳过「最后一楼不到最小回复长度」的批（默认 500 字符）。旧代码每来一条短回复 ⚡ 都亮。
    #     假数据库按真实默认值给出门槛 500、每批 2 楼；第 2 楼填过，后面来了一条 120 字的回复。
    SHORT_DB = OVERDUE_DB + r"""
    window.AutoCardUpdaterAPI.getUpdateConfigParams = () => ({ autoUpdateThreshold: 3, autoUpdateFrequency: 1, updateBatchSize: 2, autoUpdateTokenThreshold: 500 });
    const __long = 'x'.repeat(600), __short = 'x'.repeat(120);
    const __f = window.__filled(['sheet_a', 'sheet_b']); __f.mes = __long;
    window.__stChat = [{ is_user: false, mes: __long }, { is_user: true, mes: 'u' }, __f, { is_user: true, mes: 'u' }, { is_user: false, mes: __short }];
    """
    b, pg, errs = boot(p, post_mock=SHORT_DB)
    pg.wait_for_timeout(3200)
    s0 = pg.evaluate(hint)
    check('T25 a reply shorter than the database\'s minimum length is not reported as a missed fill', not s0['on'] and s0['title'] == '立即手动更新', json.dumps(s0, ensure_ascii=False))
    # 再来一条够长的回复，数据库没填上（比如 API 报错）：这才是漏填
    pg.evaluate("() => { window.__stChat.push({ is_user: true, mes: 'u' }, { is_user: false, mes: 'x'.repeat(600) }); window.__emit('message_received', 6); }")
    pg.wait_for_timeout(2200)
    s1 = pg.evaluate(hint)
    check('T25 a long reply left unfilled still lights the ⚡', s1['on'] and '主角信息 攒了 2 层' in s1['title'], json.dumps(s1, ensure_ascii=False))
    check('T0 no page errors (short reply run)', not errs, '; '.join(errs)[:200])
    b.close()

    # (b) 点了发送，酒馆却没去生成（斜杠命令 / 没连上 API）：酒馆发「开始生成」但不发「生成结束」，也没有新楼层。
    #     旧代码里行动选项一直藏到下一次生成结束。假页面补上酒馆的发送按钮和停止按钮。
    SEND_DOM = OPT_ENTER + r"""
    document.body.insertAdjacentHTML('beforeend', '<div id="send_but">send</div><div id="mes_stop" style="display:none">stop</div>');
    const __ctx1 = window.SillyTavern.getContext;
    window.SillyTavern.getContext = () => { const c = __ctx1(); Object.assign(c.eventTypes, { GENERATION_STARTED: 'generation_started', GENERATION_ENDED: 'generation_ended' }); return c; };
    window.__emit = (e, ...a) => (listeners[e] || []).forEach(f => f(...a));
    """
    b, pg, errs = boot(p, {'showDashboard': False, 'showOptionPanel': True}, post_mock=SEND_DOM)
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(300)
    opts = lambda: pg.evaluate("() => document.querySelectorAll('.acu-embedded-options-container .acu-opt-btn').length")
    n0 = opts()
    pg.evaluate("() => { document.getElementById('send_textarea').value = '/echo hi'; document.getElementById('send_but').click(); window.__emit('generation_started', 'normal', {}, false); document.getElementById('send_textarea').value = ''; }")
    pg.wait_for_timeout(300); n1 = opts()
    pg.wait_for_timeout(2500); n2 = opts()
    pg.wait_for_timeout(2200); n3 = opts()
    check('T25 a send that never generates (slash command): options hide, then come back after about 4s', n0 == 2 and n1 == 0 and n2 == 0 and n3 == 2, f'{n0}->{n1}->{n2}->{n3}')
    # 真在生成（停止按钮亮着）：一直藏着，直到生成结束
    pg.evaluate("() => { document.getElementById('send_but').click(); window.__emit('generation_started', 'normal', {}, false); document.getElementById('mes_stop').style.display = 'flex'; }")
    pg.wait_for_timeout(5200); g1 = opts()
    pg.evaluate("() => { document.getElementById('mes_stop').style.display = 'none'; window.__emit('generation_ended'); }")
    pg.wait_for_timeout(300); g2 = opts()
    check('T25 while the tavern is really generating (stop button shown) the options stay hidden', g1 == 0 and g2 == 2, f'{g1}->{g2}')
    check('T0 no page errors (send watchdog run)', not errs, '; '.join(errs)[:200])
    b.close()
    # 悬浮球形态：选项在「行动选项」小球里，藏起和放回都要跟上（主球的小红点、小球列）
    b, pg, errs = boot(p, {'showDashboard': False, 'showOptionPanel': True, 'floatBall': True}, wait_state='attached', post_mock=SEND_DOM)
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(300)
    fopt = lambda: pg.evaluate("() => ({ win: !!document.getElementById('acu-float-options'), dot: document.getElementById('acu-float-ball').classList.contains('acu-float-has-dot'), sub: !!document.querySelector('#acu-float-menu .acu-float-sub[data-view=\"options\"]') })")
    f0 = fopt()
    pg.evaluate("() => { document.getElementById('send_but').click(); window.__emit('generation_started', 'normal', {}, false); }")
    pg.wait_for_timeout(300); f1 = fopt()
    pg.wait_for_timeout(4500); f2 = fopt()
    yes, no = {'win': True, 'dot': True, 'sub': True}, {'win': False, 'dot': False, 'sub': False}
    check('T25 float-ball form: the options ball goes away on send and comes back when nothing was generated', f0 == yes and f1 == no and f2 == yes, json.dumps([f0, f1, f2]))
    check('T0 no page errors (send watchdog, float run)', not errs, '; '.join(errs)[:200])
    b.close()

    # (c) 选项表存在但一个选项都没有：旧代码每个楼层事件都整体重绘一遍前端
    EMPTY_OPTS = SEND_DOM + r"""
    window.__data.sheet_OptionsNew.content = [window.__data.sheet_OptionsNew.content[0]];
    const __ctx2 = window.SillyTavern.getContext;
    window.SillyTavern.getContext = () => { const c = __ctx2(); Object.assign(c.eventTypes, { MESSAGE_SWIPED: 'message_swiped' }); return c; };
    """
    b, pg, errs = boot(p, {'showDashboard': False, 'showOptionPanel': True}, post_mock=EMPTY_OPTS)
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(300)
    pg.evaluate("() => { window.__n = 0; new MutationObserver(m => m.forEach(r => r.addedNodes.forEach(n => { if (n.classList && n.classList.contains('acu-wrapper')) window.__n++; }))).observe(document.body, { childList: true, subtree: true }); }")
    for _ in range(4):
        pg.evaluate("() => window.__emit('message_swiped', 1)"); pg.wait_for_timeout(120)
    rebuilt = pg.evaluate("() => window.__n")
    # 选项填进来之后照常显示
    pg.evaluate("() => { const d = JSON.parse(JSON.stringify(window.__data)); d.sheet_OptionsNew.content.push(['1', '去东边', '去西边']); window.__data = d; window.__notify(); }")
    pg.wait_for_timeout(300)
    check('T25 an options table with no options does not make every floor event rebuild the frontend', rebuilt == 0 and opts() == 2, f'rebuilds={rebuilt} options_after_fill={opts()}')
    check('T0 no page errors (empty options run)', not errs, '; '.join(errs)[:200])
    b.close()

    # (d) 仪表盘卡槽的「绑定表格」里不该列出选项表（选了只会显示「未找到表格」）
    b, pg, errs = boot(p, {'showOptionPanel': True}, post_mock=OPT_ENTER)
    pg.evaluate("() => window.__notify()"); pg.wait_for_timeout(300)
    pg.evaluate("() => { const b = document.querySelector('.acu-dash-ctrl-bar'); const w = document.querySelector('.acu-dash-content-wrapper'); if (b && w && getComputedStyle(w).opacity === '0') b.click(); }"); pg.wait_for_timeout(300)
    pg.evaluate("() => document.querySelector('#acu-btn-dash-edit-emb').click()"); pg.wait_for_timeout(300)
    pg.evaluate("() => document.querySelector('.acu-slot-setting-btn').click()"); pg.wait_for_timeout(300)
    choices = pg.evaluate("() => [...document.querySelectorAll('#slot-table option')].map(o => o.value)")
    check('T25 dashboard slot settings do not offer the options table', choices == ['', '主角信息', '背包'], json.dumps(choices, ensure_ascii=False))
    check('T0 no page errors (slot settings run)', not errs, '; '.join(errs)[:200])
    b.close()

    # (e) 浏览器存储满时，展开的嵌入式仪表盘来一条新回复又自己收起（新回复会新建容器，旧代码从存储读回旧状态）
    b, pg, errs = boot(p, {'showDashboard': True})
    pg.evaluate("() => { Storage.prototype.setItem = function() { throw new DOMException('full', 'QuotaExceededError'); }; }")
    dh = lambda: pg.evaluate("() => { const w = document.querySelector('.acu-embedded-dashboard-container .acu-dash-content-wrapper'); return w ? getComputedStyle(w).opacity : null; }")
    d0 = dh()
    pg.evaluate("() => document.querySelector('.acu-dash-ctrl-bar').click()"); pg.wait_for_timeout(500); d1 = dh()
    pg.evaluate("""() => { const chat = document.getElementById('chat'); const w = chat.querySelector(':scope > .acu-wrapper');
        const add = (id, user) => { const d = document.createElement('div'); d.className = 'mes'; d.setAttribute('mesid', id); d.setAttribute('is_user', String(user));
            d.innerHTML = '<div class="mes_block"><span class="name_text">' + (user ? 'User' : 'Bot') + '</span><div class="mes_text">m</div></div>'; chat.insertBefore(d, w); };
        add(2, true); add(3, false); window.__notify(); }""")
    pg.wait_for_timeout(600)
    where = pg.evaluate("() => document.querySelector('.acu-embedded-dashboard-container')?.closest('.mes')?.getAttribute('mesid')")
    d2 = dh()
    check('T25 embedded dashboard stays expanded on the next reply when storage is full', d0 == '0' and d1 == '1' and where == '3' and d2 == '1', f'{d0}->{d1}->(mes {where}) {d2}')
    check('T0 no page errors (dashboard collapse run)', not errs, '; '.join(errs)[:200])
    b.close()

    # T26 (V17.8.9): 用户转来的反馈「只要一批量删就没反应。一个一个删可以，两个就不行了」，照对方的操作回放：
    #     不进多选，点两张卡片的单元格 → 菜单里「删除整行」（卡片盖上「待删除」），再点一次导航栏的保存键。
    #     旧代码在多于一行时先弹「正在删除 N 行」，选项对象写在了标题位上，真酒馆的 toastr 在这一行抛错，
    #     后面一行都不删；只标一行时不弹这句，所以单删正常。假 toastr 现在照真酒馆的脾气抛错（见文件开头）。
    b, pg, errs = boot(p, {'showDashboard': False}, post_mock=SLOW_DELETE)
    pg.evaluate("() => { window.__info = []; window.__succ = []; window.toastr.info = m => window.__info.push(m); window.toastr.success = m => window.__succ.push(m); }")
    open_tab(pg, '背包')
    def mark(pg, title):
        pg.evaluate("""t => { const c = [...document.querySelectorAll('#acu-data-area .acu-data-card')].find(c => c.querySelector('.acu-editable-title').textContent === t);
            c.querySelector('.acu-cell').click(); }""", title)
        pg.wait_for_timeout(150)
        pg.evaluate("() => document.querySelector('.acu-cell-menu #act-delete').click()"); pg.wait_for_timeout(150)
    mark(pg, '长剑'); mark(pg, '箭')
    st0 = pg.evaluate("() => ({ badges: document.querySelectorAll('#acu-data-area .acu-badge-pending').length, save: document.querySelector('#acu-btn-refresh').classList.contains('acu-btn-save-mode') })")
    pg.evaluate("() => document.querySelector('#acu-btn-refresh').click()")
    pg.wait_for_timeout(900)
    mid = pg.evaluate("() => { const b = document.querySelector('#acu-btn-refresh'); return { spin: !!b.querySelector('.fa-spinner'), title: b.title }; }")
    pg.wait_for_timeout(1700)
    st1 = pg.evaluate("""() => ({ deleted: window.__calls.filter(c => c[0] === 'deleteRow').map(c => c[3]), left: window.__data.sheet_b.content.slice(1).map(r => r[1]),
        shown: [...document.querySelectorAll('#acu-data-area .acu-editable-title')].map(e => e.textContent), info: window.__info, succ: window.__succ,
        save: document.querySelector('#acu-btn-refresh').classList.contains('acu-btn-save-mode'), misuse: window.__toastMisuse || [] })""")
    check('T26 two rows marked from the cell menu: both carry the pending stamp and the nav button turns into save',
          st0['badges'] == 2 and st0['save'], json.dumps(st0))
    check('T26 one tap on save deletes exactly the two marked rows (the report: nothing happened with more than one row)',
          sorted(st1['deleted']) == sorted(['长剑', '箭']) and st1['left'] == ['药水', '盾牌', '弓', '靴子'] and st1['shown'] == st1['left'] and not st1['save'],
          json.dumps(st1, ensure_ascii=False))
    check('T26 the batch says it is working and then that it is done',
          any('正在删除 2 行' in m for m in st1['info']) and st1['succ'] == ['删除成功'] and not st1['misuse'], json.dumps([st1['info'], st1['succ'], st1['misuse']], ensure_ascii=False))
    after = pg.evaluate("() => { const b = document.querySelector('#acu-btn-refresh'); return { spin: !!b.querySelector('.fa-spinner'), title: b.title }; }")
    check('T26 while the batch runs the save button shows a spinner; afterwards it is the refresh button again',
          mid['spin'] and '正在删除' in mid['title'] and not after['spin'] and after['title'] == '刷新数据', json.dumps([mid, after], ensure_ascii=False))
    # 单删本来就是好的：确认没被改坏，也确认它不弹「正在删除 N 行」
    pg.evaluate("() => { window.__info = []; window.__succ = []; }")
    mark(pg, '弓')
    pg.evaluate("() => document.querySelector('#acu-btn-refresh').click()")
    pg.wait_for_timeout(1400)
    st2 = pg.evaluate("() => ({ left: window.__data.sheet_b.content.slice(1).map(r => r[1]), info: window.__info, succ: window.__succ })")
    check('T26 deleting a single row still works and shows no batch notice', st2['left'] == ['药水', '盾牌', '靴子'] and st2['info'] == [] and st2['succ'] == ['删除成功'], json.dumps(st2, ensure_ascii=False))
    check('T0 no page errors (cell-menu batch delete run)', not errs, '; '.join(errs)[:200])
    b.close()

    # T27 (V17.8.10): 备份与同步（用户建议：自建云酒馆，换设备后前端设置不同步；做法源自 弦九 的「可视化DLC · 配置导出与导入」）。
    #     假酒馆补上 extensionSettings / saveSettingsDebounced，以及 /api/settings/get；window.__server 是「服务器上的 settings.json」。
    #     每次 boot 是一个全新的浏览器 = 一台新设备。
    def tavern(server_ext='{}', loaded_ext=None):
        return """() => {
            window.__server = %s; const ext = %s; window.__ext = ext; window.__saves = 0; window.__say = [];
            const old = window.SillyTavern.getContext;
            window.SillyTavern.getContext = () => ({ ...old(), extensionSettings: ext, getRequestHeaders: () => ({ 'X-CSRF-Token': 't' }),
                saveSettingsDebounced: () => { window.__saves++; window.__server = JSON.parse(JSON.stringify(ext)); } });
            window.fetch = async (url) => { if (url !== '/api/settings/get') throw new Error('unexpected ' + url);
                return { ok: true, json: async () => ({ settings: JSON.stringify({ extension_settings: window.__server }) }) }; };
            for (const k of ['info', 'success', 'warning', 'error']) window.toastr[k] = m => window.__say.push(m);
        }""" % (server_ext, loaded_ext if loaded_ext is not None else server_ext)
    def open_backup(pg):
        pg.evaluate("() => document.querySelector('#acu-btn-settings').click()"); pg.wait_for_timeout(250)
        pg.evaluate("() => document.querySelector('[data-target=\"sec-backup\"]').click()"); pg.wait_for_timeout(300)
    ui = "() => JSON.parse(localStorage.getItem('acu_ui_config_v18') || 'null')"
    theme = "() => (document.querySelector('.acu-wrapper')?.className.match(/acu-theme-([a-z-]+)/) || [])[1]"
    backup_state = """() => { const s = document.querySelector('.acu-edit-overlay #sec-backup'); return { shown: !!s && getComputedStyle(s).display !== 'none', on: !!document.querySelector('#cfg-sync')?.checked,
        pull: !!document.querySelector('#btn-sync-pull'), restore: !!document.querySelector('#btn-sync-restore'), dialogs: document.querySelectorAll('.acu-edit-overlay').length, theme: document.querySelector('#cfg-theme')?.value }; }"""

    # (a) 电脑打开开关，改设置自动存
    b, pg, errs = boot(p, {'theme': 'sakura', 'showDashboard': False}, pre=tavern())
    open_backup(pg)
    pg.evaluate("() => document.querySelector('#cfg-sync').click()"); pg.wait_for_timeout(400)
    st = pg.evaluate(backup_state); n1 = pg.evaluate("() => window.__saves")
    pg.evaluate("() => { const s = document.querySelector('#cfg-theme'); s.value = 'forest'; jQuery(s).trigger('change'); document.querySelector('.acu-step-btn.plus[data-key=\"fontSize\"]').click(); }")
    pg.wait_for_timeout(1100)
    srv = pg.evaluate("() => window.__server"); rec = srv.get('st_acu_visualizer_settings') or {}
    check('T27 switch on: stored in the tavern settings, dialog reopens on the same section with the switch on',
          st['shown'] and st['on'] and st['pull'] and not st['restore'] and st['dialogs'] == 1 and n1 == 1, json.dumps([st, n1]))
    check('T27 later changes are saved by themselves, once for a burst', pg.evaluate("() => window.__saves") == 2 and rec.get('storage', {}).get('acu_ui_config_v18', {}).get('theme') == 'forest'
          and rec['storage']['acu_ui_config_v18'].get('fontSize') == 14, json.dumps(rec.get('storage', {}).get('acu_ui_config_v18')))
    check('T0 no page errors (sync: first device)', not errs, '; '.join(errs)[:200])
    b.close()
    SERVER = json.dumps(srv, ensure_ascii=False)

    # (b) 手机（全新的浏览器，设置不一样）打开同一个酒馆：第一眼就是电脑那一份；可以换回来
    b, pg, errs = boot(p, {'theme': 'modern', 'floatBall': True, 'showDashboard': False}, pre=tavern(SERVER), viewport={'width': 390, 'height': 844})
    got = [pg.evaluate(theme), pg.evaluate("() => !!document.getElementById('acu-float-ball')"), pg.evaluate("() => window.__saves"), pg.evaluate("() => window.__say.join('|')")]
    check('T27 another device opens the tavern: same settings from the first render, nothing written back', got[0] == 'forest' and got[1] is False and got[2] == 0 and '换回' in got[3], json.dumps(got, ensure_ascii=False))
    open_backup(pg); st = pg.evaluate(backup_state)
    over = pg.evaluate("() => { const c = document.querySelector('.acu-edit-overlay .acu-settings-content'); return c.scrollWidth > c.clientWidth + 1; }")
    check('T27 phone: switch shows on, "换回" offered, section fits the width', st['on'] and st['restore'] and not over, json.dumps([st, over]))
    pg.evaluate("() => document.querySelector('#btn-sync-restore').click()"); pg.wait_for_timeout(1200)
    st = pg.evaluate(backup_state)
    check('T27 restore brings back this device\'s own settings (including the floating ball) and says others follow',
          st['theme'] == 'modern' and pg.evaluate("() => !!document.getElementById('acu-float-ball')") and not st['restore']
          and '别的设备也会跟着变' in pg.evaluate("() => window.__say.join('|')") and pg.evaluate("() => window.__server.st_acu_visualizer_settings.storage.acu_ui_config_v18.theme") == 'modern', json.dumps(st))
    check('T0 no page errors (sync: second device)', not errs, '; '.join(errs)[:200])
    b.close()

    # (c) 页面早就开着（内存里还不知道别的设备开过）：这时去打开开关，用酒馆里那份，不能拿本机的盖掉
    b, pg, errs = boot(p, {'theme': 'modern', 'showDashboard': False}, pre=tavern(SERVER, '{}'))
    open_backup(pg)
    pg.evaluate("() => document.querySelector('#cfg-sync').click()"); pg.wait_for_timeout(500)
    st = pg.evaluate(backup_state)
    check('T27 switching on from a stale page adopts what another device already saved', st['on'] and st['theme'] == 'forest' and st['restore'] and pg.evaluate("() => window.__saves") == 0, json.dumps(st))
    # 电脑又改了，手机这页一直没刷新：点「现在就从酒馆取最新的」
    pg.evaluate("() => { const r = window.__server.st_acu_visualizer_settings; r.at += 1000; r.storage.acu_ui_config_v18.theme = 'dark'; document.querySelector('#btn-sync-pull').click(); }"); pg.wait_for_timeout(500)
    st = pg.evaluate(backup_state)
    check('T27 "取最新的" picks up the change without reloading', st['theme'] == 'dark' and pg.evaluate(theme) == 'dark', json.dumps(st))
    # 服务器上的被旧页面盖回去了：再点一次应当把本机更新的那份补存
    pg.evaluate("() => { window.__server = {}; document.querySelector('#btn-sync-pull').click(); }"); pg.wait_for_timeout(400)
    check('T27 record wiped on the server: the same button puts it back', pg.evaluate("() => window.__server.st_acu_visualizer_settings?.storage.acu_ui_config_v18.theme") == 'dark')
    pg.evaluate("() => document.querySelector('#cfg-sync').click()"); pg.wait_for_timeout(400)
    st = pg.evaluate(backup_state); s0 = pg.evaluate("() => window.__saves")
    pg.evaluate("() => { const s = document.querySelector('#cfg-theme'); s.value = 'sky'; jQuery(s).trigger('change'); }"); pg.wait_for_timeout(1100)
    check('T27 switched off: changes stay on this device', not st['on'] and pg.evaluate("() => window.__server.st_acu_visualizer_settings.on") is False and pg.evaluate("() => window.__saves") == s0 and pg.evaluate(ui)['theme'] == 'sky', json.dumps(st))
    check('T0 no page errors (sync: stale page)', not errs, '; '.join(errs)[:200])
    b.close()

    # (d) 导出文件：开着的表格不会被这次点击收起来；(e) 导入文件 / 粘贴导入
    b, pg, errs = boot(p, {'theme': 'sakura', 'floatBall': False, 'showDashboard': False, 'allowTableEdit': False}, pre=tavern())
    open_tab(pg, '背包'); open_backup(pg)
    with pg.expect_download() as dl: pg.click('#btn-cfg-export')
    exported = open(dl.value.path(), encoding='utf-8').read(); data = json.loads(exported)
    check('T27 export downloads a json in the DLC format and leaves the open table alone', data['format'] == 'st-acu-visualizer-config' and data['storage']['acu_ui_config_v18']['theme'] == 'sakura'
          and dl.value.suggested_filename.endswith('.json') and pg.evaluate("() => !!document.querySelector('#acu-data-area.visible')"), dl.value.suggested_filename)
    data['storage']['acu_ui_config_v18'].update({'floatBall': True, 'allowTableEdit': True, 'fontSize': 17,
        'highlightColor': '#"><img src=x onerror="window.__pwned=1">', 'titleColor': '#"><img src=x onerror="window.__pwned=1">'})
    data['storage']['acu_table_heights'] = {'背包': '300px"><img src=x onerror="window.__pwned=1">'}
    pg.set_input_files('#cfg-file-input', files=[{'name': 'x.json', 'mimeType': 'application/json', 'buffer': json.dumps(data, ensure_ascii=False).encode('utf-8')}])
    pg.wait_for_timeout(700)
    st = pg.evaluate(backup_state); cfg = pg.evaluate(ui)
    check('T27 import file: applies at once, dialog shows the new values, edit switch stays off and says so',
          st['shown'] and st['dialogs'] == 1 and pg.evaluate("() => !!document.getElementById('acu-float-ball')") and pg.evaluate("() => document.querySelector('#val-fontSize').textContent") == '17'
          and cfg['allowTableEdit'] is False and '没有跟着打开' in pg.evaluate("() => window.__say.join('|')"), json.dumps([st, cfg.get('fontSize')]))
    check('T27 a doctored file cannot smuggle markup into the page', pg.evaluate("() => window.__pwned") is None and 'highlightColor' not in cfg and pg.evaluate("() => localStorage.getItem('acu_table_heights')") == '{}', json.dumps(cfg.get('highlightColor')))
    pg.evaluate("() => document.querySelector('#btn-cfg-paste').click()"); pg.wait_for_timeout(100)
    pg.fill('#cfg-paste-input', 'not json'); pg.click('#btn-cfg-paste-apply'); pg.wait_for_timeout(200)
    kept = pg.evaluate("() => document.querySelector('#cfg-paste-input').value")
    pg.fill('#cfg-paste-input', exported); pg.click('#btn-cfg-paste-apply'); pg.wait_for_timeout(500)
    st = pg.evaluate(backup_state)
    check('T27 paste: bad text is refused and kept; good text goes back to the default form (ball removed)', kept == 'not json' and st['theme'] == 'sakura'
          and not pg.evaluate("() => !!document.getElementById('acu-float-ball')") and pg.evaluate("() => document.querySelectorAll('.acu-wrapper').length") == 1, json.dumps(st))
    check('T27 no misused toastr calls', pg.evaluate("() => window.__toastMisuse || []") == [])
    check('T0 no page errors (export/import run)', not errs, '; '.join(errs)[:200])
    b.close()

    # (f) 酒馆没有这个接口：开关灰着，导出导入照常
    b, pg, errs = boot(p, {'showDashboard': False})
    open_backup(pg)
    check('T27 tavern without the settings interface: switch disabled, export still offered', pg.evaluate("() => document.querySelector('#cfg-sync').disabled && !!document.querySelector('#btn-cfg-export') && document.querySelector('#sync-status').textContent.includes('导出')"))
    # T28 (V17.8.10): 在表格不同的另一张卡里排一次顺序，前一张卡排好的顺序不能丢
    pg.evaluate("() => localStorage.setItem('acu_table_order', JSON.stringify(['势力表', '背包', '主角信息', '地图表']))")
    pg.evaluate("() => window.dispatchEvent(new StorageEvent('storage', { key: 'acu_table_order' }))")
    pg.evaluate("() => { document.querySelector('#btn-enter-sort').click(); }"); pg.wait_for_timeout(200)
    pg.evaluate("() => { const q = n => [...document.querySelectorAll('.acu-nav-btn')].find(b => b.dataset.table === n); q('背包').click(); q('主角信息').click(); document.querySelector('#acu-btn-save-mode').click(); }"); pg.wait_for_timeout(300)
    order = pg.evaluate("() => JSON.parse(localStorage.getItem('acu_table_order'))")
    check('T28 sorting in one card keeps the order saved for tables of other cards', order == ['主角信息', '背包', '势力表', '地图表'], json.dumps(order, ensure_ascii=False))
    check('T0 no page errors (no-interface run)', not errs, '; '.join(errs)[:200])
    b.close()

    # T29 (V17.8.10): 整体编辑时数据库拒绝写入（正忙等），写好的一大段字不能跟着弹窗一起没了
    b, pg, errs = boot(p, {'showDashboard': False})
    pg.evaluate("() => { window.__reject = true; const api = window.AutoCardUpdaterAPI; api.updateRow = async (t, r, o) => { window.__calls.push(['updateRow', t, r, o]); if (window.__reject) return false; const s = window.__data.sheet_b.content; for (const k in o) s[r][s[0].indexOf(k)] = o[k]; window.__notify(); return true; }; }")
    open_tab(pg, '背包')
    pg.evaluate("() => document.querySelector('#acu-data-area .acu-cell').click()"); pg.wait_for_timeout(150)
    pg.evaluate("() => document.querySelector('.acu-cell-menu #act-edit-card').click()"); pg.wait_for_timeout(200)
    pg.fill('.acu-edit-overlay textarea[data-col="1"]', '写了很久的一大段'); pg.click('#dlg-card-save'); pg.wait_for_timeout(400)
    kept = pg.evaluate("() => document.querySelector('.acu-edit-overlay textarea[data-col=\"1\"]')?.value || null")
    cell = pg.evaluate("() => [window.__data.sheet_b.content[1][1], document.querySelector('#acu-data-area .acu-editable-title')?.textContent]")
    check('T29 row edit refused by the database: the typed text stays in the dialog, the table is unchanged', kept == '写了很久的一大段' and cell == ['药水', '药水'], json.dumps([kept, cell], ensure_ascii=False))
    if kept:
        pg.evaluate("() => { window.__reject = false; document.querySelector('#dlg-card-save').click(); }"); pg.wait_for_timeout(400)
    check('T29 saving again works and closes the dialog', pg.evaluate("() => window.__data.sheet_b.content[1][1]") == '写了很久的一大段' and not pg.evaluate("() => !!document.querySelector('.acu-edit-overlay')"))
    check('T0 no page errors (row edit refused run)', not errs, '; '.join(errs)[:200])
    b.close()

print(f'\n{sum(results)}/{len(results)} passed')
