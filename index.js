(function () {
    'use strict';
    
    const SCRIPT_ID = 'acu_visualizer_ui_v20_pagination';
    const EXT_VERSION = '17.9.1'; // 与 manifest.json version 同步；版本规则：patch 满10进 minor、双满10进 major
    const STORAGE_KEY_TABLE_ORDER = 'acu_table_order';
    const STORAGE_KEY_ACTION_ORDER = 'acu_action_order';
    const STORAGE_KEY_ACTIVE_TAB = 'acu_active_tab';
    const STORAGE_KEY_UI_CONFIG = 'acu_ui_config_v18';
    const STORAGE_KEY_LAST_SNAPSHOT = 'acu_data_snapshot_v18_5'; 
    const STORAGE_KEY_UI_COLLAPSE = 'acu_ui_collapse_state';
    const STORAGE_KEY_TABLE_HEIGHTS = 'acu_table_heights';
    const STORAGE_KEY_REVERSE_TABLES = 'acu_reverse_tables';
    const STORAGE_KEY_HIDDEN_TABLES = 'acu_hidden_tables';
    const STORAGE_KEY_TABLE_STYLES = 'acu_table_styles';
    // 悬浮球位置（V17.8.1 新增）：{ side: 'left'|'right', y: 0~1 视口高度比例 }
    const STORAGE_KEY_FLOAT_BALL_POS = 'acu_float_ball_pos';
    // 角色卡分表方案（V17.9.1）。沿用独立脚本「角色卡分表快捷开关」的键，原来记住的方案直接能用
    const STORAGE_KEY_CARD_SHEETS = 'acu_card_sheet_toggler_v1';

    // HTML 转义工具(网络安全审查 deepseek-v4-pro):DB 表数据(表名/列名/单元格=角色卡/AI填表内容)
    // 模板插值原样拼 HTML 是存储型 XSS 面,统一转义 & < > " ' 五字符。
    const escapeHtml = (v) => String(v == null ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    
    // 读取数据库的**活引用**（不是前端的缓存克隆），专供身份复验使用。
    //
    // 为什么必须这样：exportTableAsJson 返回的是 DB 内部 currentJsonTableData_ACU 的
    // 直接引用，而 DB 的 _ensureTablesFromTemplate 在「SQLite 缺该物理表」时执行
    // currentView[key] = sheet —— 整对象原地替换，顶层引用不变、sheet key 集合也不变。
    // 这时前端的缓存克隆（getTableData 的返回值）可能是旧的：身份闸门若拿旧克隆
    // 自证通过，而 DB 写库时用它自己的新视图解析下标，不可逆写入就落到**另一行**
    // 并返回 true —— 静默覆盖，且无法撤销。
    // 活引用是自更新的：任何持有者都能看到原地替换后的新 sheet，所以复验读它才可靠。
    //
    // 只读用途，绝不写它：一旦把活引用写进去就绕过了 DB 的事务/校验。
    // 读不到（老 API / 异常）时返回 null，由调用方退回 getTableData 的既有路径。
    const readLiveTableData = () => {
        try {
            const api = getCore().getDB();
            return api && api.exportTableAsJson ? api.exportTableAsJson() : null;
        } catch (_) { return null; }
    };

    // 取某数据行的 row_id（content[0] 是表头，数据行从 content[1] 起，row_id 占行内 0 位）。
    // 取不到返回 null，调用方据此决定「无法复验」时是否放行。
    //
    // 这里读**缓存**是刻意的，不是遗漏：身份复验的两个数据源分工明确——
    //   · 锚点（本函数、identityHeader、openHeaders、勾选时的 pendingDeleteRowIds）
    //     必须取自**用户看见的那份数据**，即渲染所用的缓存。用户对哪一行点了编辑，
    //     锚点就得是那一行；若锚点也改读活引用，「渲染之后、点开之前」发生的行变更
    //     就变得不可见，闸门会拿 DB 的现状去印证用户的操作 → 用户改的是所见、
    //     写进去的是另一行。
    //   · 基准（verifyRowIdentity、批量删复验快照、弹窗保存时的 freshData）
    //     必须取自**活引用**，因为缓存可能因同 key 整表原地替换而陈旧，
    //     拿陈旧缓存当基准等于没比（这才是本轮修的那条静默覆盖）。
    // 两者一静一动，缺一不可；都读活引用会丢掉前者，都读缓存会丢掉后者。
    const readRowId = (tableKey, rowIndex) => {
        try {
            const data = getTableData(false) || cachedTableData;
            const content = data && tableKey && data[tableKey] ? data[tableKey].content : null;
            const row = Array.isArray(content) ? content[rowIndex + 1] : null;
            if (!Array.isArray(row)) return null;
            const rid = row[0];
            return (rid === null || rid === undefined) ? null : String(rid);
        } catch (_) { return null; }
    };

    // 复验「弹窗打开时看到的那一行/那一列」是否仍是当前的那一行/列。
    // 两条编辑弹窗都 append 在 body 上，不在 .acu-wrapper 内，DB 通知触发的 wrapper 重建
    // 不会销毁它们 —— 于是弹窗里的 data-row/data-col 与捕获的 headers 可能已陈旧。
    // 用 row_id 锚定行、用表头文本锚定列，任何一项对不上都拒绝提交（不可逆写入的闸门）。
    // 无法取到 row_id（老库无该列）时退化为只比表头文本，维持旧库可用。
    const verifyRowIdentity = (tableKey, rowIndex, expectedRowId, colIndex, expectedHeader) => {
        try {
            // 基准读活引用，不读缓存克隆（理由见 readLiveTableData / readRowId 的注释）。
            // 锚点来自用户所见（缓存），基准来自 DB 现状（活引用）——两者必须不同源。
            // 活引用里没有该表时退回 getTableData(true)：那一刻缓存刚被刷过，
            // 拿不到活引用只可能是 API 缺失/抛错，此时仍要有路可走而不是直接放行。
            const live = readLiveTableData();
            const data = (live && live[tableKey]) ? live : getTableData(true);
            const content = data && tableKey && data[tableKey] ? data[tableKey].content : null;
            if (!Array.isArray(content)) return { ok: false, reason: '表格数据已更新' };
            const row = content[rowIndex + 1];
            if (!Array.isArray(row)) return { ok: false, reason: '目标行已不存在' };
            if (expectedRowId) {
                const actual = row[0];
                if (actual === null || actual === undefined || String(actual) !== expectedRowId) {
                    return { ok: false, reason: '目标行已变化' };
                }
            }
            if (expectedHeader != null) {
                const headers = Array.isArray(content[0]) ? content[0] : [];
                const actualHeader = headers[colIndex];
                if ((actualHeader == null ? '' : String(actualHeader)) !== String(expectedHeader)) {
                    return { ok: false, reason: '目标列已变化' };
                }
            }
            return { ok: true };
        } catch (_) { return { ok: false, reason: '数据校验失败' }; }
    };

    // 单元格取文本：DB 用 null 表示空单元格（schema-mapper valueToString(null) → null，
    // 写入侧 escapeValue(null) → 'NULL'，两侧都不归一化成 ''）。直接 String(null) 会得到
    // 字面量 "null"，既污染显示与搜索，又会被 readCellValue 兜底当成真实内容写回库。
    const cellText = (cell) => (cell === null || cell === undefined ? '' : String(cell));

    // 弹窗遮罩关闭：只有「按下」和「松开」都在遮罩上才关闭。否则在输入框里拖选文字、
    // 松手时鼠标落到弹窗外，会被当成点遮罩而直接关窗，用户输入全部丢失。
    const bindBackdropClose = ($overlay, close) => {
        let pressedOnBackdrop = false;
        $overlay.on('pointerdown', e => { pressedOnBackdrop = e.target === $overlay[0]; });
        $overlay.on('click', e => {
            const shouldClose = pressedOnBackdrop && e.target === $overlay[0];
            pressedOnBackdrop = false;
            if (shouldClose) close();
        });
    };

    const TAB_DASHBOARD = 'acu_tab_dashboard_home';
    const STORAGE_KEY_DASH_CONFIG = 'acu_dash_config_v1';
    const STORAGE_KEY_DASH_COLLAPSE = 'acu_dash_collapse_state';
    let isDashEditing = false;


    let isInitialized = false;
    let isSaving = false;
    // 保存请求串行化：连续编辑排队执行，避免第二次调用被 isSaving 直接拒绝，
    // 进而让调用方误把仍在队列中的编辑当成失败并回滚。
    let saveQueue = Promise.resolve();
    // 批量 deleteRow 循环进行中：挂起 handleUpdate（见刷新按钮流程注释）
    let bulkOpActive = false;
    // 每次切聊天加一：跑了好几秒的批量删除靠它发现「聊天已经换了」，剩下的行不再删
    let chatEpoch = 0;
    // meta.persisted=false 提示的节流时间戳
    let lastUnpersistedToastTs = 0;
    // MESSAGE_UPDATED → 被替换正文框轻量重检的防抖句柄
    let repBoxDebounce = null;
    let isEditingOrder = false;
    // 排序模式里到达的数据通知先记下，退出排序模式时补一次刷新（否则退出后一直显示填表前的旧表）
    let updateMissedWhileOrdering = null;
    // 「点面板外自动收起」的原生监听（见 bindEvents），重绑前先移除旧的
    let autoCloseListener = null;
    let autoCloseListenerDoc = null;
    let currentDiffMap = new Set();
    let observer = null;
    let columnResizeObserver = null;
    // H-05 Observer 单例化：三重监听的单例状态与 rAF 合并 flag 提升至模块级，避免每帧 disconnect/new
    let chatObsRafPending = false;
    let chatResizeRafPending = false;
    let chatRoRafPending = false;
    let chatObserversReady = false;
    let lastObservedChatEl = null;
    // 行动选项折叠状态的本页内存副本：浏览器存储满时 setItem 会抛错，靠它让折叠/展开仍然按点击切换
    let optCollapseMem = null;
    // 「被替换的正文」框同理
    let repCollapseMem = null;
    // 嵌入式仪表盘的展开/收起同理：每来一条新回复都会新建容器，存储满时读回来的还是旧值
    let dashCollapseMem = null;
    let isCollapsed = (() => { try { return localStorage.getItem(STORAGE_KEY_UI_COLLAPSE) === 'true'; } catch (e) { return false; } })();
    let globalScrollTop = 0;
    let currentPage = 1;
    let currentSearchTerm = '';
    // 性能审查 P2-1:搜索过滤结果缓存(键=表名+搜索词+数据指纹),翻页/重复渲染复用,
    // 避免大表(5000×30)每次 render 全量 map+filter+sort;数据变化/搜索词变化即失效。
    let searchCacheKey = '';
    let searchCacheResult = null;
    // 数据版本号:getTableData 每次产生新 clone 时递增,用于搜索缓存失效锚
    // (rows 引用每次 render 重建,不能作锚;version 只在数据真正变化时变)。
    let dataVersion = 0;
    let selectedRows = new Map();
    let cachedTableData = null;
    let isMultiSelectMode = false;
    let pendingDeletes = new Set();
    // 勾选待删时记下该行 content[r+1][0] 的 row_id（DB 侧稳定行身份）。
    // pendingDeletes 只存「表名-行下标」，而下标在 DB 发生无通知写入后会错位
    // （工作台「一键追平」走 refreshMergedDataAndNotify_ACU，全程不发 _notifyTableUpdate），
    // 照旧下标 deleteRow 会不可逆地删错行且 DB 返回 true。删除前用 row_id 复验来兜住。
    let pendingDeleteRowIds = new Map();

    // 追平完成检测轮询的模块级单例状态：防止连点多个 setInterval 并存、双 finishCatchup。
    let catchupTimer = null;
    let catchupStable = 0;
    let catchupLastFp = null;
    let catchupStartTs = 0;
    let catchupFallbackTimer = null;
    // 填表轮询模块级单例(17.3.1 提升):fillPoll 与 catchupPoll 互斥需双向,
    // bindEvents 的追平启动路径要能停掉 init 里的填表轮询,必须放 IIFE 顶层。
    let fillPollTimer = null;
    const stopFillPoll = () => { if (fillPollTimer) { clearInterval(fillPollTimer); fillPollTimer = null; } };
    // 模块级：停止追平轮询（含兜底 timer）。供 click 闭包与 CHAT_CHANGED 共用，
    // 切聊天时必须停掉旧追平轮询，避免对新聊天误弹 toast / 误刷新（跨聊天污染）。
    const stopCatchupPoll = () => {
        if (catchupTimer) { clearInterval(catchupTimer); catchupTimer = null; }
        if (catchupFallbackTimer) { clearTimeout(catchupFallbackTimer); catchupFallbackTimer = null; }
        catchupLastFp = null;
    };

    // 选项归属：选项只属于「填出它的那一楼」，当且仅当该楼仍是最新楼层且是 AI 楼时才显示。
    // optionsOwnerFloorKey = 选项数据最近一次（非生成期间）变化时的最新楼层身份（见 getLatestFloorKey）。
    let optionsOwnerFloorKey = null;
    // 宿主前台生成进行中：此期间的选项数据变化是 DB 在滑动/删楼后回退到上一楼的状态，不是新选项
    let hostGenerating = false;
    // 点了发送/选项后、用户楼还没入楼前（剧情推进等可能拖好几秒）先藏起，记下当时的最新楼层身份
    let optionsSendSuppressedKey = null;
    // 发送后「酒馆到底有没有开始生成」的看门狗（见 armSendWatch）
    let sendWatchTimer = null;
    // 最近一次渲染在「该显示选项」的情况下一个选项按钮都没画出来时，记下当时的 选项数据指纹|最新楼层；
    // 两样都没变就不用为了「选项该显没显」再整体重绘（见 syncOptionsVisibility）
    let optionsNothingToShowKey = null;
    // 最近一次渲染「想要」显示的嵌入块；虚拟化下目标楼被重建后据此补挂（见 reattachEmbedsAfterRemount）
    let embedWanted = { dashboard: false };
    let lastEmbedReattachTarget = null;
    let lastOptionDataCheck = '';

    const UpdateController = {
        runSilently: async (action) => {
            let result = false;
            try {
                result = await action();
            } catch (e) {
                console.error(e);
                result = false;
            }
            return result;
        },
        handleUpdate: (incomingData, meta) => {
            // 不再让 _suppressNext 吞掉 DB 的填表完成通知：前一次保存的 2 秒抑制窗口
            // 会挡住 DB 在填表结束时发的 _notifyTableUpdate，导致表格更新了前端没刷新。
            // 填表流程的更新通知应始终放行。
            if (isEditingOrder) { updateMissedWhileOrdering = { meta: meta || null }; return; }
            // 批量删循环期间的通知直接吞掉：循环结束会统一全量重拉，避免中间态被回灌
            if (bulkOpActive) return;
            // DB 9.0 通知第二参 meta.persisted=false 表示本次更新只改了运行时内存、
            // 未落盘聊天（如 restore/运行时导入）——照常刷新但提示重载后会消失，
            // 避免用户把内存态误当已保存。
            const notPersisted = !!(meta && meta.persisted === false);
            // 通知到达 = DB 数据已更新：失效全部缓存，走 renderInterface(true) 让 getTableData(true)
            // 从 DB 统一 clone + 重算 diffMap（若走 renderInterface(false)，getTableData(false) 缓存
            // 命中会重置 lastTableDataRefreshed，diffMap 高亮陈旧——交叉验证确认的缺陷）。
            // 不手动 clone incomingData：通知时 DB 已换新引用，重拉即最新，避免双 clone。
            // 先用「刷新前前端正在显示的数据」推进高亮基线（必须在清缓存之前）
            rebaseHighlightBaseline();
            lastRawTableRef = null;
            lastTableSetFingerprint = '';
            lastTableDataRefreshed = true;
            // handleUpdate 由用户操作触发(updateCell/updateRow/deleteRow/insertRow 通知),频率低,
            // 恢复全量重拉(cachedTableData=null):指纹采样会漏检 DB 侧中间行/删表修改(第二轮审查
            // P1-1-A/B 实证),全量 clone ~6ms 可接受;fillPoll/catchupPoll 仍走 partial 保性能。
            cachedTableData = null;
            // 外部数据变更 = 行下标可能位移：清掉按「点击时刻下标」记录的待删/选中态，
            // 否则确认删除时会按旧下标删错行（9.0 row_id 为稳定身份，前端只有下标）。
            const hadRowIntent = pendingDeletes.size > 0 || selectedRows.size > 0;
            pendingDeletes.clear();
            pendingDeleteRowIds.clear();
            selectedRows.clear();
            renderInterface(true);
            // 表格变了（填表结束 / 追平 / 手改）：重新看一眼还有没有漏填的表
            scheduleOverdueCheck(800);
            if (hadRowIntent && window.toastr) {
                window.toastr.info('数据已更新，待删除/选中标记已清除，请重新选择。', '', { timeOut: 3000 });
            }
            if (notPersisted && window.toastr && Date.now() - lastUnpersistedToastTs > 5000) {
                lastUnpersistedToastTs = Date.now();
                window.toastr.warning('已刷新为运行时数据（未保存到聊天，重载页面后会消失）。', '', { timeOut: 4000 });
            }
        }
    };

    const DEFAULT_CONFIG = {
        theme: 'aurora',
        fontFamily: 'default',
        cardWidth: 280,
        fontSize: 13,
        optionFontSize: 13,
        dashboardFontSize: 13,
        itemsPerPage: 20, 
        highlightNew: false,
        highlightColor: 'orange',
        layout: 'vertical',
        limitLongText: false,
        showDashboard: true,
        customTitleColor: false,
        titleColor: 'orange',
        gridColumns: (window.innerWidth <= 768 ? 4 : 0),
        showOptionPanel: false,
        // 手动编辑表格总开关（默认关闭）。关闭时前端仅可查看：单元格点击无菜单、
        // 整行编辑/插入行/删除行/多选删除全部不可用，前端不发起任何写库 API。
        // 只约束前端手改，数据库自身填表/追平/正文替换等写入不受影响。
        allowTableEdit: false,
        clickOptionToAutoSend: false,
        collapseStyle: 'bar',
        collapsePosition: 'center',
        frontendPosition: 'bottom',
        // 悬浮球模式（默认关闭）：前端收进一个可拖动的小球，点一下才弹出导航栏和表格面板。
        // 开启时「前端位置」「收起样式」以及 TT 的「面板位置」都不生效；嵌入式仪表盘/选项不受影响。
        floatBall: false,
        dashboardPosition: 'embedded',
        dbTransparentMap: {},
        dbAppleGlass: false,
        dbAccent: 'blue',
        dbGlassStyle: 'off',
        ttPanelMode: 'fixed',
        repBoxEnabled: true,
        repBoxScope: 'latest',
        repBoxPosition: 'top',
        // 漏填提醒（默认开启）：有表攒够了该填的楼层却没填时，⚡ 键轻轻呼吸。需要数据库 1.4.2 及以上。
        overdueHint: true
    };

    const THEMES = [
        { id: 'retro', name: '复古羊皮' },
        { id: 'dark', name: '极夜深空' },
        { id: 'modern', name: '现代清爽' },
        { id: 'forest', name: '森之物语' },
        { id: 'ocean', name: '深海幽蓝' },
        { id: 'cyber', name: '赛博霓虹' },
        { id: 'sakura', name: '浅粉落樱' },
        { id: 'aurora', name: '极光幻境' },
        { id: 'sunset', name: '日落沙滩' },
        { id: 'starship', name: '星际迷航' },
        { id: 'sky', name: '天空之境' },
        { id: 'apple', name: '苹果设计' },
        { id: 'claude', name: '克劳德风' },
        { id: 'blushglass', name: '粉白磨砂' },
        { id: 'lavender', name: '香薰衣草' },
        // 透线：无圆角、无阴影、无磨砂，只用 1px 细线分隔。id 沿用酒馆助手脚本版 V13.6x 的
        // traceline / traceline-light，选过旧透线主题的用户升级后直接生效。
        { id: 'traceline-light', name: '透线 · 纯白' },
        { id: 'traceline', name: '透线 · 纯黑' }
    ];

    // 毛玻璃类主题：overlay 需要拿到主题类才能套上「轻压暗 + 模糊」那组规则
    // （普通主题的 overlay 用纯色压暗，不需要）。新增磨砂主题时加进这个表即可。
    const GLASS_THEMES = ['apple', 'blushglass', 'lavender'];
    // 透线主题：嵌入式仪表盘/选项/替换正文框与底部栏齐宽（见 alignWrapperToMessageColumnNow）
    const TRACELINE_THEMES = ['traceline', 'traceline-light'];
    const overlayThemeClass = (theme) =>
        GLASS_THEMES.includes(theme) ? ` acu-theme-${theme}` : '';

        const FONTS = [
        { id: 'default', name: '系统默认', val: `'Segoe UI', 'Microsoft YaHei', sans-serif` },
        { id: 'noto-sans', name: '思源黑体', val: `'Noto Sans SC', sans-serif` },
        { id: 'noto-serif', name: '思源宋体', val: `'Noto Serif SC', serif` },
        { id: 'mashanzheng', name: '古风书法', val: `'Ma Shan Zheng', cursive` },
        { id: 'zcool', name: '快乐圆体', val: `'ZCOOL KuaiLe', cursive` },
        { id: 'longcang', name: '行书手写', val: `'Long Cang', cursive` },
        { id: 'mono', name: '代码等宽', val: `'Consolas', 'Monaco', monospace` },
        { id: 'kaiti', name: '清雅楷体', val: `'KaiTi', 'STKaiti', '楷体', serif` },
    ];

    const HIGHLIGHT_COLORS = {
        orange: { main: '#d35400', bg: 'rgba(211, 84, 0, 0.1)', name: '活力橙' },
        red:    { main: '#e91e63', bg: 'rgba(233, 30, 99, 0.1)', name: '绯红' },
        blue:   { main: '#2196f3', bg: 'rgba(33, 150, 243, 0.1)', name: '海蓝' },
        green:  { main: '#27ae60', bg: 'rgba(39, 174, 96, 0.1)', name: '翠绿' },
        purple: { main: '#9b59b6', bg: 'rgba(155, 89, 182, 0.1)', name: '梦幻紫' },
        cyan:   { main: '#00bcd4', bg: 'rgba(0, 188, 212, 0.1)', name: '青空蓝' },
        teal:   { main: '#1abc9c', bg: 'rgba(26, 188, 156, 0.1)', name: '青绿' }
    };

    const DB_ACCENTS = {
        blue:   { name: '苹果蓝', accent: '#007aff', accent2: '#0a84ff', glow: 'rgba(0, 122, 255, 0.25)', hover: 'rgba(0, 122, 255, 0.08)' },
        pink:   { name: '樱花粉', accent: '#e86b9a', accent2: '#f48fb1', glow: 'rgba(232, 107, 154, 0.25)', hover: 'rgba(232, 107, 154, 0.08)' },
        green:  { name: '薄荷绿', accent: '#34c759', accent2: '#30d158', glow: 'rgba(52, 199, 89, 0.25)', hover: 'rgba(52, 199, 89, 0.08)' },
        purple: { name: '葡萄紫', accent: '#af52de', accent2: '#bf5af2', glow: 'rgba(175, 82, 222, 0.25)', hover: 'rgba(175, 82, 222, 0.08)' },
        orange: { name: '暖橙', accent: '#ff9500', accent2: '#ffa233', glow: 'rgba(255, 149, 0, 0.25)', hover: 'rgba(255, 149, 0, 0.08)' },
    };

    // 数据库UI玻璃风格 token:apple=苹果毛玻璃(强调色随主色调联动), lavender=香薰衣草(薰碧绮紫)
    const DB_GLASS_TOKENS = {
        apple: {
            bg0: 'rgba(244, 244, 247, 0.72)',
            bg1: 'rgba(250, 250, 252, 0.85)',
            bg2: 'rgba(226, 226, 232, 0.62)',
            sidebarBg: 'rgba(246, 246, 248, 0.78)',
            border: 'rgba(255, 255, 255, 0.5)',
            border2: 'rgba(0, 0, 0, 0.06)',
            text1: '#1d1d1f',
            text2: '#6e6e73',
            text3: '#86868b',
            onAccent: '#ffffff',
            success: '#34c759',
            warning: '#ff9f0a',
            danger: '#ff3b30',
            fontUi: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', 'Microsoft YaHei', sans-serif",
            fontMono: "ui-monospace, 'SF Mono', Consolas, monospace",
            radiusLg: '16px',
            radiusMd: '12px',
            radiusSm: '8px',
            shadow: '0 8px 32px rgba(0, 0, 0, 0.12), 0 2px 8px rgba(0, 0, 0, 0.06)'
        },
        lavender: {
            bg0: 'rgba(251, 248, 255, 0.72)',
            bg1: 'rgba(245, 239, 250, 0.85)',
            bg2: 'rgba(112, 205, 178, 0.14)',
            sidebarBg: 'rgba(242, 235, 247, 0.78)',
            hoverOverlay: 'rgba(198, 160, 255, 0.10)',
            border: '#E1D6EA',
            border2: '#D8CBE5',
            text1: '#2E163D',
            text2: '#4E3762',
            text3: '#746084',
            accent: '#C7A3FF',
            accent2: '#F4B7D8',
            onAccent: '#2E163D',
            accentGlow: 'rgba(199, 163, 255, 0.22)',
            success: '#69C9AE',
            warning: '#F0A6C8',
            danger: '#D67A97',
            fontUi: '"KaiTi", "STKaiti", "楷体", serif',
            fontMono: 'Consolas, Menlo, Monaco, "Courier New", monospace',
            radiusLg: '18px',
            radiusMd: '16px',
            radiusSm: '12px',
            shadow: '0 10px 28px rgba(68, 39, 96, 0.10)'
        }
    };

    const THEME_VARS = {
        retro: { bgNav: '#e6e2d3', bgPanel: '#e6e2d3', border: '#bfb29e', textMain: '#5e4b35', textSub: '#888', btnBg: '#d6ccbc', btnHover: '#cbbba8', btnActiveBg: '#8d7b6f', btnActiveText: '#fdfaf5', tableHead: '#efebe4', tableHover: '#f0ebe0', shadow: 'rgba(0,0,0,0.1)', menuBg: '#fff', menuText: '#333', cardBg: '#fffef9', badgeBg: '#efebe4', inputBg: 'rgba(255,255,255,0.5)', overlayBg: 'rgba(94, 75, 53, 0.4)' },
        dark: { uiColor: '#6a5acd', bgNav: 'rgba(30, 30, 30, 0.95)', bgPanel: 'rgba(25, 25, 25, 0.95)', border: '#555', textMain: '#f5f5f5', textSub: '#bbb', btnBg: '#3a3a3a', btnHover: '#4a4a4a', btnActiveBg: '#6a5acd', btnActiveText: '#fff', tableHead: 'rgba(40, 40, 40, 0.9)', tableHover: 'rgba(58, 58, 58, 0.5)', shadow: 'rgba(0,0,0,0.6)', cardBg: 'rgba(35, 35, 35, 0.9)', badgeBg: '#3a3f4b', menuBg: '#333', menuText: '#f5f5f5', inputBg: 'rgba(0,0,0,0.3)', overlayBg: 'rgba(0,0,0,0.75)' },
        modern: { bgNav: '#ffffff', bgPanel: '#f8f9fa', border: '#dee2e6', textMain: '#333', textSub: '#6c757d', btnBg: '#e9ecef', btnHover: '#dee2e6', btnActiveBg: '#0d6efd', btnActiveText: '#fff', tableHead: '#f8f9fa', tableHover: '#e9ecef', shadow: 'rgba(0,0,0,0.08)', cardBg: '#ffffff', badgeBg: '#f1f3f5', menuBg: '#fff', menuText: '#333', inputBg: '#ffffff', overlayBg: 'rgba(0,0,0,0.3)' },
        forest: { bgNav: '#e8f5e9', bgPanel: '#e8f5e9', border: '#a5d6a7', textMain: '#333333', textSub: '#555555', uiColor: '#1b5e20', btnBg: '#c8e6c9', btnHover: '#a5d6a7', btnActiveBg: '#2e7d32', btnActiveText: '#fff', tableHead: '#dcedc8', tableHover: '#f1f8e9', shadow: 'rgba(0,0,0,0.1)', cardBg: '#ffffff', badgeBg: '#dcedc8', menuBg: '#fff', menuText: '#2e7d32', inputBg: 'rgba(255,255,255,0.7)', overlayBg: 'rgba(27, 94, 32, 0.2)' },
        ocean: { bgNav: '#f0f9ff', bgPanel: '#f0f9ff', border: '#bae6fd', textMain: '#333333', textSub: '#555555', uiColor: '#0369a1', btnBg: '#e0f2fe', btnHover: '#bae6fd', btnActiveBg: '#0ea5e9', btnActiveText: '#fff', tableHead: '#e0f2fe', tableHover: '#f0f9ff', shadow: 'rgba(3, 105, 161, 0.15)', cardBg: '#ffffff', badgeBg: '#e0f2fe', menuBg: '#fff', menuText: '#0369a1', inputBg: 'rgba(255,255,255,0.75)', overlayBg: 'rgba(3, 105, 161, 0.2)' },
        cyber: { bgNav: '#050505', bgPanel: '#0a0a0a', border: '#444', textMain: '#00ffcc', textSub: '#ff00ff', btnBg: '#1f1f1f', btnHover: '#333', btnActiveBg: '#ff00ff', btnActiveText: '#fff', tableHead: '#111', tableHover: '#1a1a1a', shadow: '0 0 10px rgba(0,255,204,0.3)', cardBg: '#050505', badgeBg: '#222', menuBg: '#111', menuText: '#00ffcc', inputBg: '#111', overlayBg: 'rgba(0,0,0,0.85)' },
        sakura: { bgNav: '#fff9fb', bgPanel: '#fff9fb', border: '#f0d4df', textMain: '#333333', textSub: '#555555', uiColor: '#a85876', btnBg: '#fff0f5', btnHover: '#f8deea', btnActiveBg: '#e090ad', btnActiveText: '#fff', tableHead: '#fff0f5', tableHover: '#fff5fa', shadow: 'rgba(168, 88, 118, 0.1)', cardBg: '#ffffff', badgeBg: '#fff0f5', menuBg: '#fff', menuText: '#a85876', inputBg: 'rgba(255,255,255,0.8)', overlayBg: 'rgba(168, 88, 118, 0.15)' },
        aurora: { uiColor: '#38bdf8', bgNav: 'linear-gradient(135deg, rgba(15, 23, 42, 0.95), rgba(30, 41, 59, 0.9))', bgPanel: 'linear-gradient(180deg, rgba(15, 23, 42, 0.95) 0%, rgba(51, 65, 85, 0.9) 100%)', border: 'rgba(56, 189, 248, 0.6)', textMain: '#ffffff', textSub: '#cccccc', btnBg: 'linear-gradient(135deg, rgba(56, 189, 248, 0.15), rgba(168, 85, 247, 0.15))', btnHover: 'linear-gradient(135deg, rgba(56, 189, 248, 0.25), rgba(168, 85, 247, 0.25))', btnActiveBg: 'linear-gradient(135deg, #38bdf8, #a855f7)', btnActiveText: '#fff', tableHead: 'linear-gradient(90deg, rgba(56, 189, 248, 0.1), rgba(168, 85, 247, 0.1))', tableHover: 'rgba(56, 189, 248, 0.08)', shadow: '0 8px 32px rgba(56, 189, 248, 0.15), 0 4px 16px rgba(168, 85, 247, 0.1)', cardBg: 'linear-gradient(145deg, rgba(30, 41, 59, 0.95), rgba(15, 23, 42, 0.98))', badgeBg: 'rgba(56, 189, 248, 0.2)', menuBg: '#1e293b', menuText: '#e2e8f0', inputBg: 'rgba(15, 23, 42, 0.5)', overlayBg: 'rgba(15, 23, 42, 0.8)' },
        sunset: { bgNav: 'linear-gradient(135deg, #fffaf0 0%, #fff9e6 50%, #fff5fa 100%)', bgPanel: 'linear-gradient(180deg, #fffcf5 0%, #fffafa 100%)', border: 'rgba(251, 146, 60, 0.85)', textMain: '#8a4a3b', textSub: '#d97757', btnBg: 'linear-gradient(135deg, rgba(251, 146, 60, 0.1), rgba(244, 114, 182, 0.1))', btnHover: 'linear-gradient(135deg, rgba(251, 146, 60, 0.2), rgba(244, 114, 182, 0.2))', btnActiveBg: 'linear-gradient(135deg, #ffab73, #f48fb1)', btnActiveText: '#fff', tableHead: 'linear-gradient(90deg, rgba(251, 191, 36, 0.1), rgba(251, 113, 133, 0.1))', tableHover: 'rgba(251, 146, 60, 0.05)', shadow: '0 8px 32px rgba(251, 146, 60, 0.15), 0 4px 16px rgba(244, 114, 182, 0.1)', cardBg: 'linear-gradient(145deg, #fffcf7, #fffafa)', badgeBg: '#fffaf5', menuBg: '#fff', menuText: '#8a4a3b', inputBg: 'rgba(255,255,255,0.7)', overlayBg: 'rgba(124, 45, 18, 0.1)' },
        starship: { uiColor: '#6366f1', bgNav: 'radial-gradient(ellipse at top, rgba(30, 27, 75, 0.98), rgba(15, 23, 42, 0.95)), linear-gradient(135deg, #1e1b4b 0%, #312e81 50%, #1e1b4b 100%)', bgPanel: 'linear-gradient(180deg, rgba(30, 27, 75, 0.98) 0%, rgba(49, 46, 129, 0.95) 100%)', border: 'rgba(199, 210, 254, 0.6)', textMain: '#ffffff', textSub: '#cccccc', btnBg: 'linear-gradient(135deg, rgba(99, 102, 241, 0.2), rgba(236, 72, 153, 0.15), rgba(34, 211, 238, 0.1))', btnHover: 'linear-gradient(135deg, rgba(99, 102, 241, 0.3), rgba(236, 72, 153, 0.25), rgba(34, 211, 238, 0.2))', btnActiveBg: 'linear-gradient(135deg, #6366f1, #ec4899, #22d3ee)', btnActiveText: '#fff', tableHead: 'linear-gradient(90deg, rgba(99, 102, 241, 0.15), rgba(236, 72, 153, 0.1))', tableHover: 'rgba(99, 102, 241, 0.1)', shadow: '0 8px 40px rgba(99, 102, 241, 0.2), 0 4px 20px rgba(236, 72, 153, 0.1)', cardBg: 'linear-gradient(145deg, rgba(30, 27, 75, 0.95), rgba(49, 46, 129, 0.9))', badgeBg: 'rgba(99, 102, 241, 0.2)', menuBg: '#1e1b4b', menuText: '#e0e7ff', inputBg: 'rgba(0,0,0,0.4)', overlayBg: 'rgba(0,0,0,0.85)' },
        sky: { bgNav: 'linear-gradient(135deg, rgba(224, 242, 254, 0.95), rgba(238, 242, 255, 0.95))', bgPanel: 'linear-gradient(180deg, rgba(240, 249, 255, 0.95) 0%, rgba(230, 240, 255, 0.9) 100%)', border: 'rgba(56, 189, 248, 0.6)', textMain: '#000000', textSub: '#555555', uiColor: '#3b82f6', btnBg: 'linear-gradient(135deg, rgba(56, 189, 248, 0.15), rgba(129, 140, 248, 0.15))', btnHover: 'linear-gradient(135deg, rgba(56, 189, 248, 0.25), rgba(129, 140, 248, 0.25))', btnActiveBg: 'linear-gradient(135deg, #38bdf8, #818cf8)', btnActiveText: '#fff', tableHead: 'linear-gradient(90deg, rgba(56, 189, 248, 0.1), rgba(129, 140, 248, 0.1))', tableHover: 'rgba(56, 189, 248, 0.08)', shadow: '0 8px 32px rgba(56, 189, 248, 0.15), 0 4px 16px rgba(129, 140, 248, 0.1)', cardBg: 'linear-gradient(145deg, rgba(255, 255, 255, 0.9), rgba(240, 249, 255, 0.95))', badgeBg: 'rgba(56, 189, 248, 0.2)', menuBg: '#f0f9ff', menuText: '#0f172a', inputBg: 'rgba(255, 255, 255, 0.6)', overlayBg: 'rgba(15, 23, 42, 0.15)' },
        // 苹果设计主题：参照 Apple 毛玻璃材料规范（WWDC Designing Fluid Interfaces / Materials）——
        // 半透明毛玻璃背景 + 亮顶边（光打材料上）+ 深色系统文字；配合 .acu-nav-container 已内置的
        // backdrop-filter: blur(5px) 呈现 iOS 式 translucent material。accent 用苹果蓝 #007aff。
        apple: { bgNav: 'rgba(246, 246, 246, 0.62)', bgPanel: 'rgba(248, 248, 250, 0.7)', border: 'rgba(255, 255, 255, 0.5)', textMain: '#1d1d1f', textSub: '#6e6e73', uiColor: '#007aff', btnBg: 'rgba(255, 255, 255, 0.55)', btnHover: 'rgba(255, 255, 255, 0.85)', btnActiveBg: '#007aff', btnActiveText: '#ffffff', tableHead: 'rgba(255, 255, 255, 0.5)', tableHover: 'rgba(0, 122, 255, 0.08)', shadow: '0 8px 32px rgba(0, 0, 0, 0.12), 0 2px 8px rgba(0, 0, 0, 0.06)', cardBg: 'rgba(255, 255, 255, 0.6)', badgeBg: 'rgba(0, 122, 255, 0.12)', menuBg: 'rgba(255, 255, 255, 0.85)', menuText: '#1d1d1f', inputBg: 'rgba(255, 255, 255, 0.65)', overlayBg: 'rgba(0, 0, 0, 0.35)' },
        // 克劳德风（Anthropic 设计系统）：色值取自官方 design token（bg-base #ECE9E0 /
        // bg-raised #F5F3EC / bg-overlay #FDFCF8 / text #141413 / secondary #6B6860 /
        // border-default #D8D5CC / border-subtle #E8E6DC / accent-orange #D97757 /
        // accent-warm #C96442）。特征是暖米色纸感底 + 克制的橙作强调，不用霓虹不用渐变；
        // 卡片按官方「工具优先」规范以边框代阴影，所以 shadow 压得极淡。
        claude: { bgNav: '#ECE9E0', bgPanel: '#F5F3EC', border: '#D8D5CC', textMain: '#141413', textSub: '#6B6860', uiColor: '#C96442', btnBg: '#FDFCF8', btnHover: '#E8E6DC', btnActiveBg: '#D97757', btnActiveText: '#FAF9F5', tableHead: '#ECE9E0', tableHover: '#F5F3EC', shadow: 'rgba(20, 20, 19, 0.06)', cardBg: '#FDFCF8', badgeBg: 'rgba(217, 119, 87, 0.12)', menuBg: '#FDFCF8', menuText: '#141413', inputBg: '#FDFCF8', overlayBg: 'rgba(20, 20, 19, 0.45)' },
        // 粉白磨砂：沿用苹果主题那套毛玻璃材料机制（半透明底 + backdrop blur + 亮顶边），
        // 但把色相挪到暖粉。白是主体——所有面/卡片/按钮底都是高透明度白，只在
        // 边框/hover/激活/徽章这些「点」上用粉，避免整片糊成粉色。
        // accent 用玫瑰粉 #e86b9a（比 hotpink 稳，压得住白底上的文字对比度）。
        // 注意 shadow 必须给「纯色」不能给 box-shadow 简写：全部 11 处消费方都是
        // `box-shadow: 0 4px 15px var(--acu-shadow)`，塞简写会让整条声明失效变成无阴影
        // （apple 主题就是这么写的，实测它其实一处阴影都没渲染）。
        blushglass: { bgNav: 'rgba(255, 252, 253, 0.78)', bgPanel: 'rgba(255, 253, 254, 0.8)', border: 'rgba(232, 107, 154, 0.24)', textMain: '#3d2b33', textSub: '#8a7480', uiColor: '#d1568a', btnBg: 'rgba(255, 250, 252, 0.82)', btnHover: 'rgba(255, 235, 243, 0.95)', btnActiveBg: '#e86b9a', btnActiveText: '#ffffff', tableHead: 'rgba(255, 240, 247, 0.78)', tableHover: 'rgba(232, 107, 154, 0.07)', shadow: 'rgba(209, 86, 138, 0.16)', cardBg: 'rgba(255, 255, 255, 0.8)', badgeBg: 'rgba(232, 107, 154, 0.12)', menuBg: 'rgba(255, 252, 253, 0.95)', menuText: '#3d2b33', inputBg: 'rgba(255, 255, 255, 0.85)', overlayBg: 'rgba(120, 60, 85, 0.3)' },
        // 香薰衣草(薰碧绮紫):薰衣草紫 + 薄荷绿淡,轻玻璃质感;accent #C7A3FF,深紫文字
        lavender: { bgNav: '#F2EBF7', bgPanel: '#F5EFFA', border: '#E1D6EA', textMain: '#2E163D', textSub: '#746084', uiColor: '#C7A3FF', btnBg: '#FBF8FF', btnHover: '#F2EBF7', btnActiveBg: '#C7A3FF', btnActiveText: '#2E163D', tableHead: '#F2EBF7', tableHover: 'rgba(198, 160, 255, 0.10)', shadow: 'rgba(68, 39, 96, 0.10)', cardBg: '#FBF8FF', badgeBg: 'rgba(199, 163, 255, 0.14)', menuBg: '#FBF8FF', menuText: '#2E163D', inputBg: 'rgba(255, 255, 255, 0.7)', overlayBg: 'rgba(68, 39, 96, 0.2)' },
        // 透线 · 纯白 / 纯黑：半透明纯白（纯黑）底，按钮与卡片透明，层级只靠 1px 细线和字重区分。
        // shadow 给 transparent：消费方都是 `box-shadow: 0 4px 15px var(--acu-shadow)`，透明即无阴影。
        'traceline-light': { bgNav: 'rgba(255, 255, 255, 0.62)', bgPanel: 'rgba(255, 255, 255, 0.95)', border: 'rgba(0, 0, 0, 0.13)', textMain: '#111111', textSub: '#707070', uiColor: '#111111', btnBg: 'transparent', btnHover: 'rgba(0, 0, 0, 0.05)', btnActiveBg: '#111111', btnActiveText: '#ffffff', tableHead: 'transparent', tableHover: 'rgba(0, 0, 0, 0.04)', shadow: 'transparent', cardBg: 'transparent', badgeBg: 'rgba(0, 0, 0, 0.05)', menuBg: '#ffffff', menuText: '#111111', inputBg: 'rgba(0, 0, 0, 0.03)', overlayBg: 'rgba(0, 0, 0, 0.28)' },
        traceline: { bgNav: 'rgba(0, 0, 0, 0.48)', bgPanel: 'rgba(0, 0, 0, 0.90)', border: 'rgba(255, 255, 255, 0.16)', textMain: '#f2f2f2', textSub: '#9a9a9a', uiColor: '#f2f2f2', btnBg: 'transparent', btnHover: 'rgba(255, 255, 255, 0.07)', btnActiveBg: '#f2f2f2', btnActiveText: '#000000', tableHead: 'transparent', tableHover: 'rgba(255, 255, 255, 0.05)', shadow: 'transparent', cardBg: 'transparent', badgeBg: 'rgba(255, 255, 255, 0.08)', menuBg: '#000000', menuText: '#f2f2f2', inputBg: 'rgba(255, 255, 255, 0.06)', overlayBg: 'rgba(0, 0, 0, 0.6)' },
    };

    
    
    const updateDynamicActionButton = () => {
        const { $ } = getCore();
        const $refreshBtn = $('#acu-btn-refresh, #acu-btn-refresh-emb');
        if (!$refreshBtn.length) return;
        if (bulkOpActive) {
            // 批量删进行中：数据库每删一行要等近 1 秒，删十行就是十来秒。提示气泡两三秒就没了，
            // 按钮换成转圈，让人看得出还在删（期间面板被别的事件重绘，这里也会重新画成转圈）
            $refreshBtn.html('<i class="fa-solid fa-spinner fa-spin"></i>').addClass('acu-btn-save-mode').attr('title', '正在删除，请稍候…');
        } else if (pendingDeletes.size > 0) {
            $refreshBtn.html('<i class="fa-solid fa-save"></i>').addClass('acu-btn-save-mode').attr('title', '保存删除');
        } else {
            $refreshBtn.html('<i class="fa-solid fa-sync-alt"></i>').removeClass('acu-btn-save-mode').attr('title', '刷新数据');
        }
    };

    const bindScrollFade = ($els) => {
        if (!$els || !$els.length) return;
        $els.each(function() {
            const $t = $(this);
            // M-08 passive:true + rAF 节流：scroll 高频触发，passive 避免阻塞主线程，rAF 合并样式写
            let rafPending = false;
            $t.off('scroll.fade').on('scroll.fade', { passive: true }, function() {
                if (rafPending) return;
                rafPending = true;
                requestAnimationFrame(() => {
                    rafPending = false;
                    $t.addClass('acu-show-scroll');
                    clearTimeout($t.data('fadeT'));
                    $t.data('fadeT', setTimeout(() => {
                        $t.removeClass('acu-show-scroll');
                    }, 500));
                });
            });
        });
    };

    // 同时取旧 API（AutoCardUpdaterAPI，含 exportTableAsJson/updateCell 等）
    // 与新 V2 API（AutoCardUpdaterV2API，含 open=打开带"基础模式/高手模式"切换的新工作台）。
    // 两者由数据库分别挂载到 window 与可能的 host 窗口，互不重合。
    const getCore = () => {
        const w = window.parent || window;
        return {
            $: window.jQuery || w.jQuery,
            getDB: () => w.AutoCardUpdaterAPI || window.AutoCardUpdaterAPI,
            getDBV2: () => w.AutoCardUpdaterV2API || window.AutoCardUpdaterV2API
        };
    };

    const getIconForTableName = (name) => {
        if (!name) return 'fa-table';
        const n = name.toLowerCase();
        if (n.includes('主角') || n.includes('角色')) return 'fa-user-circle';
        if (n.includes('通用') || n.includes('全局') || n.includes('世界') || n.includes('设定')) return 'fa-globe-asia';
        if (n.includes('背包') || n.includes('物品') || n.includes('资源') || n.includes('物资')) return 'fa-briefcase';
        if (n.includes('技能') || n.includes('武魂') || n.includes('功法') || n.includes('能力') || n.includes('神通') || n.includes('法术')) return 'fa-dragon';
        if (n.includes('势力') || n.includes('阵营') || n.includes('门派') || n.includes('组织')) return 'fa-flag';
        if (n.includes('关系') || n.includes('周边') || n.includes('npc') || n.includes('人物')) return 'fa-address-book';
        if (n.includes('任务') || n.includes('日志')) return 'fa-scroll';
        if (n.includes('地点') || n.includes('位置')) return 'fa-map-marker-alt';
        if (n.includes('总结') || n.includes('大纲')) return 'fa-book-reader';
        if (n.includes('装备') || n.includes('武器')) return 'fa-shield-alt';
        if (n.includes('事件') || n.includes('备忘') || n.includes('记录') || n.includes('日程') || n.includes('纪要')) return 'fa-clipboard-list';
        return 'fa-table';
    };

    const getActiveTabState = () => { try { return JSON.parse(localStorage.getItem(STORAGE_KEY_ACTIVE_TAB)); } catch (e) { return null; } };
    const saveActiveTabState = (tableName) => { try { localStorage.setItem(STORAGE_KEY_ACTIVE_TAB, JSON.stringify(tableName)); } catch (e) { console.error(e); } };
    const getSavedTableOrder = () => { if (savedTableOrderCache !== null) return savedTableOrderCache ? [...savedTableOrderCache] : savedTableOrderCache; try { const v = JSON.parse(localStorage.getItem(STORAGE_KEY_TABLE_ORDER)); savedTableOrderCache = v; return v ? [...v] : v; } catch (e) { return null; } };
    const saveTableOrder = (tableNames) => { savedTableOrderCache = tableNames ? [...tableNames] : tableNames; try { localStorage.setItem(STORAGE_KEY_TABLE_ORDER, JSON.stringify(tableNames)); } catch (e) { console.error(e); } scheduleSettingsPush(); };
    const getSavedActionOrder = () => { if (savedActionOrderCache !== null) return savedActionOrderCache ? [...savedActionOrderCache] : savedActionOrderCache; try { const v = JSON.parse(localStorage.getItem(STORAGE_KEY_ACTION_ORDER)); savedActionOrderCache = v; return v ? [...v] : v; } catch (e) { return null; } };
    const saveActionOrder = (list) => { savedActionOrderCache = list ? [...list] : list; try { localStorage.setItem(STORAGE_KEY_ACTION_ORDER, JSON.stringify(list)); } catch (e) { console.error(e); } scheduleSettingsPush(); };
    // 性能审查 P3-2:配置内存缓存——一次渲染内 getConfig 被调 8+ 次,避免每次都 JSON.parse;
    // 缓存的是解析后的原始对象,getConfig 每次仍浅拷贝展开(DEFAULT_CONFIG + saved)防止脏写。
    let configCache = null;
    const getConfig = () => {
        try {
            let saved = configCache;
            if (saved === null) {
                saved = JSON.parse(localStorage.getItem(STORAGE_KEY_UI_CONFIG));
                configCache = saved;
            }
            // 配置迁移(16.10.21):液态玻璃时代(16.10.2~12)的「数据库UI风格」下拉,
            // handler 写 saveConfig({dbStyle, dbAppleGlass: val!=='off'})——用户选「透明玻璃
            // (clear)」时也连带把 dbAppleGlass 写成 true。clear 已被删除(16.10.13),
            // 当前版本(16.10.1 基线)注入只认 dbAppleGlass,该残留会让选过液态玻璃的用户
            // 误注入苹果毛玻璃 → 持续卡顿(实机报告:用过液态玻璃的用户卡,没用过的不卡)。
            // 迁移:dbStyle==='clear' 的残留一律视为关闭,并一次性写回 localStorage,
            // 让设置界面开关也同步显示关闭(避免「开关显示开但不生效」的困惑);
            // dbStyle==='apple' 或手动开开关的真苹果用户不受影响(保持原值)。
            if (saved && saved.dbStyle === 'clear' && saved.dbAppleGlass) {
                saved.dbAppleGlass = false;
                try { localStorage.setItem(STORAGE_KEY_UI_CONFIG, JSON.stringify(saved)); } catch (_) {}
            }
            // 迁移(17.3.0):旧「数据库UI苹果风」布尔开关用户(dbAppleGlass=true)迁移到
            // 新的「数据库UI风格」枚举(dbGlassStyle='apple'),香薰衣草/关闭不受影响。
            if (saved && saved.dbAppleGlass === true && !saved.dbGlassStyle) {
                saved.dbGlassStyle = 'apple';
                try { localStorage.setItem(STORAGE_KEY_UI_CONFIG, JSON.stringify(saved)); } catch (_) {}
            }
            return { ...DEFAULT_CONFIG, ...saved };
        } catch (e) { return DEFAULT_CONFIG; }
    };
    // 设置写不进 localStorage（最常见是浏览器存储满了，手机上多个脚本/扩展共用 5MB 时容易发生）时：
    // 1) 先腾出前端自己的高亮快照缓存（它只是冷启动兜底，内存里还有一份）再试一次；
    // 2) 仍失败就把新设置留在内存里，本次打开页面期间照常生效，并提示一次刷新后会恢复。
    // 旧实现吞掉异常后把 configCache 清空，下一次 getConfig 又读回旧值——
    // 表现为「开关点了会动，但功能没开，再打开设置又是关的」（V17.8.2 用户反馈）。
    let configWriteWarned = false;
    const saveConfig = (newConfig) => {
        const current = getConfig();
        const merged = { ...current, ...newConfig };
        let persisted = false;
        let text = null;
        try { text = JSON.stringify(merged); } catch (e) { console.error(e); }
        if (text !== null) {
            try { localStorage.setItem(STORAGE_KEY_UI_CONFIG, text); persisted = true; }
            catch (e1) {
                try {
                    localStorage.removeItem(STORAGE_KEY_LAST_SNAPSHOT);
                    localStorage.setItem(STORAGE_KEY_UI_CONFIG, text);
                    persisted = true;
                } catch (e2) { console.error('[ACU-UI] 设置保存失败:', e2); }
            }
        }
        configCache = persisted ? null : merged;
        if (!persisted && !configWriteWarned) {
            configWriteWarned = true;
            // 提示弹不出来也要把下面的样式应用完、把结果返回给调用方
            try { if (window.toastr) window.toastr.warning('浏览器本地存储已满，设置没能保存：这次打开页面期间仍然有效，刷新后会恢复原样。可以清理一下浏览器里其他脚本/扩展占用的存储再试。', '', { timeOut: 8000 }); } catch (toastErr) { console.warn('[ACU-UI] 提示没弹出来:', toastErr); }
        }
        applyConfigStyles(merged);
        scheduleSettingsPush();
        return persisted;
    };
    
    // M-03 存储缓存补齐：仿 getConfig:335 的 configCache 模式，内存缓存 + save 时失效，消除每 render 5-6 次 JSON.parse
    let tableHeightsCache = null;
    let tableStylesCache = null;
    let dashConfigCache = null;
    let hiddenTablesCache = null;
    let savedTableOrderCache = null;
    let savedActionOrderCache = null;
    let reverseTablesCache = null;
    const getTableHeights = () => { if (tableHeightsCache !== null) return { ...tableHeightsCache }; try { const v = JSON.parse(localStorage.getItem(STORAGE_KEY_TABLE_HEIGHTS)) || {}; tableHeightsCache = v; return { ...v }; } catch (e) { return {}; } };
    const saveTableHeights = (heights) => { tableHeightsCache = heights ? { ...heights } : null; try { localStorage.setItem(STORAGE_KEY_TABLE_HEIGHTS, JSON.stringify(heights)); } catch (e) { console.error(e); } };
    const getTableStyles = () => { if (tableStylesCache !== null) return { ...tableStylesCache }; try { const v = JSON.parse(localStorage.getItem(STORAGE_KEY_TABLE_STYLES)) || {}; tableStylesCache = v; return { ...v }; } catch (e) { return {}; } };
    const saveTableStyles = (styles) => { tableStylesCache = styles ? { ...styles } : null; try { localStorage.setItem(STORAGE_KEY_TABLE_STYLES, JSON.stringify(styles)); } catch (e) { console.error(e); } scheduleSettingsPush(); };
    const getDashConfig = () => { if (dashConfigCache !== null) return { ...dashConfigCache }; try { const v = JSON.parse(localStorage.getItem(STORAGE_KEY_DASH_CONFIG)) || {}; dashConfigCache = v; return { ...v }; } catch (e) { return {}; } };
    const saveDashConfig = (cfg) => { dashConfigCache = cfg ? { ...cfg } : null; try { localStorage.setItem(STORAGE_KEY_DASH_CONFIG, JSON.stringify(cfg)); } catch (e) { console.error(e); } scheduleSettingsPush(); };

    const getReverseOrderTables = () => { if (reverseTablesCache !== null) return [...reverseTablesCache]; try { const v = JSON.parse(localStorage.getItem(STORAGE_KEY_REVERSE_TABLES)) || []; reverseTablesCache = v; return [...v]; } catch (e) { return []; } };
    const saveReverseOrderTables = (list) => { reverseTablesCache = list ? [...list] : list; try { localStorage.setItem(STORAGE_KEY_REVERSE_TABLES, JSON.stringify(list)); } catch (e) { console.error(e); } scheduleSettingsPush(); };
    const getHiddenTables = () => { if (hiddenTablesCache !== null) return [...hiddenTablesCache]; try { const v = JSON.parse(localStorage.getItem(STORAGE_KEY_HIDDEN_TABLES)) || []; hiddenTablesCache = v; return [...v]; } catch (e) { return []; } };
    const saveHiddenTables = (list) => { hiddenTablesCache = list ? [...list] : list; try { localStorage.setItem(STORAGE_KEY_HIDDEN_TABLES, JSON.stringify(list)); } catch (e) { console.error(e); } scheduleSettingsPush(); };
    // M-03 storage 事件同步：跨 tab 修改时失效对应缓存
    // 从没用过分表开关时返回 null（导出 / 同步里就是「没设过」）
    let cardSheetPlansCache = null;
    const readStoredCardSheetPlans = () => {
        if (cardSheetPlansCache) return cardSheetPlansCache;
        try { cardSheetPlansCache = cleanCardSheetPlans(JSON.parse(localStorage.getItem(STORAGE_KEY_CARD_SHEETS))) || null; } catch (_) {}
        return cardSheetPlansCache;
    };
    const getCardSheetPlans = () => readStoredCardSheetPlans() || { autoApplyOnNewChat: true, cards: {} };
    // 返回是否写进了存储；写不进时留在内存里，这次打开页面期间照样生效
    const saveCardSheetPlans = (plans) => {
        cardSheetPlansCache = plans;
        const saved = writeStorageText(STORAGE_KEY_CARD_SHEETS, JSON.stringify(plans));
        scheduleSettingsPush();
        return saved;
    };
    try {
        window.addEventListener('storage', (e) => {
            if (!e || !e.key) return;
            if (e.key === STORAGE_KEY_UI_CONFIG) configCache = null;
            else if (e.key === STORAGE_KEY_TABLE_HEIGHTS) tableHeightsCache = null;
            else if (e.key === STORAGE_KEY_TABLE_STYLES) tableStylesCache = null;
            else if (e.key === STORAGE_KEY_DASH_CONFIG) dashConfigCache = null;
            else if (e.key === STORAGE_KEY_HIDDEN_TABLES) hiddenTablesCache = null;
            else if (e.key === STORAGE_KEY_TABLE_ORDER) savedTableOrderCache = null;
            else if (e.key === STORAGE_KEY_ACTION_ORDER) savedActionOrderCache = null;
            else if (e.key === STORAGE_KEY_REVERSE_TABLES) reverseTablesCache = null;
            else if (e.key === STORAGE_KEY_CARD_SHEETS) cardSheetPlansCache = null;
            else if (e.key === STORAGE_KEY_SYNC_META) mirrorSyncFromOtherTab();
        });
    } catch (_) {}

    // ── 设置的备份、导入与随酒馆保存（V17.8.10）─────────────────────────────
    // 起因：设置只存在浏览器里，自建云酒馆的用户换手机 / 换电脑要重新设一遍。做法源自 弦九 的独立脚本
    // 「可视化DLC · 配置导出与导入」，文件格式和它相同（两边导出的文件互相能导入）。和它不同的地方：
    // 1) 随酒馆保存是自动的：打开一次开关，之后改了设置自动存，别的设备打开酒馆时自动用上；
    // 2) 导入的内容逐项核对，认不出的丢掉：设置里的颜色、数字会直接拼进页面的 HTML / CSS，
    //    别人发来的配置文件不核对就写进去，等于让对方往页面里塞代码。
    const STORAGE_KEY_SYNC_META = 'acu_settings_sync_meta';       // 本机记着的 { on, id, at }，和酒馆里那份比新旧
    const STORAGE_KEY_SYNC_BACKUP = 'acu_settings_before_sync';   // 本机第一次被酒馆那份替换之前的设置，可以换回来
    const SYNC_RECORD_KEY = 'st_acu_visualizer_settings';         // 酒馆 extension_settings 里的键
    const SETTINGS_FILE_FORMAT = 'st-acu-visualizer-config';
    const SETTINGS_FILE_MAX_CHARS = 2 * 1024 * 1024;
    const SETTINGS_PUSH_DELAY_MS = 800;

    const isPlainObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
    // 表名会拿去当对象的键查表：'constructor' 这类对象自带的名字查出来不是空，要挡掉
    const isSafeName = (v) => typeof v === 'string' && v !== '' && v.length <= 200 && !(v in {});
    const cleanMap = (v, cleanVal) => {
        if (!isPlainObj(v)) return undefined;
        const out = {};
        Object.keys(v).forEach((k) => {
            if (!isSafeName(k)) return;
            const c = cleanVal(v[k], k);
            if (c !== undefined) out[k] = c;
        });
        return out;
    };
    const cleanNumber = (min, max) => (v) => {
        const n = (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) ? Number(v) : NaN;
        return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : undefined;
    };
    const cleanBool = (v) => (typeof v === 'boolean' ? v : undefined);
    const cleanOneOf = (list) => (v) => (list.includes(v) ? v : undefined);
    const cleanColor = (v) => (typeof v === 'string' && (/^#[0-9a-f]{6}$/i.test(v) || Object.keys(HIGHLIGHT_COLORS).includes(v)) ? v : undefined);

    // DEFAULT_CONFIG 里的每一项都要在这里有一条（单元测试 settings-sync 会核对），漏了的设置导不出去也同步不了。
    // 例外：dbTransparentMap 已经没有任何地方在用，不带。
    const UI_CONFIG_RULES = {
        theme: cleanOneOf(THEMES.map(t => t.id)),
        fontFamily: cleanOneOf(FONTS.map(f => f.id)),
        cardWidth: cleanNumber(220, 500),
        fontSize: cleanNumber(10, 20),
        optionFontSize: cleanNumber(10, 20),
        dashboardFontSize: cleanNumber(10, 20),
        itemsPerPage: cleanNumber(5, 100),
        highlightNew: cleanBool,
        highlightColor: cleanColor,
        layout: cleanOneOf(['vertical', 'horizontal']),
        limitLongText: cleanBool,
        showDashboard: cleanBool,
        customTitleColor: cleanBool,
        titleColor: cleanColor,
        gridColumns: cleanNumber(0, 4),
        showOptionPanel: cleanBool,
        allowTableEdit: cleanBool,
        clickOptionToAutoSend: cleanBool,
        collapseStyle: cleanOneOf(['bar', 'pill']),
        collapsePosition: cleanOneOf(['left', 'center', 'right']),
        frontendPosition: cleanOneOf(['bottom', 'message']),
        floatBall: cleanBool,
        dashboardPosition: cleanOneOf(['embedded', 'panel']),
        dbAppleGlass: cleanBool,
        dbAccent: cleanOneOf(Object.keys(DB_ACCENTS)),
        dbGlassStyle: cleanOneOf(['off', 'apple', 'lavender']),
        ttPanelMode: cleanOneOf(['fixed', 'scroll']),
        repBoxEnabled: cleanBool,
        repBoxScope: cleanOneOf(['latest', 'all']),
        repBoxPosition: cleanOneOf(['top', 'bottom']),
        overdueHint: cleanBool
    };
    const cleanUiConfig = (v) => {
        if (!isPlainObj(v)) return undefined;
        const out = {};
        Object.keys(UI_CONFIG_RULES).forEach((k) => {
            const c = Object.prototype.hasOwnProperty.call(v, k) ? UI_CONFIG_RULES[k](v[k]) : undefined;
            if (c !== undefined) out[k] = c;
        });
        // 很老的配置：dbStyle 'clear' 时 dbAppleGlass 是连带写上的残留，要当成关闭（见 getConfig 里的迁移）
        if (v.dbStyle === 'clear') out.dbAppleGlass = false;
        return out;
    };
    const cleanNames = (v) => (Array.isArray(v) ? [...new Set(v.filter(isSafeName))].slice(0, 500) : undefined);
    const cleanDashSlot = (v, id) => {
        if (!/^slot_[1-6]_[12]$/.test(id) || !isPlainObj(v)) return undefined;
        const out = {};
        if (typeof v.isEmpty === 'boolean') out.isEmpty = v.isEmpty;
        ['title', 'text', 'card'].forEach((k) => { if (typeof v[k] === 'string') out[k] = v[k].slice(0, 500); });
        if (v.rule === 'kv' || v.rule === 'capsule') out.rule = v.rule;
        if (Array.isArray(v.showCols)) out.showCols = v.showCols.map(cleanNumber(0, 500)).filter(n => n !== undefined);
        const capCol = cleanNumber(0, 500)(v.capCol);
        if (capCol !== undefined) out.capCol = capCol;
        const capCols = cleanNumber(0, 4)(v.capCols);
        if (capCols !== undefined) out.capCols = capCols;
        return out;
    };

    // 角色卡分表方案：{ autoApplyOnNewChat, cards: { 卡: { cardName, states: { 表key: on|off|freeze }, names: { 表key: 表名 }, updatedAt } } }
    // names 是 V17.9.1 加的，独立脚本存的没有；有没有它决定 states 怎么解读（见 savedCardStates），所以没有就保持没有
    const cleanCardPlan = (v) => {
        if (!isPlainObj(v)) return undefined;
        const states = cleanMap(v.states, cleanOneOf(['on', 'off', 'freeze']));
        if (!states || !Object.keys(states).length) return undefined;
        const out = { cardName: typeof v.cardName === 'string' ? v.cardName.slice(0, 200) : '', states };
        if (isPlainObj(v.names)) out.names = cleanMap(v.names, (n, k) => (typeof n === 'string' && states[k] ? n.slice(0, 200) : undefined));
        out.updatedAt = Number.isFinite(v.updatedAt) ? v.updatedAt : 0;
        return out;
    };
    const cleanCardSheetPlans = (v) => (isPlainObj(v) ? { autoApplyOnNewChat: v.autoApplyOnNewChat !== false, cards: cleanMap(v.cards, cleanCardPlan) || {} } : undefined);

    // 每一项设置：怎么核对、怎么读现在生效的值、内存缓存怎么换。
    // deviceOnly = 跟屏幕大小有关，导出文件里有，但不随酒馆同步（电脑上拖出来的面板高度放到手机上没有意义）。
    // read 优先走内存缓存：浏览器存储满时，写不进去的新设置只在内存里，要拿到的是它。
    const SETTINGS_ITEMS = [
        { key: STORAGE_KEY_UI_CONFIG, clean: cleanUiConfig, read: () => { getConfig(); return configCache; }, setCache: (v) => { configCache = v; } },
        { key: STORAGE_KEY_DASH_CONFIG, clean: (v) => cleanMap(v, cleanDashSlot), read: () => getDashConfig(), setCache: (v) => { dashConfigCache = v; } },
        { key: STORAGE_KEY_TABLE_ORDER, clean: cleanNames, read: () => getSavedTableOrder(), setCache: (v) => { savedTableOrderCache = v; } },
        { key: STORAGE_KEY_ACTION_ORDER, clean: (v) => { const l = cleanNames(v); return l && l.filter(id => id.startsWith('acu-btn-')); }, read: () => getSavedActionOrder(), setCache: (v) => { savedActionOrderCache = v; } },
        { key: STORAGE_KEY_TABLE_STYLES, clean: (v) => cleanMap(v, cleanOneOf(['list', 'grid'])), read: () => getTableStyles(), setCache: (v) => { tableStylesCache = v; } },
        { key: STORAGE_KEY_REVERSE_TABLES, clean: cleanNames, read: () => getReverseOrderTables(), setCache: (v) => { reverseTablesCache = v; } },
        { key: STORAGE_KEY_HIDDEN_TABLES, clean: cleanNames, read: () => getHiddenTables(), setCache: (v) => { hiddenTablesCache = v; } },
        { key: STORAGE_KEY_TABLE_HEIGHTS, deviceOnly: true, clean: (v) => cleanMap(v, cleanNumber(200, 1500)), read: () => getTableHeights(), setCache: (v) => { tableHeightsCache = v; } },
        { key: STORAGE_KEY_CARD_SHEETS, clean: cleanCardSheetPlans, read: () => readStoredCardSheetPlans(), setCache: (v) => { cardSheetPlansCache = v; } },
        {
            key: STORAGE_KEY_FLOAT_BALL_POS, deviceOnly: true, setCache: () => {},
            clean: (v) => (isPlainObj(v) && (v.side === 'left' || v.side === 'right') && Number.isFinite(v.y) ? { side: v.side, y: Math.min(1, Math.max(0, v.y)) } : undefined),
            read: () => { try { return JSON.parse(localStorage.getItem(STORAGE_KEY_FLOAT_BALL_POS)); } catch (_) { return null; } }
        }
    ];

    // 现在生效的设置，核对过的一份；从没设过的是 null
    const collectSettings = (includeDeviceOnly) => {
        const out = {};
        SETTINGS_ITEMS.forEach((item) => {
            if (item.deviceOnly && !includeDeviceOnly) return;
            const v = item.read();
            const c = (v === null || v === undefined) ? null : item.clean(v);
            out[item.key] = c === undefined ? null : c;
        });
        return out;
    };
    // 核对外来的一份。null = 恢复默认；类型不对的整项跳过，记进 skipped，本机这一项不动。
    const cleanSettings = (source, includeDeviceOnly) => {
        const items = {};
        let skipped = 0;
        SETTINGS_ITEMS.forEach((item) => {
            if (item.deviceOnly && !includeDeviceOnly) return;
            if (!isPlainObj(source) || !Object.prototype.hasOwnProperty.call(source, item.key)) return;
            let v = source[item.key];
            if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_) { skipped++; return; } }
            if (v === null) { items[item.key] = null; return; }
            const c = item.clean(v);
            if (c === undefined) skipped++;
            else items[item.key] = c;
        });
        return { items, skipped };
    };
    const sameSettings = (a, b) => JSON.stringify(a) === JSON.stringify(b);

    const writeStorageText = (key, text) => {
        try { localStorage.setItem(key, text); return true; } catch (_) {}
        // 和 saveConfig 一样：先腾出前端自己的高亮快照再试一次
        try { localStorage.removeItem(STORAGE_KEY_LAST_SNAPSHOT); localStorage.setItem(key, text); return true; } catch (_) { return false; }
    };
    // 整份换掉设置。写不进存储的那几项留在内存里，这次打开页面期间照样生效；返回是否全部写进去了。
    const writeSettings = (items) => {
        let allSaved = true;
        SETTINGS_ITEMS.forEach((item) => {
            if (!Object.prototype.hasOwnProperty.call(items, item.key)) return;
            const v = items[item.key];
            let saved = true;
            if (v === null) { try { localStorage.removeItem(item.key); } catch (_) {} }
            else saved = writeStorageText(item.key, JSON.stringify(v));
            item.setCache(saved ? null : v);
            if (!saved) allSaved = false;
        });
        return allSaved;
    };
    const refreshAfterSettingsReplaced = () => {
        const config = getConfig();
        // 形态、球的位置都可能变了：先全部收起，下面重绘时按新设置重建
        removeFloatBall();
        if (!config.allowTableEdit) {
            isMultiSelectMode = false;
            pendingDeletes.clear();
            pendingDeleteRowIds.clear();
            selectedRows.clear();
        }
        applyConfigStyles(config);
        renderInterface(false);
        scheduleOverdueCheck(0);
    };

    // ── 随酒馆保存 ──
    // 存在酒馆的 extension_settings 里，跟着酒馆自己的设置一起落盘。酒馆存设置是「整个文件覆盖」：
    // 另一台设备上早先打开、一直没刷新的页面，随便改一下酒馆设置，就会把我们刚存的换回旧的（甚至整条没了）。
    // 所以本机也记着最后一次的编号（at 越大越新），下次打开时两边比：酒馆的新就用酒馆的，本机的新就补存回去。
    // id 是这个酒馆账号第一次打开开关时生成的，之后关了再开也不换：同一个浏览器登录不同酒馆账号时
    // 两边的 id 不同，不能拿 at 比，以酒馆那份为准。
    let syncMetaCache = null;
    const getSyncMeta = () => {
        if (syncMetaCache) return syncMetaCache;
        let v = null;
        try { v = JSON.parse(localStorage.getItem(STORAGE_KEY_SYNC_META)); } catch (_) {}
        syncMetaCache = { on: !!(v && v.on === true), id: v && typeof v.id === 'string' ? v.id : '', at: v && Number.isFinite(v.at) ? v.at : 0 };
        return syncMetaCache;
    };
    const setSyncMeta = (meta) => {
        syncMetaCache = meta;
        writeStorageText(STORAGE_KEY_SYNC_META, JSON.stringify(meta));
    };
    const getTavernStore = () => {
        try {
            const ctx = getHostCtx();
            if (ctx && isPlainObj(ctx.extensionSettings) && typeof ctx.saveSettingsDebounced === 'function') return ctx;
        } catch (_) {}
        return null;
    };
    const asSyncRecord = (v) => (isPlainObj(v) && Number.isFinite(v.at) && typeof v.id === 'string' ? v : null);
    const getSyncRecord = (store) => asSyncRecord(store.extensionSettings[SYNC_RECORD_KEY]);
    const writeSyncRecord = (store, rec, save = true) => {
        store.extensionSettings[SYNC_RECORD_KEY] = { format: SETTINGS_FILE_FORMAT, version: 1, on: rec.on, id: rec.id, at: rec.at, storage: rec.storage };
        if (save) store.saveSettingsDebounced();
    };
    // 用「比两边都大」而不是单纯的当前时间：几台设备的钟不一定准
    const nextSyncStamp = (rec) => Math.max(Date.now(), getSyncMeta().at + 1, rec ? rec.at + 1 : 0);

    // force：服务器上确认是旧的 / 没有了，内存里的虽然一样也要再存一次
    const pushSettingsToTavern = (force = false) => {
        const meta = getSyncMeta();
        const store = getTavernStore();
        if (!meta.on || !store) return false;
        const rec = getSyncRecord(store);
        const storage = collectSettings(false);
        if (!force && rec && rec.on === true && rec.id === meta.id && sameSettings(rec.storage, storage)) {
            if (rec.at !== meta.at) setSyncMeta({ ...meta, at: rec.at });
            return true;
        }
        const at = nextSyncStamp(rec);
        writeSyncRecord(store, { on: true, id: meta.id, at, storage });
        setSyncMeta({ on: true, id: meta.id, at });
        return true;
    };
    let settingsPushTimer = null;
    const scheduleSettingsPush = () => {
        if (!getSyncMeta().on) return;
        if (settingsPushTimer) clearTimeout(settingsPushTimer);
        settingsPushTimer = setTimeout(() => {
            settingsPushTimer = null;
            try { pushSettingsToTavern(); } catch (e) { console.warn('[ACU-UI] 设置没能存进酒馆:', e); }
        }, SETTINGS_PUSH_DELAY_MS);
    };
    // 用酒馆那份换掉本机的。返回 { changed, backedUp }
    const pullSettingsFromRecord = (rec) => {
        const meta = getSyncMeta();
        const { items } = cleanSettings(rec.storage, false);
        const before = collectSettings(false);
        const changed = Object.keys(items).some(k => !sameSettings(items[k], before[k]));
        let backedUp = false, saved = true;
        if (changed) {
            // 本机第一次跟着这份走：原来的设置留一份，用户可以换回来
            if (!meta.on || meta.id !== rec.id) backedUp = writeStorageText(STORAGE_KEY_SYNC_BACKUP, JSON.stringify(before));
            saved = writeSettings(items);
        }
        if (settingsPushTimer) { clearTimeout(settingsPushTimer); settingsPushTimer = null; }
        // 没全写进本机存储时编号记 0：下次打开重新从酒馆取，而不是把本机的旧设置当成新的存回去
        setSyncMeta({ on: true, id: rec.id, at: saved ? rec.at : 0 });
        return { changed, backedUp };
    };
    // 页面打开时对一次。这时酒馆的设置刚从服务器读来，是最新的。
    let syncCheckedOnLoad = false;
    const syncSettingsOnLoad = () => {
        if (syncCheckedOnLoad) return;
        const store = getTavernStore();
        if (!store) return; // 酒馆还没就绪：init 里等到数据库就绪时会再试一次
        syncCheckedOnLoad = true;
        const meta = getSyncMeta();
        const rec = getSyncRecord(store);
        if (!rec) {
            // 本机开着、酒馆里却没有：被别的设备的旧页面覆盖掉了，补存回去
            if (meta.on) pushSettingsToTavern();
            return;
        }
        if (rec.id !== meta.id || rec.at > meta.at) {
            if (rec.on !== true) { if (meta.on || meta.id === rec.id) setSyncMeta({ on: false, id: rec.id, at: rec.at }); return; }
            const r = pullSettingsFromRecord(rec);
            if (r.backedUp) {
                try { if (window.toastr) window.toastr.info('可视化前端：已换成酒馆里保存的设置。这台设备原来的设置可以在「设置 → 备份与同步」里换回。', '', { timeOut: 6000 }); } catch (toastErr) { console.warn('[ACU-UI] 提示没弹出来:', toastErr); }
            }
            return;
        }
        if (meta.on) pushSettingsToTavern();
        else if (rec.on === true) writeSyncRecord(store, { on: false, id: meta.id, at: meta.at, storage: rec.storage });
    };
    // 同一个浏览器的另一个标签页改了设置：本页手里的酒馆设置也换成新的，免得本页下次存酒馆设置时把旧的写回去。
    // 只改内存、不触发保存：本页其他酒馆设置可能是旧的，不能因为我们把整个文件存一遍。
    const mirrorSyncFromOtherTab = () => {
        syncMetaCache = null;
        const store = getTavernStore();
        const meta = getSyncMeta();
        if (!store || !meta.id) return;
        writeSyncRecord(store, { on: meta.on, id: meta.id, at: meta.at, storage: collectSettings(false) }, false);
    };
    // 直接问服务器要最新的一份：页面开了很久的话，内存里的酒馆设置可能早就旧了。
    // 问不到（老版本酒馆 / TT / 断网）返回 null，由调用方退回内存里的。
    const fetchSyncRecord = async (store) => {
        try {
            if (typeof store.getRequestHeaders !== 'function') return null;
            const res = await fetch('/api/settings/get', { method: 'POST', headers: store.getRequestHeaders(), body: '{}', cache: 'no-cache' });
            if (!res.ok) return null;
            const data = await res.json();
            const settings = typeof data.settings === 'string' ? JSON.parse(data.settings) : data.settings;
            return { rec: asSyncRecord(settings && settings.extension_settings && settings.extension_settings[SYNC_RECORD_KEY]) };
        } catch (_) { return null; }
    };
    const adoptServerRecord = (store, rec) => {
        writeSyncRecord(store, rec, false);
        return pullSettingsFromRecord(rec);
    };

    // ── 导出 / 导入 ──
    const buildSettingsFile = () => JSON.stringify({ format: SETTINGS_FILE_FORMAT, version: 1, exportedAt: new Date().toISOString(), frontendVersion: EXT_VERSION, storage: collectSettings(true) }, null, 2);
    const parseSettingsFile = (input) => {
        let text = String(input === null || input === undefined ? '' : input);
        if (text.length > SETTINGS_FILE_MAX_CHARS) return { ok: false, error: '内容太大了，不像是前端的设置文件' };
        text = text.replace(/^\uFEFF/, '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
        if (!text) return { ok: false, error: '没有内容' };
        let data;
        try { data = JSON.parse(text); } catch (_) { return { ok: false, error: '读不懂这段内容，可能没有复制完整' }; }
        if (!isPlainObj(data)) return { ok: false, error: '这不是前端的设置' };
        const { items, skipped } = cleanSettings(isPlainObj(data.storage) ? data.storage : data, true);
        if (!Object.keys(items).length) {
            // 只有「界面设置」那一段（有人会直接复制 acu_ui_config_v18 的值）：叠在现有设置上
            const ui = cleanUiConfig(data);
            if (!Object.keys(ui).length) return { ok: false, error: '里面没有找到前端的设置' };
            items[STORAGE_KEY_UI_CONFIG] = { ...(cleanUiConfig(getConfig()) || {}), ...ui };
        }
        return { ok: true, items, skipped };
    };
    // 「允许手动编辑表格」是防误改的保险，不跟着别人的文件走：导入前是什么，导入后还是什么
    const importSettings = (items) => {
        const editBefore = getConfig().allowTableEdit === true;
        let editHeld = false;
        const next = { ...items };
        if (Object.prototype.hasOwnProperty.call(next, STORAGE_KEY_UI_CONFIG)) {
            const ui = next[STORAGE_KEY_UI_CONFIG];
            editHeld = !!ui && ui.allowTableEdit === true && !editBefore;
            if (ui || editBefore) next[STORAGE_KEY_UI_CONFIG] = { ...(ui || {}), allowTableEdit: editBefore };
        }
        // 分表方案按卡合并：别人的文件里没有的卡，本机记的留着
        if (Object.prototype.hasOwnProperty.call(next, STORAGE_KEY_CARD_SHEETS)) {
            const plans = next[STORAGE_KEY_CARD_SHEETS];
            if (plans) next[STORAGE_KEY_CARD_SHEETS] = { ...plans, cards: { ...getCardSheetPlans().cards, ...plans.cards } };
            else delete next[STORAGE_KEY_CARD_SHEETS];
        }
        const saved = writeSettings(next);
        scheduleSettingsPush();
        return { saved, editHeld };
    };

    const copyPlainText = async (text, host) => {
        try {
            if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
        } catch (_) {}
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', 'readonly');
            ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px;';
            host.appendChild(ta);
            ta.focus({ preventScroll: true });
            ta.setSelectionRange(0, text.length);
            const ok = document.execCommand('copy');
            ta.remove();
            return ok === true;
        } catch (_) { return false; }
    };
    const syncStatusText = () => {
        if (!getTavernStore()) return '这个版本的酒馆没有提供保存接口，用下面的导出 / 导入代替';
        return getSyncMeta().on
            ? '已打开。改了设置会自动存进酒馆，别的设备打开（或刷新）酒馆时自动用上'
            : '打开后，用别的手机、电脑打开同一个酒馆时，前端设置自动和这里一样';
    };
    const renderBackupSection = () => {
        const on = getSyncMeta().on;
        let hasBackup = false;
        try { hasBackup = !!localStorage.getItem(STORAGE_KEY_SYNC_BACKUP); } catch (_) {}
        const btn = (id, icon, text, style = '') => `<button type="button" class="acu-btn-block" id="${id}" style="margin:0; padding:10px 8px; font-size:12px; gap:6px; ${style}"><i class="fa-solid ${icon}"></i><span>${text}</span></button>`;
        return `<div class="acu-section-header" data-target="sec-backup"><div class="acu-section-title"><i class="fa-solid fa-cloud"></i> 备份与同步</div><i class="fa-solid fa-chevron-right acu-section-icon"></i></div><div class="acu-section-content" id="sec-backup"><div class="acu-settings-group">
<div class="acu-control-row">
    <div class="acu-label-col">
        <span class="acu-label-main">设置随酒馆保存</span>
        <span class="acu-label-sub" id="sync-status" style="font-weight:normal">${syncStatusText()}</span>
    </div>
    <div class="acu-input-col">
        <label class="acu-switch">
            <input type="checkbox" id="cfg-sync" ${on ? 'checked' : ''} ${getTavernStore() ? '' : 'disabled'}>
            <span class="acu-slider-switch"></span>
        </label>
    </div>
</div>
<div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; padding-top:12px;">
    ${on ? btn('btn-sync-pull', 'fa-cloud-arrow-down', '现在就从酒馆取最新的', 'grid-column:1/-1;') : ''}
    ${hasBackup ? btn('btn-sync-restore', 'fa-rotate-left', '换回这台设备原来的设置', 'grid-column:1/-1;') : ''}
    ${btn('btn-cfg-export', 'fa-download', '导出文件')}
    ${btn('btn-cfg-import', 'fa-upload', '导入文件')}
    ${btn('btn-cfg-copy', 'fa-copy', '复制设置')}
    ${btn('btn-cfg-paste', 'fa-paste', '粘贴导入')}
</div>
<div id="cfg-paste-box" style="display:none; padding-top:8px;">
    <textarea id="cfg-paste-input" rows="4" placeholder="把复制来的设置粘贴到这里" style="width:100%; box-sizing:border-box; padding:8px 10px; border-radius:8px; border:1px solid var(--acu-border); background:var(--acu-input-bg); color:var(--acu-text-main); font-size:12px; line-height:1.45; resize:vertical; outline:none;"></textarea>
    ${btn('btn-cfg-paste-apply', 'fa-check', '导入这段设置', 'margin-top:8px;')}
</div>
<input type="file" id="cfg-file-input" accept=".json,application/json,text/plain" style="display:none;">
<div class="acu-label-sub" style="padding-top:10px; line-height:1.6;">面板高度和悬浮球位置跟屏幕大小有关，只在导出文件里带着，不随酒馆同步。</div>
</div></div>`;
    };
    const bindBackupSection = (dialog) => {
        const { $ } = getCore();
        const say = (type, msg, timeOut = 3000) => { try { if (window.toastr) window.toastr[type](String(msg), '', { timeOut }); } catch (e) { console.warn('[ACU-UI] 提示没弹出来:', e); } };
        let busy = false;
        const run = (fn) => async function() {
            if (busy) return;
            busy = true;
            try { await fn.call(this); }
            catch (e) { console.error('[ACU-UI] 备份与同步操作失败:', e); say('error', '操作失败，详情见浏览器控制台'); }
            finally { busy = false; }
        };
        // 设置整份换了：弹窗里的每个控件都要跟着变，关掉重开，并停在这一节
        const reopen = () => {
            const wasOpen = dialog[0].isConnected;
            dialog.remove();
            refreshAfterSettingsReplaced();
            if (!wasOpen) return; // 等待期间用户自己关了弹窗，不要再弹出来
            showSettingsModal();
            const $head = $('.acu-edit-overlay .acu-section-header[data-target="sec-backup"]').addClass('active');
            $('.acu-edit-overlay #sec-backup').show();
            const content = $('.acu-edit-overlay .acu-settings-content')[0];
            if (content && $head[0]) content.scrollTop += $head[0].getBoundingClientRect().top - content.getBoundingClientRect().top - 12;
        };
        const doImport = (text) => {
            const parsed = parseSettingsFile(text);
            if (!parsed.ok) { say('error', `没有导入：${parsed.error}`, 4000); return; }
            const r = importSettings(parsed.items);
            reopen();
            const notes = [];
            if (parsed.skipped) notes.push(`有 ${parsed.skipped} 项内容不对，保持原样`);
            if (r.editHeld) notes.push('「允许手动编辑表格」没有跟着打开，需要的话自己开');
            if (!r.saved) notes.push('浏览器存储已满，刷新后会恢复原样');
            say(r.saved ? 'success' : 'warning', ['设置已导入', ...notes].join('。'), notes.length ? 6000 : 3000);
        };

        dialog.find('#cfg-sync').on('change', run(async function() {
            const want = $(this).is(':checked');
            const store = getTavernStore();
            if (!store) { $(this).prop('checked', false); return; }
            // 先问服务器：可能别的设备已经打开过，而这个页面是在那之前打开的，内存里还不知道
            const remote = await fetchSyncRecord(store);
            const rec = (remote && remote.rec) || getSyncRecord(store);
            if (want && rec && rec.on === true) {
                const r = adoptServerRecord(store, rec);
                reopen();
                say('info', r.changed ? '酒馆里已经有另一台设备存的设置，已换成那一份。这台设备原来的可以点「换回」。' : '已打开，和酒馆里的设置一致。', 5000);
                return;
            }
            const at = nextSyncStamp(rec);
            if (want) {
                const id = rec ? rec.id : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
                writeSyncRecord(store, { on: true, id, at, storage: collectSettings(false) });
                setSyncMeta({ on: true, id, at });
            } else {
                if (settingsPushTimer) { clearTimeout(settingsPushTimer); settingsPushTimer = null; }
                const id = rec ? rec.id : getSyncMeta().id;
                writeSyncRecord(store, { on: false, id, at, storage: collectSettings(false) });
                setSyncMeta({ on: false, id, at });
            }
            reopen();
            say('success', want ? '已打开：这台设备现在的设置已交给酒馆保存，别的设备打开酒馆时会用上。' : '已关闭：之后各设备各用各的设置。', 4000);
        }));
        dialog.find('#btn-sync-pull').on('click', run(async () => {
            // 刚改完还没来得及存的先存，免得下面拿旧的把它换掉
            if (settingsPushTimer) { clearTimeout(settingsPushTimer); settingsPushTimer = null; pushSettingsToTavern(); }
            const store = getTavernStore();
            const remote = store ? await fetchSyncRecord(store) : null;
            if (!remote) { say('warning', '没能从酒馆读到设置。刷新页面也会自动取最新的。', 4000); return; }
            const meta = getSyncMeta();
            if (!remote.rec || (remote.rec.id === meta.id && remote.rec.at < meta.at)) {
                pushSettingsToTavern(true);
                say('info', '这台设备的设置就是最新的，已重新存进酒馆。');
                return;
            }
            if (remote.rec.on !== true) {
                writeSyncRecord(store, remote.rec, false);
                setSyncMeta({ on: false, id: remote.rec.id, at: remote.rec.at });
                reopen();
                say('info', '另一台设备已经把「设置随酒馆保存」关掉了。', 4000);
                return;
            }
            const r = adoptServerRecord(store, remote.rec);
            if (r.changed) reopen();
            say('success', r.changed ? '已换成酒馆里最新的设置。' : '已经是最新的了。');
        }));
        dialog.find('#btn-sync-restore').on('click', run(async () => {
            let saved = null;
            try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY_SYNC_BACKUP)); } catch (_) {}
            const { items } = cleanSettings(saved, false);
            if (!Object.keys(items).length) { say('warning', '没有找到可以换回的设置。'); return; }
            writeSettings(items);
            scheduleSettingsPush();
            try { localStorage.removeItem(STORAGE_KEY_SYNC_BACKUP); } catch (_) {}
            reopen();
            say('success', getSyncMeta().on ? '已换回这台设备原来的设置。同步还开着，别的设备也会跟着变成这一份。' : '已换回这台设备原来的设置。', 5000);
        }));

        dialog.find('#btn-cfg-export').on('click', run(async () => {
            const d = new Date(), pad = (n) => String(n).padStart(2, '0');
            const url = URL.createObjectURL(new Blob([buildSettingsFile()], { type: 'application/json;charset=utf-8' }));
            const link = document.createElement('a');
            link.href = url;
            link.download = `acu-visualizer-config-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.json`;
            link.style.display = 'none';
            // 挂在弹窗里面：挂到 body 上的话，这次点击会被当成「点了面板外面」，把打开的表格收起来
            dialog[0].appendChild(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 60000);
            say('success', '已导出。没看到下载的话，用「复制设置」。');
        }));
        dialog.find('#btn-cfg-copy').on('click', run(async () => {
            const text = buildSettingsFile();
            if (await copyPlainText(text, dialog[0])) { say('success', '设置已复制，到另一台设备点「粘贴导入」。'); return; }
            dialog.find('#cfg-paste-box').show();
            dialog.find('#cfg-paste-input').val(text).trigger('focus').trigger('select');
            say('info', '浏览器不让自动复制，内容放在下面的框里了，请手动全选复制。', 5000);
        }));
        dialog.find('#btn-cfg-paste').on('click', () => {
            const $box = dialog.find('#cfg-paste-box');
            const show = $box.css('display') === 'none';
            $box.toggle(show);
            if (show) dialog.find('#cfg-paste-input').val('').trigger('focus');
        });
        dialog.find('#btn-cfg-paste-apply').on('click', run(async () => doImport(dialog.find('#cfg-paste-input').val())));
        dialog.find('#btn-cfg-import').on('click', () => { if (!busy) dialog.find('#cfg-file-input').val('')[0].click(); });
        dialog.find('#cfg-file-input').on('change', run(async function() {
            const file = this.files && this.files[0];
            if (!file) return;
            if (file.size > SETTINGS_FILE_MAX_CHARS * 3) { say('error', '没有导入：文件太大了，不像是前端的设置文件', 4000); return; }
            doImport(await file.text());
        }));
    };

    // 高楼层/大数据量下 localStorage 5MB 配额极易打满（纪要表尤甚）。
    // 内存快照优先；localStorage 仅作冷启动兜底，写入失败静默降级。
    let memorySnapshot_ACU = null;
    const SNAPSHOT_LS_MAX_CHARS = 1500000; // ~1.5MB 文本，预留配额给其他配置项
    const loadSnapshot = () => {
        if (memorySnapshot_ACU) return memorySnapshot_ACU;
        try { return JSON.parse(localStorage.getItem(STORAGE_KEY_LAST_SNAPSHOT)); } catch (e) { return null; }
    };
    const saveSnapshot = (data) => {
        if (!data || typeof data !== 'object') return;
        memorySnapshot_ACU = data;
        try {
            const text = JSON.stringify(data);
            if (text && text.length <= SNAPSHOT_LS_MAX_CHARS) {
                localStorage.setItem(STORAGE_KEY_LAST_SNAPSHOT, text);
            } else {
                try { localStorage.removeItem(STORAGE_KEY_LAST_SNAPSHOT); } catch (_) {}
            }
        } catch (e) {
            try { localStorage.removeItem(STORAGE_KEY_LAST_SNAPSHOT); } catch (_) {}
        }
    };

    // 高亮基线推进（ST 数据库 1.2.7 起适配）：数据库的自动填表不再发「填表开始」通知
    // （默认存储模式下从来不发），只在填表结束时发一次表格更新通知。原先只靠填表开始
    // 存快照，自动填表后的高亮会对着很久以前的旧基线，越积越多。
    // 现在每次收到外部更新通知时：若这次数据真的变了，就把「刷新前前端正在显示的数据」
    // 作为新基线；数据没变的通知保留现有高亮；若填表开始已经存过快照，则以它为准。
    let fillStartedSinceUpdate = false;
    const rebaseHighlightBaseline = () => {
        if (fillStartedSinceUpdate) { fillStartedSinceUpdate = false; return; }
        if (isSaving) return; // 前端自己的写入由保存流程负责推进快照
        try {
            const api = getCore().getDB();
            const fresh = api && typeof api.exportTableAsJson === 'function' ? api.exportTableAsJson() : null;
            if (!fresh || typeof fresh !== 'object') return;
            // 还没有基线（切聊天后快照已清空），或前端正在显示的是空数据（页面刚加载、数据库还没
            // 读完聊天；切聊天时数据库会先发一次「已清空」通知）：直接以当前数据建立基线，
            // 不把整张表误标为变化。数据库读完聊天会再发一次通知，之后的填表就能正常高亮。
            if (!loadSnapshot() || !cachedTableData || !auditTableRows(cachedTableData).rows) { saveSnapshot(cloneTableData(fresh)); return; }
            const sheetsText = (data) => JSON.stringify(Object.keys(data).filter(k => k.startsWith('sheet_')).sort().map(k => [k, data[k] && data[k].content]));
            if (sheetsText(fresh) !== sheetsText(cachedTableData)) saveSnapshot(cloneTableData(cachedTableData));
        } catch (_) { /* 读取失败时保留原基线 */ }
    };

    // 单元格编辑成功后只推进内存快照中的目标格，避免下次 diff/排序把用户刚改的行
    // 继续当作变化行；不做全库 JSON/localStorage 写入，避免大表主线程卡顿。
    const patchSnapshotCell = (sheetKey, dataRowIndex, colIndex, value) => {
        try {
            const snapshot = loadSnapshot();
            const sheet = snapshot && snapshot[sheetKey];
            const row = sheet && Array.isArray(sheet.content) ? sheet.content[dataRowIndex + 1] : null;
            if (!Array.isArray(row)) return;
            row[colIndex] = value;
            memorySnapshot_ACU = snapshot;
        } catch (_) {}
    };

    const generateDiffMap = (currentData) => {
        const lastData = loadSnapshot();
        const diffSet = new Set();
        if (!lastData || !currentData) return diffSet;
        // 高楼层保护：单表超过阈值时只标记新增尾部行，跳过逐格比对，
        // 避免鸡尾酒开启后用户堆到高楼层时主线程被 diff 卡死导致纪要表像「无法显示」。
        const HEAVY_ROW_THRESHOLD = 400;
        for (const sheetId in currentData) {
            const newSheet = currentData[sheetId];
            const oldSheet = lastData[sheetId];
            if (!newSheet || !newSheet.name) continue;
            const tableName = newSheet.name;
            const newRows = newSheet.content || [];
            const oldRows = (oldSheet && oldSheet.content) || [];
            if (!oldSheet) {
                newRows.forEach((row, rIdx) => { if (rIdx > 0) diffSet.add(`${tableName}-row-${rIdx-1}`); });
                continue;
            }
            const dataRowCount = Math.max(0, newRows.length - 1);
            if (dataRowCount > HEAVY_ROW_THRESHOLD) {
                if (newRows.length > oldRows.length) {
                    for (let rIdx = oldRows.length; rIdx < newRows.length; rIdx++) {
                        if (rIdx > 0) diffSet.add(`${tableName}-row-${rIdx-1}`);
                    }
                }
                continue;
            }
            newRows.forEach((row, rIdx) => {
                if (rIdx === 0) return;
                const oldRow = oldRows[rIdx];
                if (!oldRow) { diffSet.add(`${tableName}-row-${rIdx-1}`); } else {
                    const colLimit = Math.max(row.length, oldRow.length);
                    for (let cIdx = 1; cIdx < colLimit; cIdx++) {
                        if (String(row[cIdx] ?? '') !== String(oldRow[cIdx] ?? '')) {
                            diffSet.add(`${tableName}-${rIdx-1}-${cIdx}`);
                        }
                    }
                }
            });
        }
        return diffSet;
    };

    // ── 酒馆界面苹果主题（按 Apple Liquid Glass 规范） ──
    // Liquid Glass 只用于顶层导航/输入控件，聊天内容层保持实色，避免给整屏内容
    // 新增 backdrop-filter。ST/TauriTavern 原生已有 SmartTheme 材质变量与局部 blur，
    // 这里只覆盖颜色、边缘高光和内容层表面，保持原有 blurStrength 与 GPU 负载。
    const injectDatabaseStyles = (config) => {
        const { $ } = getCore();
        if (!$) return;
        // ── 数据库新 UI(#acu-app-v2,SP·数据库VIII)苹果毛玻璃模式 ──
        // 开启时把 #acu-app-v2 的 23 个主题 token 全部
        // 覆盖成苹果材料(半透明白 + blur 只给外层容器),关闭即移除、恢复 DB 原主题。
        // DB 侧 applyTheme 会重写 <style id="acu-v2-theme">,但变量声明无 !important,
        // 这里全部带 !important 且 style 后插入,层叠上必定压住 DB 重写。
        // 不依赖任何 class:style 存在=开关开启,移除=恢复;选择器直接挂 #acu-app-v2,
        // DB 异步挂载后规则声明式自动命中,无需 MutationObserver 补挂。
        const $apple = $('#acu-v2-apple');
        const dbStyle = config.dbGlassStyle || 'off';
        if (dbStyle !== 'off') {
            const injectGlass = () => {
                const t = DB_GLASS_TOKENS[dbStyle] || DB_GLASS_TOKENS.apple;
                // accent:apple 随主色调联动,l 薰衣草用固定薰碧绮紫
                const accent = DB_ACCENTS[config.dbAccent] || DB_ACCENTS.blue;
                const ac = dbStyle === 'lavender'
                    ? { accent: t.accent, accent2: t.accent2, onAccent: t.onAccent, glow: t.accentGlow, hover: t.hoverOverlay }
                    : { accent: accent.accent, accent2: accent.accent2, onAccent: '#ffffff', glow: accent.glow, hover: accent.hover };
                const css = `
                    <style id="acu-v2-apple">
                        /* 玻璃材料 token(全 !important 压 DB 侧 applyTheme 重写),按数据库UI风格切换配色 */
                        #acu-app-v2 {
                            --acu-bg-0: ${t.bg0} !important;
                            --acu-bg-1: ${t.bg1} !important;
                            --acu-bg-2: ${t.bg2} !important;
                            --acu-sidebar-bg: ${t.sidebarBg} !important;
                            --acu-hover-overlay: ${ac.hover} !important;
                            --acu-border: ${t.border} !important;
                            --acu-border-2: ${t.border2} !important;
                            --acu-text-1: ${t.text1} !important;
                            --acu-text-2: ${t.text2} !important;
                            --acu-text-3: ${t.text3} !important;
                            --acu-accent: ${ac.accent} !important;
                            --acu-accent-2: ${ac.accent2} !important;
                            --acu-on-accent: ${ac.onAccent} !important;
                            --acu-accent-glow: ${ac.glow} !important;
                            --acu-success: ${t.success} !important;
                            --acu-warning: ${t.warning} !important;
                            --acu-danger: ${t.danger} !important;
                            --acu-font-ui: ${t.fontUi} !important;
                            --acu-font-mono: ${t.fontMono} !important;
                            --acu-radius-lg: ${t.radiusLg} !important;
                            --acu-radius-md: ${t.radiusMd} !important;
                            --acu-radius-sm: ${t.radiusSm} !important;
                            --acu-shadow: ${t.shadow} !important;
                        }
                        /* 毛玻璃只给局部浮层本体(弹窗/抽屉)。子元素零 backdrop-filter:
                           每加一个就是多一个合成层 + 一次对背景的高斯模糊。
                           ⚠️ 全屏容器(shell/.acu-dialog-layer/.acu-v2-drawer-layer/
                           .acu-v2-app__mobile-nav-layer 都是 fixed inset:0 覆盖整个视口的
                           遮罩层)绝不能加 backdrop-filter——整屏每帧 GPU 高斯模糊是卡顿源
                           (用户实机多次确认,16.10.12/16.10.9 已证修复)。blur 只给浮层本体:
                           .acu-v2-drawer 侧边抽屉、.acu-dialog 弹窗卡片。 */
                        #acu-app-v2 .acu-v2-drawer,
                        #acu-app-v2 .acu-dialog {
                            -webkit-backdrop-filter: blur(20px) saturate(180%) !important;
                            backdrop-filter: blur(20px) saturate(180%) !important;
                        }
                        #acu-app-v2 .acu-v2-app__shell,
                        #acu-app-v2 .acu-dialog-layer,
                        #acu-app-v2 .acu-v2-drawer-layer,
                        #acu-app-v2 .acu-v2-app__mobile-nav-layer {
                            -webkit-backdrop-filter: none !important;
                            backdrop-filter: none !important;
                        }
                        /* 亮顶边(光打在材料上):所有玻璃容器——shell/侧栏/弹窗/抽屉都补,
                           否则外壳看起来是「普通边框」而不是被光照亮的材料 */
                        #acu-app-v2 .acu-v2-app__shell,
                        #acu-app-v2 .acu-dialog,
                        #acu-app-v2 .acu-v2-drawer,
                        #acu-app-v2 .acu-panel,
                        #acu-app-v2 .acu-v2-app__theme-menu {
                            border-top: 1px solid rgba(255, 255, 255, 0.7) !important;
                        }
                        #acu-app-v2 .acu-v2-sidebar--desktop { border-right: 1px solid rgba(255, 255, 255, 0.4) !important; }
                        #acu-app-v2 .acu-v2-app__header { border-bottom: 1px solid rgba(255, 255, 255, 0.45) !important; }
                        /* 内层面板:比 shell 实一档但保持可见透明(0.80),让 shell 的模糊
                           透出来形成毛玻璃感;柔和投影(0.10/y 6px)从 shell 上浮起。
                           太实(0.85+)会退化成白卡,毛玻璃质感消失。 */
                        #acu-app-v2 .acu-panel,
                        #acu-app-v2 .acu-v2-app__theme-menu {
                            background: rgba(255, 255, 255, 0.8) !important;
                            -webkit-backdrop-filter: none !important;
                            backdrop-filter: none !important;
                            box-shadow: 0 6px 18px rgba(0, 0, 0, 0.1), 0 1px 3px rgba(0, 0, 0, 0.05) !important;
                        }
                        /* 浮层:半透明保持玻璃感(0.82,别做实色),投影更深压住遮罩 */
                        #acu-app-v2 .acu-dialog,
                        #acu-app-v2 .acu-v2-drawer {
                            background: rgba(255, 255, 255, 0.82) !important;
                            box-shadow: 0 16px 48px rgba(0, 0, 0, 0.18), 0 2px 8px rgba(0, 0, 0, 0.08) !important;
                        }
                        /* 表格:表头加极淡底与 shell 区分,行分隔线用淡灰(不再是隐形白边) */
                        #acu-app-v2 .acu-v2-form-fill-page__table-wrap th {
                            background: rgba(0, 0, 0, 0.03) !important;
                            border-bottom: 1px solid rgba(0, 0, 0, 0.08) !important;
                        }
                        #acu-app-v2 .acu-v2-form-fill-page__table-wrap td {
                            border-bottom: 1px solid rgba(0, 0, 0, 0.05) !important;
                        }
                        /* 仪表盘健康卡:面板同款浮起 */
                        #acu-app-v2 .acu-dashboard-page__health-item {
                            background: rgba(255, 255, 255, 0.8) !important;
                            box-shadow: 0 2px 8px rgba(0, 0, 0, 0.07) !important;
                        }
                        /* 弹层遮罩轻压暗 + 模糊,替掉 DB 默认纯色压暗 */
                        #acu-app-v2 .acu-dialog-layer { background: rgba(0, 0, 0, 0.18) !important; }
                        #acu-app-v2 .acu-v2-drawer-layer { background: rgba(0, 0, 0, 0.14) !important; }
                        /* 不支持 backdrop-filter:提实浅色背景保证可读(@supports 与
                           prefers-reduced-transparency 选择器集合与主规则完全一致) */
                        @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
                            #acu-app-v2 .acu-v2-app__shell,
                            #acu-app-v2 .acu-dialog-layer,
                            #acu-app-v2 .acu-v2-drawer-layer,
                            #acu-app-v2 .acu-v2-app__mobile-nav-layer {
                                background: #f5f5f7 !important;
                                -webkit-backdrop-filter: none !important;
                                backdrop-filter: none !important;
                            }
                            #acu-app-v2 .acu-panel,
                            #acu-app-v2 .acu-dialog,
                            #acu-app-v2 .acu-v2-drawer,
                            #acu-app-v2 .acu-v2-app__theme-menu {
                                background: #ffffff !important;
                            }
                        }
                        @media (prefers-reduced-transparency: reduce) {
                            #acu-app-v2 .acu-v2-app__shell,
                            #acu-app-v2 .acu-dialog-layer,
                            #acu-app-v2 .acu-v2-drawer-layer,
                            #acu-app-v2 .acu-v2-app__mobile-nav-layer {
                                background: #f5f5f7 !important;
                                -webkit-backdrop-filter: none !important;
                                backdrop-filter: none !important;
                            }
                            #acu-app-v2 .acu-panel,
                            #acu-app-v2 .acu-dialog,
                            #acu-app-v2 .acu-v2-drawer,
                            #acu-app-v2 .acu-v2-app__theme-menu {
                                background: #ffffff !important;
                            }
                        }
                    </style>
                `;
                if ($apple.length) $apple.replaceWith(css); else $('head').append(css);
            };
            injectGlass();
            return;
        } else {
            $apple.remove();
        }
    };

    const applyConfigStyles = (config) => {
        const { $ } = getCore();
        if (!$) return;
        const $wrapper = $('.acu-wrapper');
        const $embedded = $('.acu-embedded-options-container .acu-option-panel');
        const fontVal = FONTS.find(f => f.id === config.fontFamily)?.val || FONTS[0].val;
        $('#acu-dynamic-font').remove();
        $('head').append(`
            <style id="acu-dynamic-font">
                .acu-wrapper, .acu-edit-dialog, .acu-cell-menu, .acu-nav-container, .acu-data-card, .acu-panel-title, .acu-settings-label, .acu-checkbox-label, .acu-btn-block, .acu-nav-btn, .acu-dash-card, .acu-quick-view-card, .acu-option-panel, .acu-opt-btn, .acu-opt-header, .acu-nice-select, .acu-edit-dialog select, .acu-edit-dialog input, .acu-edit-dialog textarea, .acu-close-pill, .acu-embedded-dashboard-container, .acu-embedded-options-container, .acu-embedded-replaced-container {
                    font-family: ${fontVal} !important;
                }
            </style>
        `);
        
        let colorVal = HIGHLIGHT_COLORS[config.highlightColor];
        if (!colorVal && config.highlightColor && String(config.highlightColor).startsWith('#')) {
            colorVal = { main: config.highlightColor, bg: config.highlightColor + '1a' };
        }
        colorVal = colorVal || HIGHLIGHT_COLORS.orange;
        let titleColorVal = 'var(--acu-text-main)';
        if (config.customTitleColor) {
             const tRaw = config.titleColor;
             if (tRaw && String(tRaw).startsWith('#')) {
                 titleColorVal = tRaw;
             } else {
                 titleColorVal = (HIGHLIGHT_COLORS[tRaw] || HIGHLIGHT_COLORS.orange).main;
             }
        }
        const gridCols = config.gridColumns > 0 ? `repeat(${config.gridColumns}, 1fr)` : 'repeat(auto-fill, minmax(110px, 1fr))';
        
        const cssProps = { 
            '--acu-card-width': `${config.cardWidth}px`, 
            '--acu-font-size': `${config.fontSize}px`,
            '--acu-opt-font-size': `${config.optionFontSize || 13}px`,
            '--acu-dash-font-size': `${config.dashboardFontSize || 13}px`,
            '--acu-highlight': colorVal.main,
            '--acu-highlight-bg': colorVal.bg,
            '--acu-accent': colorVal.main,
            '--acu-title-color': titleColorVal,
            '--acu-nav-cols': gridCols
        };
        
        if ($wrapper.length) {
            $wrapper.removeClass(THEMES.map(t => `acu-theme-${t.id}`).join(' '));
            $wrapper.addClass(`acu-theme-${config.theme}`);
            $wrapper.css(cssProps);
            const $display = $('.acu-data-display');
            $display.removeClass('acu-layout-vertical acu-layout-horizontal').addClass(`acu-layout-${config.layout}`);
        }

        if ($embedded.length) {
             $embedded.removeClass(THEMES.map(t => `acu-theme-${t.id}`).join(' '));
             $embedded.addClass(`acu-theme-${config.theme}`);
             $embedded.css(cssProps);
        }
        const $embDash = $('.acu-embedded-dashboard-container');
        if ($embDash.length) {
             $embDash.removeClass(THEMES.map(t => `acu-theme-${t.id}`).join(' '));
             $embDash.addClass(`acu-theme-${config.theme}`);
             $embDash.css(cssProps);
        }

        if (isFloatMode(config) && document.getElementById('acu-float-ball')) {
            const win = document.getElementById('acu-float-options');
            if (win) { win.className = win.className.replace(/acu-theme-[a-zA-Z0-9_-]+/, `acu-theme-${config.theme}`); }
            applyFloatState();
        }

        injectDatabaseStyles(config);
    };

    const addStyles = () => {
        const { $ } = getCore();
        if (!$) return;
        // M-02 非阻塞字体加载：@import 会阻塞首绘，改用 <link> 异步加载 + font-display:swap
        if (!document.getElementById(`${SCRIPT_ID}-font-link`)) {
            const lk = document.createElement('link');
            lk.id = `${SCRIPT_ID}-font-link`;
            lk.rel = 'stylesheet';
            lk.href = 'https://fonts.loli.net/css2?family=Long+Cang&family=Ma+Shan+Zheng&family=Noto+Sans+SC:wght@400;700&family=Noto+Serif+SC:wght@400;700&family=ZCOOL+KuaiLe&family=Zhi+Mang+Xing&display=swap';
            document.head.appendChild(lk);
        }
        $(`#${SCRIPT_ID}-styles`).remove();
        let themeCss = '';
        Object.keys(THEME_VARS).forEach(k => {
            const t = THEME_VARS[k];
            themeCss += `.acu-theme-${k} { --acu-bg-nav: ${t.bgNav}; --acu-bg-panel: ${t.bgPanel}; --acu-border: ${t.border}; --acu-text-main: ${t.textMain}; --acu-ui-color: ${t.uiColor || t.textMain}; --acu-text-sub: ${t.textSub}; --acu-btn-bg: ${t.btnBg}; --acu-btn-hover: ${t.btnHover}; --acu-btn-active-bg: ${t.btnActiveBg}; --acu-btn-active-text: ${t.btnActiveText}; --acu-table-head: ${t.tableHead}; --acu-table-hover: ${t.tableHover}; --acu-shadow: ${t.shadow}; --acu-card-bg: ${t.cardBg}; --acu-badge-bg: ${t.badgeBg}; --acu-menu-bg: ${t.menuBg}; --acu-menu-text: ${t.menuText}; --acu-input-bg: ${t.inputBg}; --acu-overlay-bg: ${t.overlayBg}; }\n`;
        });

        const styles = `
            <style id="${SCRIPT_ID}-styles">
                /* 字体已由上方 <link> 非阻塞加载，此处不再 @import */

                /* 选项面板容器：脱离父级（ST 消息块 .mes_block）的 flex/对齐影响，避免窄屏/平板上被右靠。
                   注意：display 不加 !important，否则会压掉 jQuery .hide() 的内联 display:none（发送后隐藏面板）。 */
                .acu-embedded-options-container {
                    display: block;
                    flex: 0 0 auto !important;
                    width: 100% !important;
                    max-width: 100% !important;
                    margin-left: 0 !important;
                    margin-right: auto !important;
                    box-sizing: border-box !important;
                }
                /* 窄屏（≤480px 手机）才单列；iPad 竖屏（768px）保留 3 列居中，避免整行右靠 */
                @media (max-width: 480px) {
                    .acu-embedded-options-container .acu-opt-btn {
                        width: 100% !important;
                        flex: 0 0 100% !important;
                        max-width: 100% !important;
                    }
                }
                /* 苹果设计主题：毛玻璃材料增强 + 降级兜底 */
                .acu-theme-apple .acu-nav-container,
                .acu-theme-apple .acu-data-display,
                .acu-theme-apple.acu-embedded-options-container,
                .acu-theme-apple.acu-embedded-options-container .acu-option-panel,
                .acu-theme-apple.acu-embedded-options-container .acu-opt-ctrl-bar,
                .acu-theme-apple.acu-embedded-options-container .acu-opt-content-wrapper {
                    -webkit-backdrop-filter: blur(20px) saturate(180%) !important;
                    backdrop-filter: blur(20px) saturate(180%) !important;
                }
                /* 亮顶边（光打在材料上）：只给导航栏/数据面板加；选项容器保留自身圆角 border，
                   不在其上加亮边，避免「方形边框罩住圆角按钮」。 */
                .acu-theme-apple .acu-nav-container,
                .acu-theme-apple .acu-data-display {
                    border-top: 1px solid rgba(255, 255, 255, 0.65) !important;
                    border-left: 1px solid rgba(255, 255, 255, 0.4) !important;
                }
                /* 不支持 backdrop-filter 时提实背景，保证文字可读（对应 prefers-reduced-transparency 精神） */
                @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
                    .acu-theme-apple .acu-nav-container,
                    .acu-theme-apple .acu-data-display,
                    .acu-theme-apple.acu-embedded-options-container,
                    .acu-theme-apple.acu-embedded-options-container .acu-option-panel,
                    .acu-theme-apple.acu-embedded-options-container .acu-opt-ctrl-bar,
                    .acu-theme-apple.acu-embedded-options-container .acu-opt-content-wrapper {
                        background: #f5f5f7 !important;
                        -webkit-backdrop-filter: none !important;
                        backdrop-filter: none !important;
                    }
                    .acu-theme-apple .acu-data-card {
                        background: #ffffff !important;
                    }
                }
                /* prefers-reduced-transparency：降低毛玻璃透明度（材料更实） */
                @media (prefers-reduced-transparency: reduce) {
                    .acu-theme-apple .acu-nav-container,
                    .acu-theme-apple .acu-data-display,
                    .acu-theme-apple.acu-embedded-options-container,
                    .acu-theme-apple.acu-embedded-options-container .acu-option-panel,
                    .acu-theme-apple.acu-embedded-options-container .acu-opt-ctrl-bar,
                    .acu-theme-apple.acu-embedded-options-container .acu-opt-content-wrapper {
                        background: #f5f5f7 !important;
                        -webkit-backdrop-filter: none !important;
                        backdrop-filter: none !important;
                    }
                    /* 与 @supports 兜底一致并补齐：减透明时弹窗/详情卡也要提实 */
                    .acu-edit-dialog.acu-theme-apple { background-color: #f5f5f7 !important; -webkit-backdrop-filter: none !important; backdrop-filter: none !important; }
                    .acu-edit-dialog.acu-theme-apple textarea,
                    .acu-edit-dialog.acu-theme-apple input:not([type="checkbox"]):not([type="radio"]):not([type="color"]),
                    .acu-edit-dialog.acu-theme-apple select { background-color: #ffffff !important; }
                    .acu-quick-view-card.acu-theme-apple { background: #f5f5f7 !important; -webkit-backdrop-filter: none !important; backdrop-filter: none !important; }
                    .acu-quick-view-card.acu-theme-apple .acu-quick-view-header { background: #ffffff !important; }
                    .acu-quick-view-card.acu-theme-apple .acu-full-item,
                    .acu-quick-view-card.acu-theme-apple .acu-grid-item { background: #ffffff !important; }
                }

                /* ── 粉白磨砂 ──
                   材料机制与苹果主题同源（半透明底 + backdrop-filter + 亮顶边），色相挪到暖粉。
                   白为主体：面和卡片一律高透明度白；粉只出现在边框微光、hover、激活、徽章上。 */
                /* 毛玻璃只给外层容器。卡片不单独给 backdrop-filter：每张卡各自起一个
                   合成层，会逐张对背景做 20px 高斯模糊，实测 20 行一页的 insert+layout
                   从 1.5ms 涨到 10.3ms。卡片在被模糊过的容器里，靠自身半透明白底就有
                   玻璃质感，不需要自己再模糊一遍背景。 */
                .acu-theme-blushglass .acu-nav-container,
                .acu-theme-blushglass .acu-data-display,
                .acu-theme-blushglass.acu-embedded-options-container,
                .acu-theme-blushglass.acu-embedded-options-container .acu-option-panel,
                .acu-theme-blushglass.acu-embedded-options-container .acu-opt-ctrl-bar,
                .acu-theme-blushglass.acu-embedded-options-container .acu-opt-content-wrapper {
                    -webkit-backdrop-filter: blur(20px) saturate(170%) !important;
                    backdrop-filter: blur(20px) saturate(170%) !important;
                }
                /* 白与「磨砂」的平衡点：白底不透明度太低（<0.7）会被背后深色/彩色聊天背景
                   透上来染色，整片泛褐泛绿，白就不是主体了；垫死不透明白底又会把玻璃质感
                   彻底杀掉，背后什么都透不出来，就不叫磨砂了。这里取 0.8 上下 —— 高饱和
                   blur 仍能把背后揉成柔光，白又足够压住色偏。不要再往任何一边推。 */
                .acu-theme-blushglass.acu-embedded-options-container {
                    /* 选项容器自身透明但带 backdrop-filter，内边距那一圈会直接透出聊天内容，
                       和里面的面板色不接。给它同样的白底色补上。 */
                    background: rgba(255, 252, 253, 0.8) !important;
                    /* 容器有了可见背景就必须跟内部 .acu-option-panel 的 12px 圆角对齐，
                       否则半透明白底是尖角正方形、里面却包着圆角面板——和苹果主题当初
                       踩的「方形边框罩圆角」是同一类错。 */
                    border-radius: 12px !important;
                }
                /* 边框用淡粉而不是亮白：白已经是主体面色，白边压在白底上等于隐形，
                   分界只能交给粉——正好落在「粉色点缀」的用法上。 */
                .acu-theme-blushglass .acu-nav-container,
                .acu-theme-blushglass .acu-data-display {
                    border: 1px solid rgba(232, 107, 154, 0.22) !important;
                    border-top-color: rgba(232, 107, 154, 0.3) !important;
                }
                /* 卡片：白底磨砂 + 粉边；hover 时粉再明显一档 */
                .acu-theme-blushglass .acu-data-card {
                    border: 1px solid rgba(232, 107, 154, 0.2) !important;
                }
                .acu-theme-blushglass .acu-data-card:hover {
                    border-color: rgba(232, 107, 154, 0.35) !important;
                    box-shadow: 0 6px 22px rgba(209, 86, 138, 0.16) !important;
                }
                /* 卡片头：白磨砂上用极淡粉实线分隔，圆角对齐卡片 12px 免得四角鼓出来 */
                .acu-theme-blushglass .acu-card-header {
                    background: rgba(255, 245, 249, 0.55) !important;
                    border-bottom: 1px solid rgba(232, 107, 154, 0.16) !important;
                    border-radius: 12px 12px 0 0 !important;
                }
                /* 行分隔线：淡粉实线，替掉默认的灰虚线 */
                .acu-theme-blushglass .acu-inline-item,
                .acu-theme-blushglass .acu-full-item,
                .acu-theme-blushglass .acu-grid-item {
                    border-color: rgba(232, 107, 154, 0.14) !important;
                }
                .acu-theme-blushglass .acu-inline-item {
                    border-bottom-style: solid !important;
                }
                /* 按钮 hover：淡粉底 + 粉边，激活态才用实心粉 */
                .acu-theme-blushglass .acu-nav-btn:hover,
                .acu-theme-blushglass .acu-opt-btn:hover,
                .acu-theme-blushglass .acu-action-btn:hover {
                    border-color: rgba(232, 107, 154, 0.42) !important;
                    background: rgba(255, 240, 246, 0.92) !important;
                }
                /* 设置弹窗/详情弹窗：白磨砂材料化，粉只留在边缘微光 */
                .acu-edit-dialog.acu-theme-blushglass,
                .acu-quick-view-card.acu-theme-blushglass {
                    background: rgba(255, 252, 253, 0.75) !important;
                    -webkit-backdrop-filter: blur(24px) saturate(175%) !important;
                    backdrop-filter: blur(24px) saturate(175%) !important;
                    /* 边框同样用淡粉：白边在白底（尤其 @supports 兜底提实成 #fffafc 之后）
                       等于隐形，弹窗会缺上边和左边。 */
                    border: 1px solid rgba(232, 107, 154, 0.24) !important;
                    border-top-color: rgba(232, 107, 154, 0.3) !important;
                    color: #3d2b33 !important;
                }
                .acu-quick-view-card.acu-theme-blushglass .acu-quick-view-header {
                    background: rgba(255, 245, 249, 0.6) !important;
                    border-bottom: 1px solid rgba(232, 107, 154, 0.18) !important;
                }
                .acu-edit-overlay.acu-theme-blushglass,
                .acu-quick-view-overlay.acu-theme-blushglass {
                    background: rgba(120, 60, 85, 0.26) !important;
                    /* 遮罩层(fixed 全屏)不 blur——全屏每帧高斯模糊是卡顿源(性能审查第4轮 explore-57),
                       毛玻璃由弹窗卡片本体 blur 承担 */
                    -webkit-backdrop-filter: none !important;
                    backdrop-filter: none !important;
                }
                /* 不支持 backdrop-filter 时提实背景（偏白，粉只留边），保证文字可读 */
                @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
                    .acu-theme-blushglass .acu-nav-container,
                    .acu-theme-blushglass .acu-data-display,
                    .acu-theme-blushglass.acu-embedded-options-container,
                    .acu-theme-blushglass.acu-embedded-options-container .acu-option-panel,
                    .acu-theme-blushglass.acu-embedded-options-container .acu-opt-ctrl-bar,
                    .acu-theme-blushglass.acu-embedded-options-container .acu-opt-content-wrapper {
                        background: #fffafc !important;
                        -webkit-backdrop-filter: none !important;
                        backdrop-filter: none !important;
                    }
                    .acu-theme-blushglass .acu-data-card,
                    .acu-theme-blushglass .acu-dash-card { background: #ffffff !important; }
                    .acu-edit-dialog.acu-theme-blushglass,
                    .acu-quick-view-card.acu-theme-blushglass { background: #fffafc !important; }
                }
                /* prefers-reduced-transparency：材料提实。
                   选择器集合要和上面 @supports 的一致——只提实外层容器、里面的卡片和弹窗
                   仍是半透明的话，用户明确要求的「减少透明」只被兑现了一半。 */
                @media (prefers-reduced-transparency: reduce) {
                    .acu-theme-blushglass .acu-nav-container,
                    .acu-theme-blushglass .acu-data-display,
                    .acu-theme-blushglass.acu-embedded-options-container,
                    .acu-theme-blushglass.acu-embedded-options-container .acu-option-panel,
                    .acu-theme-blushglass.acu-embedded-options-container .acu-opt-ctrl-bar,
                    .acu-theme-blushglass.acu-embedded-options-container .acu-opt-content-wrapper {
                        background: #fffafc !important;
                        -webkit-backdrop-filter: none !important;
                        backdrop-filter: none !important;
                    }
                    .acu-theme-blushglass .acu-data-card,
                    .acu-theme-blushglass .acu-dash-card {
                        background: #ffffff !important;
                        -webkit-backdrop-filter: none !important;
                        backdrop-filter: none !important;
                    }
                    .acu-edit-dialog.acu-theme-blushglass,
                    .acu-quick-view-card.acu-theme-blushglass {
                        background: #fffafc !important;
                        -webkit-backdrop-filter: none !important;
                        backdrop-filter: none !important;
                    }
                }

                /* ── 香薰衣草(薰碧绮紫)── 磨砂弹窗/详情弹窗:白紫磨砂 + 淡紫边,
                   遮罩层不 blur(全屏每帧高斯模糊是卡顿源),毛玻璃由弹窗卡片本体 blur 承担 */
                .acu-edit-dialog.acu-theme-lavender,
                .acu-quick-view-card.acu-theme-lavender {
                    background: rgba(251, 248, 255, 0.75) !important;
                    -webkit-backdrop-filter: blur(24px) saturate(175%) !important;
                    backdrop-filter: blur(24px) saturate(175%) !important;
                    border: 1px solid rgba(199, 163, 255, 0.28) !important;
                    border-top-color: rgba(199, 163, 255, 0.35) !important;
                    color: #2E163D !important;
                }
                .acu-quick-view-card.acu-theme-lavender .acu-quick-view-header {
                    background: rgba(242, 235, 247, 0.6) !important;
                    border-bottom: 1px solid rgba(199, 163, 255, 0.18) !important;
                }
                .acu-edit-overlay.acu-theme-lavender,
                .acu-quick-view-overlay.acu-theme-lavender {
                    background: rgba(68, 39, 96, 0.26) !important;
                    -webkit-backdrop-filter: none !important;
                    backdrop-filter: none !important;
                }
                /* 不支持 backdrop-filter 时提实背景,保证文字可读 */
                @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
                    .acu-edit-dialog.acu-theme-lavender,
                    .acu-quick-view-card.acu-theme-lavender { background: #FBF8FF !important; }
                }
                @media (prefers-reduced-transparency: reduce) {
                    .acu-edit-dialog.acu-theme-lavender,
                    .acu-quick-view-card.acu-theme-lavender {
                        background: #FBF8FF !important;
                        -webkit-backdrop-filter: none !important;
                        backdrop-filter: none !important;
                    }
                }

                /* ── 克劳德风（Anthropic 设计系统）──
                   官方规范的三条硬性特征，靠 THEME_VARS 的色值给不到，必须在这里补：
                   1) 以边框代阴影（design-rules.md「工具优先模式」：卡片无阴影，用边框替代）
                   2) 固定圆角刻度 --radius-sm 4px / md 8px / lg 16px，不用别处的 12px
                   3) 缓动统一 cubic-bezier(0.16, 1, 0.3, 1)，时长 150/250ms
                   不引入外部字体：仓库自带 woff2 无法随扩展分发，按「形散神不散」原则
                   用系统里已有的衬线/无衬线栈保住「温暖有机 + 克制现代」的气质。 */
                .acu-theme-claude {
                    --acu-claude-ease: cubic-bezier(0.16, 1, 0.3, 1);
                }
                /* 卡片/面板：边框优先，阴影几乎不可见（只留一层极淡的分层感）。
                   .acu-quick-view-card 的主题类挂在自身而非祖先，写成后代选择器永不命中，
                   所以放到下面和圆角规则一起用 .acu-quick-view-card.acu-theme-claude 写。
                   导航栏排除胶囊折叠态：那条规则的 border-radius:50px 没带 !important，
                   会被这里压成 8px，胶囊就变成小方块了。 */
                .acu-theme-claude .acu-data-card,
                .acu-theme-claude .acu-dash-card,
                .acu-theme-claude .acu-nav-container:not(.acu-collapse-pill),
                .acu-theme-claude .acu-data-display {
                    box-shadow: none !important;
                    border: 1px solid var(--acu-border) !important;
                    border-radius: 8px !important;
                }
                /* 胶囊折叠态：保留 50px 圆角，只接管边框/阴影 */
                .acu-theme-claude .acu-nav-container.acu-collapse-pill {
                    box-shadow: none !important;
                    border: 1px solid var(--acu-border) !important;
                }
                .acu-quick-view-card.acu-theme-claude {
                    box-shadow: none !important;
                    border: 1px solid var(--acu-border) !important;
                }
                /* hover 才给阴影（design-rules.md 上下文 Token 表：默认模式 hover 时显示） */
                .acu-theme-claude .acu-data-card:hover {
                    box-shadow: 0 2px 8px rgba(20, 20, 19, 0.06) !important;
                    border-color: #9B9890 !important;
                }
                /* 按钮：小圆角 + 官方缓动；强调按钮用暖橙，不用渐变 */
                .acu-theme-claude .acu-nav-btn,
                .acu-theme-claude .acu-action-btn,
                .acu-theme-claude .acu-opt-btn,
                .acu-theme-claude .acu-page-btn,
                .acu-theme-claude .acu-header-btn,
                .acu-theme-claude .acu-btn-block,
                .acu-theme-claude .acu-dialog-btn {
                    border-radius: 4px !important;
                    box-shadow: none !important;
                    transition: background var(--acu-claude-ease) 150ms,
                                border-color var(--acu-claude-ease) 150ms,
                                color var(--acu-claude-ease) 150ms !important;
                }
                /* 表格：官方 Table 组件是 subtle 分隔线 + raised 底 hover，没有斑马纹。
                   .acu-grid-item 也要一起软化，否则网格格子的边比相邻行明显硬一档。 */
                .acu-theme-claude .acu-full-item,
                .acu-theme-claude .acu-inline-item,
                .acu-theme-claude .acu-grid-item {
                    border-color: #E8E6DC !important;
                }
                /* 面板头/脚的圆角也要跟着卡片对齐到 8px，否则 12px 的头压在 8px 的面板里，
                   顶部两角会露出一线 #ECE9E0 的色差（和上面 .acu-card-header 同类问题）。 */
                .acu-theme-claude .acu-panel-header {
                    border-radius: 8px 8px 0 0 !important;
                }
                .acu-theme-claude .acu-inline-item {
                    border-bottom-style: solid !important;
                }
                /* 选项面板：纸感底 + 边框，橙色只用在 hover/激活，避免大面积橙 */
                .acu-theme-claude .acu-opt-btn:hover {
                    border-color: #D97757 !important;
                    background: rgba(217, 119, 87, 0.08) !important;
                }
                /* 选项按钮装的是整句中文，官方 typography-cn 要求中文行高 1.7–1.8、
                   正文字号下限 15px；再按 space-3/space-4 给足内距，免得长句挤成两行还贴边。
                   列数是用户设置项（--acu-opt-btn-w），不在主题里改；这里只把断行方式从
                   break-word 换成 normal，避免「回春/丹」这种末行只剩一个字的孤字。 */
                .acu-theme-claude .acu-opt-btn {
                    padding: 12px 16px !important;
                    line-height: 1.75 !important;
                    min-height: 44px !important;
                    word-break: normal !important;
                    /* 必须是 anywhere 不能是 break-word：break-word 不参与 min-content 计算，
                       flex 项的自动最小尺寸仍按整串不可断的宽度算，配上 .acu-opt-btn 自带的
                       overflow:hidden 会把超出部分静默裁掉（实测长 URL 287px 挤进 179px）。
                       anywhere 会缩 min-content，长串正常折行，中文不产生孤字的收益也保留。 */
                    overflow-wrap: anywhere !important;
                }
                /* 弹窗：官方 Modal 用 bg-overlay 纸白 + lg 圆角 */
                .acu-theme-claude.acu-edit-dialog,
                .acu-theme-claude .acu-edit-dialog {
                    border-radius: 16px !important;
                    border: 1px solid var(--acu-border) !important;
                    box-shadow: 0 4px 24px rgba(20, 20, 19, 0.10) !important;
                }
                .acu-quick-view-card.acu-theme-claude {
                    border-radius: 16px !important;
                }
                /* 卡片头：基础样式写死 12px 圆角和 dashed 边，与本主题 8px 圆角 + 实线分隔冲突。
                   dashed 用的是 --acu-border，但本主题 --acu-title-color 是近黑，视觉上过硬，
                   这里统一压成 subtle 实线，并把圆角对齐卡片的 8px 免得头部四角鼓出来。 */
                .acu-theme-claude .acu-card-header {
                    border-radius: 8px 8px 0 0 !important;
                    border-bottom: 1px solid #E8E6DC !important;
                }
                /* 标题用衬线体呼应官方 Lora/DM Serif 的「温暖有机」气质，
                   正文保持无衬线以便扫读（工具优先模式的原话：衬线体不利于快速浏览）。 */
                .acu-theme-claude .acu-panel-title,
                .acu-theme-claude .acu-quick-view-header,
                .acu-theme-claude .acu-editable-title,
                .acu-theme-claude .acu-card-header {
                    font-family: 'Noto Serif SC', 'Source Han Serif SC', 'Noto Serif CJK SC', 'Songti SC', 'STSong', Georgia, serif !important;
                    letter-spacing: 0.01em;
                }
                /* 中文排版：官方 typography-cn 要求正文行高 1.7–1.8（1.55 对中文偏紧） */
                .acu-theme-claude .acu-full-value,
                .acu-theme-claude .acu-inline-value,
                .acu-theme-claude .acu-grid-value {
                    line-height: 1.75 !important;
                }

                .acu-badge-pending { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%) rotate(-15deg); width: 80px; height: 80px; border: 4px solid #e74c3c; border-radius: 50%; color: #e74c3c; font-size: 20px; font-weight: 900; display: flex; align-items: center; justify-content: center; z-index: 50; pointer-events: none; opacity: 0.6; box-shadow: inset 0 0 10px rgba(231, 76, 60, 0.2); background: rgba(255,255,255,0.1); }
                @keyframes acu-alert-pulse { 0% { box-shadow: 0 0 0 0 rgba(231, 76, 60, 0.7); } 70% { box-shadow: 0 0 0 10px rgba(231, 76, 60, 0); } 100% { box-shadow: 0 0 0 0 rgba(231, 76, 60, 0); } }
                .acu-btn-save-mode { color: #e74c3c !important; border-color: #e74c3c !important; animation: acu-alert-pulse 2s infinite; }

                .acu-wrapper { --acu-highlight: #d35400; --acu-highlight-bg: rgba(211, 84, 0, 0.1); --acu-title-color: var(--acu-text-main); z-index: 20000; }
                ${themeCss}
                .acu-wrapper { position: relative; width: 100%; margin: 10px 0 10px 0; z-index: 20000; display: flex; flex-direction: column; contain: layout; }
                .acu-nav-container { display: flex; gap: 0; padding: 6px; background: var(--acu-bg-nav); border: 1px solid var(--acu-border); border-radius: 14px; box-shadow: 0 4px 15px var(--acu-shadow); position: relative; z-index: 20001; backdrop-filter: blur(5px); flex-direction: column; }
                .acu-nav-tabs-area { display: grid; grid-template-columns: var(--acu-nav-cols, repeat(auto-fill, minmax(110px, 1fr))); gap: 6px; width: 100%; }
                .acu-nav-separator { width: 100%; height: 1px; border-top: 1px dashed var(--acu-border); margin: 6px 0 6px 0; opacity: 0.6; }
                .acu-nav-actions-area { display: flex; gap: 6px; width: 100%; justify-content: center; align-items: center; background: transparent; padding-top: 4px; }
                .acu-nav-btn { width: 100%; display: flex; align-items: center; justify-content: center; gap: 4px; padding: 5px 2px; border: 1px solid var(--acu-border); background-origin: border-box; border-radius: 8px; background: var(--acu-btn-bg); color: var(--acu-text-main); font-weight: 600; font-size: 13px; cursor: pointer; transition: all 0.2s ease; user-select: none; text-align: center; white-space: nowrap; overflow: hidden; } .acu-nav-btn i { font-size: 0.85em; }
                .acu-nav-btn span { overflow: hidden; text-overflow: ellipsis; }
                .acu-nav-btn:hover { background: var(--acu-btn-hover); transform: translateY(-2px); }
                .acu-nav-btn.active { background: var(--acu-btn-active-bg); color: var(--acu-btn-active-text); box-shadow: 0 2px 6px rgba(0,0,0,0.15); }
                .acu-action-btn { flex: 1; height: 30px; display: flex; align-items: center; justify-content: center; background: var(--acu-btn-bg); border-radius: 8px; color: var(--acu-text-sub); cursor: pointer; border: 1px solid var(--acu-border); transition: all 0.2s; font-size: 10px; }
                .acu-action-btn:hover { background: var(--acu-btn-hover); color: var(--acu-text-main); transform: scale(1.1); border-color: var(--acu-border); }
                #acu-btn-save-global:hover { background: var(--acu-btn-active-bg); color: var(--acu-btn-active-text); }
                /* 漏填提醒：⚡ 键用按钮自己的颜色轻轻呼吸。只动 transform / opacity，不引起重排 */
                @keyframes acuOverdueScale { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.05); } }
                @keyframes acuOverdueSheen { 0%, 100% { opacity: 0; } 50% { opacity: 1; } }
                #acu-btn-manual-update.acu-overdue-breath { position: relative; color: var(--acu-text-main); animation: acuOverdueScale 2.6s ease-in-out infinite; }
                #acu-btn-manual-update.acu-overdue-breath::after {
                    content: ""; position: absolute; inset: -1px; border-radius: inherit; pointer-events: none;
                    border: 1px solid currentColor; background: transparent;
                    background: color-mix(in srgb, currentColor 16%, transparent);
                    animation: acuOverdueSheen 2.6s ease-in-out infinite;
                }
                .acu-nav-container.editing-order #acu-btn-manual-update.acu-overdue-breath { animation: none; }
                .acu-nav-container.editing-order #acu-btn-manual-update.acu-overdue-breath::after { display: none; }
                @media (prefers-reduced-motion: reduce) {
                    #acu-btn-manual-update.acu-overdue-breath { animation: none; }
                    #acu-btn-manual-update.acu-overdue-breath::after { animation: none; opacity: 1; }
                }

                .acu-option-panel { display: flex; flex-wrap: wrap; justify-content: center; align-items: stretch; gap: 8px; padding: 8px; background: var(--acu-bg-nav); border: 1px solid var(--acu-border); border-radius: 12px; margin-bottom: 8px; backdrop-filter: blur(5px); width: 100%; box-sizing: border-box; z-index: 20001; contain: layout style; transition: opacity 0.15s ease-out; opacity: 1; }
                .acu-opt-btn { background: var(--acu-card-bg); border: 1px solid var(--acu-border); box-shadow: 0 2px 5px var(--acu-shadow); padding: 8px 15px; border-radius: 8px; cursor: pointer; color: var(--acu-text-main); font-size: var(--acu-opt-font-size); transition: all 0.2s; font-weight: 500; user-select: none; text-align: left; width: auto; flex: 1 1 var(--acu-opt-btn-w, calc((100% - 16px) / 3)); max-width: var(--acu-opt-btn-w, calc((100% - 16px) / 3)); box-sizing: border-box; overflow: hidden; white-space: pre-wrap; word-break: break-word; min-height: 38px; display: flex; align-items: center; }
                .acu-opt-btn:focus { outline: none; scroll-margin: 0; }
                .acu-opt-btn:hover { background: var(--acu-highlight); color: #fff; transform: translateY(-2px); border-color: var(--acu-highlight); box-shadow: 0 4px 10px var(--acu-highlight-bg); }
                .acu-opt-btn:active { transform: translateY(0); opacity: 0.8; }
                .acu-opt-header { flex: 0 0 100%; width: 100%; text-align: center; font-size: 12px; font-weight: bold; color: var(--acu-title-color); padding: 2px 0; border-bottom: 1px dashed var(--acu-border); margin-bottom: 4px; opacity: 0.9; }

                .acu-data-display { position: absolute; bottom: calc(100% +  8px); left: 0; right: 0; max-height: 95vh; height: auto; background: var(--acu-bg-panel); border: 1px solid var(--acu-border); border-radius: 12px; box-shadow: 0 12px 40px var(--acu-shadow); display: none; flex-direction: column; z-index: 20002; animation: popUp 0.25s cubic-bezier(0.34, 1.56, 0.64, 1); backdrop-filter: blur(8px); overflow: hidden; }
                .acu-data-display.visible { display: flex; }
                .acu-no-anim { animation: none !important; transform: none !important; }
                @keyframes popUp { from { opacity: 0; transform: translateY(15px) scale(0.98); } to { opacity: 1; transform: translateY(0) scale(1); } }

                .acu-wrapper *:focus { scroll-margin: 0 !important; scroll-padding: 0 !important; outline: none !important; }
                .acu-nav-btn, .acu-action-btn, .acu-opt-btn, .acu-page-btn, .acu-header-btn, .acu-btn-block, .acu-dialog-btn, .acu-dash-interactive, .acu-grid-item, .acu-full-item, .acu-inline-item, .acu-editable-title, .acu-tab-btn, .acu-close-pill, .acu-cell-menu-item, .acu-slot-setting-btn { -webkit-tap-highlight-color: transparent; }
                .acu-data-display { contain: layout style; }
                .acu-data-display:not(.visible) { visibility: hidden; pointer-events: none; position: absolute; }

                .acu-panel-header { flex: 0 0 auto; display: flex; justify-content: space-between; align-items: center; padding: 6px 10px; background: var(--acu-table-head); border-bottom: 1px solid var(--acu-border); border-radius: 12px 12px 0 0; }
                .acu-panel-title { font-weight: bold; color: var(--acu-text-main); display: flex; align-items: center; gap: 8px; white-space: nowrap; font-size: calc(var(--acu-font-size) + 1px); }
                .acu-header-actions { display: flex; align-items: center; gap: 6px; }
                .acu-search-wrapper { position: relative; display: flex; align-items: center; }
                .acu-search-input { height: 32px; box-sizing: border-box; background: var(--acu-btn-bg); border: 1px solid var(--acu-border); color: var(--acu-text-main); padding: 0 10px; border-radius: 8px; font-size: 12px; width: 100px; transition: all 0.2s; }
                .acu-search-input:focus { width: 140px; outline: none; border-color: var(--acu-highlight); background: var(--acu-input-bg); }
                .acu-search-icon { position: absolute; left: 10px; font-size: 10px; color: var(--acu-text-sub); pointer-events: none; }
                
                .acu-header-btn { width:  28px; height:  28px; display: flex; align-items: center; justify-content: center; border-radius: 8px; border: 1px solid var(--acu-border); background: var(--acu-btn-bg); color: var(--acu-text-sub); cursor: pointer; transition: all 0.2s; font-size:  12px; flex-shrink: 0; }
                .acu-header-btn:hover { background: var(--acu-btn-hover); color: var(--acu-text-main); transform: translateY(-1px); border-color: var(--acu-highlight); box-shadow: 0 2px 6px var(--acu-shadow); }
                .acu-header-btn:active { background: var(--acu-btn-active-bg); color: var(--acu-btn-active-text); transform: translateY(0); border-color: transparent; }
                .acu-header-btn#acu-btn-close:hover, .acu-header-btn#qv-close:hover { color: #e74c3c; border-color: #e74c3c; background: var(--acu-btn-hover); }
                .acu-header-btn#acu-btn-close i { transform: scale(1.3); transition: transform 0.2s; }

                .acu-panel-content { flex: 1; padding: 15px; padding-bottom: 10px; background: transparent;  overflow-y: auto; overflow-x: hidden; }
                .acu-panel-content::-webkit-scrollbar, .acu-dash-container::-webkit-scrollbar, .acu-edit-textarea::-webkit-scrollbar, .acu-card-edit-input::-webkit-scrollbar, .acu-settings-content::-webkit-scrollbar, .acu-quick-view-body::-webkit-scrollbar, .acu-dash-npc-grid::-webkit-scrollbar { width: 6px; height: 6px; } 
                
                .acu-panel-content::-webkit-scrollbar-thumb, 
                .acu-dash-container::-webkit-scrollbar-thumb, 
                .acu-edit-textarea::-webkit-scrollbar-thumb, 
                .acu-card-edit-input::-webkit-scrollbar-thumb, 
                .acu-settings-content::-webkit-scrollbar-thumb, 
                .acu-quick-view-body::-webkit-scrollbar-thumb, 
                .acu-dash-npc-grid::-webkit-scrollbar-thumb { 
                    background-color: transparent; 
                    border-radius: 3px; 
                    transition: background-color 0.2s; 
                }
                .acu-show-scroll::-webkit-scrollbar-thumb { 
                    background-color: var(--acu-text-sub) !important; 
                }

                

                .acu-panel-footer { flex: 0 0 auto; padding: 8px; border-top: 1px dashed var(--acu-border); background: var(--acu-table-head); display: flex; justify-content: center; align-items: center; gap: 5px; flex-wrap: wrap; }
                .acu-page-btn { padding: 4px 10px; min-width: 32px; height: 28px; border-radius: 4px; border: 1px solid var(--acu-border); background: var(--acu-btn-bg); color: var(--acu-text-main); cursor: pointer; font-size: 12px; display: flex; align-items: center; justify-content: center; transition: all 0.2s; }
                .acu-page-btn:hover:not(:disabled):not(.active) { background: var(--acu-btn-hover); color: var(--acu-text-main); transform: translateY(-1px); }
                .acu-page-btn.active { background: var(--acu-btn-active-bg); color: var(--acu-btn-active-text); border-color: transparent; box-shadow: 0 2px 6px rgba(0,0,0,0.15); font-weight: bold; }
                .acu-page-btn:disabled { opacity: 0.5; cursor: not-allowed; }
                .acu-page-info { font-size: 12px; color: var(--acu-text-sub); margin: 0 10px; }

                .acu-dash-container { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 0; height: 100%; padding: 0; overflow: hidden; box-sizing: border-box; font-size: var(--acu-dash-font-size, var(--acu-font-size)); } .acu-dash-col { display: flex; flex-direction: column; gap: 0; height: 100%; overflow: hidden; }
                @media (max-width: 768px) { .acu-dash-container { grid-template-columns: 1fr; overflow-y: auto; display: flex; flex-direction: column; height: auto; } .acu-dash-col { height: auto; flex: none; overflow: visible; } }
                .acu-dash-card { background: var(--acu-card-bg); border-radius: 0; border: none; padding: 16px; display: flex; flex-direction: column; gap: 12px; box-shadow: none; }
                .acu-dash-title { font-size: var(--acu-dash-font-size, var(--acu-font-size)); font-weight: bold; color: var(--acu-highlight); border-bottom: 1px dashed var(--acu-border); padding-bottom: 8px; margin-bottom: 4px; display: flex; justify-content: center; align-items: center; }
                .acu-dash-char-info { display: flex; flex-direction: column; gap: 10px; } @media (min-width: 769px) { .acu-dash-top-kv { display: grid !important; grid-template-columns: 1fr 1fr; } }
                .acu-dash-stat-row { display: flex; justify-content: space-between; align-items: center; padding: 8px; background: var(--acu-btn-bg); border-radius: 8px; }
                .acu-dash-stat-label { color: var(--acu-text-sub); font-size: 0.9em; }
                .acu-dash-stat-val { color: var(--acu-text-main); font-weight: bold; font-size: 1.1em; }
                .acu-dash-npc-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: 8px; height: 100%; overflow-y: auto; padding-right: 4px; scrollbar-width: thin; align-content: start; }
                
                
                .acu-dash-npc-item { background: var(--acu-table-head); padding: 10px; border-radius: 8px; cursor: default; text-align: center; border: 1px solid transparent; transition: all 0.2s; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--acu-text-main); font-size: 1em; }
                .acu-dash-npc-item:hover { border-color: var(--acu-highlight); color: var(--acu-highlight); background: var(--acu-btn-bg); }
                .acu-dash-sub-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: auto; }
                .acu-dash-list-item { padding: 6px 0; border-bottom: 1px solid var(--acu-border); color: var(--acu-text-sub); font-size: 1em; display: flex; align-items: center; gap: 6px; cursor: default; }
                .acu-dash-list-item:hover { color: var(--acu-text-main); padding-left: 4px; }
                .acu-dash-list-item i { font-size: 0.8em; color: var(--acu-highlight); }
                
                .acu-dash-interactive { cursor: pointer !important; position: relative; }
                
                
                .acu-tab-header { display: flex; gap: 5px; border-bottom: 1px solid var(--acu-border); margin-bottom: 10px; }
                .acu-tab-btn { padding: 6px 12px; cursor: pointer; font-size: var(--acu-dash-font-size, var(--acu-font-size)); font-weight: bold; color: var(--acu-text-sub); border-bottom: none; transition: all 0.2s; flex: 1; text-align: center; }
                .acu-tab-btn:hover { color: var(--acu-text-main); background: var(--acu-table-hover); border-radius: 4px 4px 0 0; }
                .acu-tab-btn.active { color: var(--acu-highlight);  }
                .acu-tab-pane { display: none; animation: fadeIn 0.3s; }
                .acu-tab-pane.active { display: block; }
                @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }

                .acu-quick-view-overlay { position: fixed !important; top: 0; left: 0; right: 0; bottom: 0; width: 100vw; height: 100vh; background: var(--acu-overlay-bg) !important; z-index: 2147483648 !important; display: flex !important; justify-content: center !important; align-items: center !important; }
                .acu-quick-view-card { background: var(--acu-card-bg); border-radius: 12px; border: 1px solid var(--acu-border); box-shadow: 0 15px 50px var(--acu-shadow); width: 90%; max-width: 450px; max-height: 80vh; display: flex; flex-direction: column; overflow: hidden; animation: popUp 0.3s cubic-bezier(0.34, 1.56, 0.64, 1); color: var(--acu-text-main); }
                .acu-quick-view-header { padding: 5px; background: var(--acu-table-head); border-bottom: 1px solid var(--acu-border); font-weight: bold; display: flex; justify-content: space-between; align-items: center; font-size: 1.1em; color: var(--acu-highlight); }
                .acu-quick-view-body { padding: 15px; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; scrollbar-width: thin; }
                
                

                .acu-layout-vertical .acu-card-grid { display: flex; flex-wrap: wrap; justify-content: center; gap: 14px; }
                .acu-layout-vertical .acu-data-card { flex: 0 0 var(--acu-card-width, 280px); width: var(--acu-card-width, 280px); }
                .acu-layout-horizontal .acu-panel-content { display: block; white-space: nowrap; overflow-x: auto !important; overflow-y: hidden; }
                .acu-layout-horizontal .acu-card-grid { display: inline-flex; flex-wrap: nowrap; gap: 14px; height: 100%; align-items: flex-start; padding-bottom: 10px; min-width: 100%; }
                .acu-layout-horizontal .acu-data-card { flex: 0 0 var(--acu-card-width, 280px); width: var(--acu-card-width, 280px); max-height: 98%; overflow-y: auto; white-space: normal; }

                .acu-data-card { background: var(--acu-card-bg); border: 1px solid var(--acu-border); box-shadow: 0 2px 8px var(--acu-shadow); border-radius: 12px; transition: all 0.25s ease; display: flex; flex-direction: column; position: relative; overflow: hidden; }
                
                .acu-card-checkbox, .acu-reverse-check, .acu-kv-col-check {
                    appearance: none !important;
                    -webkit-appearance: none !important;
                    width: 18px !important;
                    height: 18px !important;
                    border: 1px solid var(--acu-border) !important;
                    border-radius: 4px !important;
                    background-color: var(--acu-input-bg) !important;
                    cursor: pointer !important;
                    position: relative !important;
                    box-sizing: border-box !important;
                    margin: 0 !important;
                    display: inline-block !important;
                    box-shadow: inset 0 1px 2px rgba(0,0,0,0.1) !important;
                }
                .acu-card-checkbox {
                    position: absolute !important; 
                    right: 10px !important; 
                    top: 50% !important; 
                    transform: translateY(-50%) !important; 
                    z-index: 10 !important;
                }
                .acu-card-checkbox:checked, .acu-reverse-check:checked, .acu-kv-col-check:checked {
                    background: var(--acu-ui-color, var(--acu-highlight, #0ea5e9)) !important;
                    border-color: var(--acu-ui-color, var(--acu-highlight, #0ea5e9)) !important;
                    box-shadow: 0 0 5px var(--acu-ui-color, var(--acu-highlight, #0ea5e9)) !important;
                }
                .acu-card-checkbox:checked::after, .acu-reverse-check:checked::after, .acu-kv-col-check:checked::after {
                    content: '' !important;
                    position: absolute !important;
                    left: 6px !important;
                    top: 2px !important;
                    width: 4px !important;
                    height: 8px !important;
                    border: solid white !important;
                    border-width: 0 2px 2px 0 !important;
                    transform: rotate(45deg) !important;
                }

                .acu-layout-vertical .acu-data-card:hover { transform: translateY(-4px); box-shadow: 0 8px 25px var(--acu-shadow); z-index: 5; }
                .acu-card-header { padding: 6px 24px; background: var(--acu-table-head); border-bottom: 1px dashed var(--acu-border); border-radius: 12px 12px 0 0; font-weight: bold; color: var(--acu-title-color); font-size: 14px; display: flex; justify-content: center; align-items: center; position: relative; flex: 0 0 auto; }
                .acu-editable-title { cursor: pointer; border-bottom: 1px dashed transparent; transition: all 0.2s; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: calc(var(--acu-font-size) + 1px); font-weight: 800; text-align: center; width: 100%; padding: 2px 5px; border-radius: 4px; }
                .acu-editable-title:hover { background: var(--acu-table-hover); color: var(--acu-highlight); }
                .acu-card-index { position: absolute; left: 10px; top: 50%; transform: translateY(-50%); font-size: 10px; color: var(--acu-text-sub); font-weight: normal; background: var(--acu-badge-bg); padding: 1px 6px; border-radius: 8px; opacity: 0.8; }
                .acu-card-body { padding: 0; display: flex; flex-direction: column; gap: 0; font-size: var(--acu-font-size, 13px); }
                .acu-card-main-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; padding: 12px; }
                .acu-grid-item { display: flex; flex-direction: column; gap: 2px; padding: 4px 6px; border-radius: 6px; cursor: pointer; overflow: hidden; border: 1px solid var(--acu-border); background: rgba(0,0,0,0.02); }
                .acu-grid-item:hover { background: var(--acu-table-hover); }
                .acu-grid-label { font-size: var(--acu-font-size, 13px); color: var(--acu-title-color); font-weight: bold; text-transform: uppercase; letter-spacing: 0.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
                .acu-grid-value { font-size: var(--acu-font-size, 13px); color: var(--acu-text-main); font-weight: 500; white-space: pre-wrap; word-break: break-word; line-height: 1.35; }
                .acu-card-full-area { display: flex; flex-direction: column; gap: 0; padding: 0 12px 10px 12px; }
                .acu-full-item { display: flex; flex-direction: column; gap: 2px; padding: 4px 6px; border-radius: 6px; border: 1px solid var(--acu-border); background: rgba(0,0,0,0.02); cursor: pointer; margin-top: 4px; }
                .acu-full-item:hover { background: var(--acu-table-hover); }
                .acu-full-label { font-size: var(--acu-font-size, 13px); color: var(--acu-title-color); font-weight: bold; }
                .acu-full-value { font-size: var(--acu-font-size, 13px); color: var(--acu-text-main); line-height: 1.4; word-break: break-all; white-space: pre-wrap; max-height: var(--acu-text-max-height, 80px); overflow-y: var(--acu-text-overflow, auto); scrollbar-width: none; }
                
                .acu-inline-item { display: block; padding: 2px 8px; border-bottom: 1px dashed var(--acu-border); cursor: pointer; max-height: var(--acu-text-max-height, 80px); overflow-y: var(--acu-text-overflow, auto); scrollbar-width: none; }
                .acu-inline-item:last-child { border-bottom: none; }
                .acu-inline-item:hover { background: var(--acu-table-hover); }
                .acu-inline-label { display: inline; color: var(--acu-title-color); font-weight: bold; font-size: var(--acu-font-size, 13px); line-height: 1.4; margin-right: 4px; }
                .acu-inline-label::after { content: '：'; }
                .acu-inline-value { display: inline; color: var(--acu-text-main); font-size: var(--acu-font-size, 13px); line-height: 1.4; word-break: break-word; white-space: pre-wrap; }
                .acu-inline-value.acu-highlight-changed { display: inline; }

                .acu-highlight-changed { color: var(--acu-highlight) !important; background-color: var(--acu-highlight-bg); border-radius: 4px; padding: 0 4px; font-weight: bold; animation: pulse-highlight 2s infinite; display: inline-block; }
                @keyframes pulse-highlight { 0% { opacity: 0.7; } 50% { opacity: 1; } 100% { opacity: 0.7; } }
                @keyframes acu-shake { 0% { transform: rotate(0deg); } 25% { transform: rotate(10deg); } 50% { transform: rotate(0deg); } 75% { transform: rotate(-10deg); } 100% { transform: rotate(0deg); } }

                .acu-menu-backdrop { position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; background: transparent; z-index: 2147483640; }
                .acu-cell-menu { position: fixed !important; background: var(--acu-menu-bg) !important; border: 1px solid var(--acu-border) !important; color: var(--acu-text-main) !important; box-shadow: 0 6px 20px var(--acu-shadow) !important; z-index: 2147483647 !important; border-radius: 8px; overflow: hidden; min-width: 150px; backdrop-filter: blur(5px); }
                .acu-cell-menu-item { padding: 12px 16px; cursor: pointer; font-size: 14px; display: flex; gap: 12px; align-items: center; color: var(--acu-text-main); font-weight: 500; background: transparent; }
                .acu-cell-menu-item:hover { background-color: var(--acu-table-hover); }
                .acu-cell-menu-item#act-delete { color: #e74c3c; }

                .acu-edit-overlay { position: fixed !important; top: 0; left: 0; right: 0; bottom: 0; width: 100vw; height: 100vh; background: var(--acu-overlay-bg) !important; z-index: 2147483646 !important; display: flex !important; justify-content: center !important; align-items: center !important; }
                .acu-edit-dialog { background-color: var(--acu-bg-panel) !important; width: 90%; max-width: 900px; max-height: 85vh; border-radius: 12px; display: flex; flex-direction: column; box-shadow: 0 15px 50px var(--acu-shadow); color: var(--acu-text-main) !important; border: 1px solid var(--acu-border); margin: auto !important; overflow: hidden; padding: 0; }
                .acu-edit-title { flex: 0 0 auto; margin: 0; padding: 20px 24px; font-size: 16px; font-weight: bold; color: var(--acu-text-main); border-bottom: 1px solid var(--acu-border); }
                .acu-settings-content { flex: 1; overflow-y: auto; padding: 20px 24px; display: block; }
                .acu-edit-textarea { width: 100%; flex: 1; min-height: 200px; max-height: 60vh; padding: 12px; border: 1px solid var(--acu-border); background-color: var(--acu-input-bg) !important; color: var(--acu-text-main) !important; border-radius: 6px; resize: vertical; box-sizing: border-box; font-size: 14px; line-height: 1.5; font-family: monospace; overflow-y: auto; }
                /* 角色卡分表开关（V17.9.1）。fixed 遮罩的尺寸用 .acu-edit-overlay 的 100vw/100vh，不靠 inset:酒馆手机布局下 html 高度为 0 */
                .acu-edit-dialog.acu-st-dialog { width: 92%; max-width: 560px; max-height: 86vh; max-height: 86dvh; font-size: 13px; }
                .acu-st-dialog button { font-family: inherit; }
                .acu-st-head { display: flex; justify-content: space-between; gap: 12px; padding: 16px 18px 10px; }
                .acu-st-title { font-size: 15px; font-weight: bold; margin-bottom: 4px; overflow-wrap: anywhere; }
                .acu-st-sub { font-size: 12px; line-height: 1.55; color: var(--acu-text-sub); overflow-wrap: anywhere; }
                .acu-st-close { flex: 0 0 auto; width: 36px; height: 36px; margin: -6px -8px 0 0; background: transparent; border: none; color: var(--acu-text-sub); font-size: 16px; cursor: pointer; }
                .acu-st-chips { display: flex; flex-wrap: wrap; gap: 8px; padding: 0 18px 12px; border-bottom: 1px solid var(--acu-border); }
                .acu-st-chip { padding: 7px 12px; border: 1px solid var(--acu-border); border-radius: 8px; background: var(--acu-btn-bg); color: var(--acu-text-main); font-size: 12px; cursor: pointer; }
                .acu-st-chip:hover, .acu-st-freeze-btn:hover { background: var(--acu-btn-hover); }
                .acu-st-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 0 18px; }
                .acu-st-warn { margin-top: 12px; padding: 9px 12px; border: 1px solid #d98a1f; border-radius: 8px; font-size: 12px; line-height: 1.55; }
                .acu-st-row { display: flex; align-items: center; gap: 12px; padding: 11px 0; border-bottom: 1px solid var(--acu-border); cursor: pointer; user-select: none; -webkit-tap-highlight-color: transparent; }
                .acu-st-row:last-child { border-bottom: none; }
                .acu-st-info { flex: 1; min-width: 0; }
                .acu-st-row-name { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; font-size: 14px; font-weight: bold; }
                .acu-st-row-name small { font-size: 11px; font-weight: normal; color: var(--acu-text-sub); }
                .acu-st-cols { margin-top: 2px; font-size: 11px; color: var(--acu-text-sub); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
                .acu-st-row.is-off .acu-st-info { opacity: 0.55; }
                .acu-st-freeze-btn { flex: 0 0 auto; padding: 6px 9px; border: 1px solid var(--acu-border); border-radius: 8px; background: transparent; color: var(--acu-text-sub); font-size: 11px; cursor: pointer; }
                .acu-st-freeze-btn.active { color: var(--acu-text-main); border-color: var(--acu-text-main); }
                .acu-st-switch { flex: 0 0 auto; position: relative; width: 40px; height: 22px; padding: 0; border: 1px solid var(--acu-text-sub); border-radius: 22px; background: transparent; cursor: pointer; transition: background 0.15s; }
                .acu-st-switch::after { content: ""; position: absolute; top: 3px; left: 3px; width: 14px; height: 14px; border-radius: 50%; background: var(--acu-text-sub); transition: transform 0.15s, background 0.15s; }
                .acu-st-row:not(.is-off) .acu-st-switch::after { transform: translateX(18px); }
                .acu-st-row.is-on .acu-st-switch { background: var(--acu-text-main); border-color: var(--acu-text-main); }
                .acu-st-row.is-on .acu-st-switch::after { background: var(--acu-bg-panel); }
                .acu-st-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; padding: 12px 18px 14px; border-top: 1px solid var(--acu-border); }
                .acu-st-auto { display: flex; align-items: center; gap: 7px; margin: 0; font-size: 12px; cursor: pointer; }
                .acu-st-auto input { margin: 0; }
                .acu-st-status { flex: 1 0 100%; min-height: 1.5em; font-size: 12px; line-height: 1.5; color: var(--acu-text-sub); overflow-wrap: anywhere; }
                .acu-st-status[data-tone="ok"] { color: var(--acu-text-main); }
                .acu-st-status[data-tone="warn"] { color: #d9534f; }
                .acu-dialog-btns { flex: 0 0 auto; display: flex; justify-content: center; gap: 20px; padding: 16px 24px; border-top: 1px solid var(--acu-border); background: var(--acu-bg-panel); }
                .acu-dialog-btn { background: none; border: none; cursor: pointer; font-size: 14px; font-weight: bold; display: flex; align-items: center; gap: 6px; color: var(--acu-text-sub); transition: color 0.2s; }
                .acu-order-controls { display: none; width: 100%; text-align: center; background: var(--acu-table-head); padding: 5px; margin-bottom: 5px; border-radius: 4px; border: 1px dashed var(--acu-border); }
                .acu-order-controls.visible { display: block; }
                .acu-nav-container.editing-order .acu-nav-btn, .acu-nav-container.editing-order .acu-action-btn { border: 1px dashed #f0ad4e; cursor: grab; opacity: 0.8; }
                .acu-divider { width: 1px; height: 18px; background: var(--acu-border); margin: 0 6px; }
                .acu-nav-container.collapsed > *:not(#acu-btn-toggle):not(.acu-collapsed-text) { display: none !important; }
                .acu-nav-container.collapsed { width: 100%; justify-content: center; cursor: pointer; padding: 8px 0; flex-direction: column; gap: 0; height: auto; transition: all 0.2s cubic-bezier(0.25, 0.8, 0.25, 1); }
                .acu-nav-container.collapsed.acu-collapse-pill { width: auto !important; border-radius: 50px; padding: 8px 25px; margin-top: 5px; box-shadow: 0 5px 15px var(--acu-shadow); background: var(--acu-bg-nav); border: 1px solid var(--acu-border); }
                .acu-nav-container.collapsed.acu-collapse-pill.acu-pill-center { align-self: center; }
                .acu-nav-container.collapsed.acu-collapse-pill.acu-pill-left { align-self: flex-start; margin-left: 15px; }
                .acu-nav-container.collapsed.acu-collapse-pill.acu-pill-right { align-self: flex-end; margin-right: 15px; }
                .acu-nav-container.collapsed.acu-collapse-pill:hover { transform: scale(1.05); border-color: var(--acu-highlight); color: var(--acu-highlight); }
                .acu-nav-container.collapsed.acu-collapse-pill #acu-btn-toggle { display: none !important; }
                .acu-nav-container.collapsed.acu-collapse-pill .acu-collapsed-text { display: block; font-size: 12px; margin: 0; font-weight: bold; }
                .acu-nav-container.collapsed #acu-btn-toggle { background: transparent; border: none; width: 100%; pointer-events: none; height: 24px; }
                .acu-collapsed-text { display: none; font-size: 12px; color: var(--acu-text-sub); margin-top: 2px; text-align: center; width: 100%; pointer-events: none; font-weight: bold; letter-spacing: 1px; }
                .acu-nav-container.collapsed .acu-collapsed-text { display: block; }

                .acu-height-drag-handle { cursor: ns-resize !important; touch-action: none; }
                .acu-height-drag-handle.active { color: var(--acu-highlight); background: var(--acu-table-hover); }
                
                .acu-btn-block { width: 100%; padding: 10px; background: var(--acu-table-head); color: var(--acu-text-main); border: 1px solid var(--acu-border); border-radius: 6px; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px; margin-top: 10px; }
                
                

                

                .acu-switch { position: relative; display: inline-block; width: 40px; height: 22px; flex-shrink: 0; -webkit-tap-highlight-color: transparent; }
                .acu-switch input { opacity: 0; width: 0; height: 0; }
                .acu-switch-slider { position: absolute; cursor: pointer; top: 0; left: 0; right: 0; bottom: 0; background-color: #ccc; transition: .3s; border-radius: 22px; }
                .acu-switch-slider:before { position: absolute; content: ""; height: 16px; width: 16px; left: 3px; bottom: 3px; background-color: white; transition: .3s; border-radius: 50%; }
                .acu-switch input:checked + .acu-switch-slider { background-color: var(--acu-highlight); opacity: 1; box-shadow: 0 0 8px var(--acu-highlight); filter: brightness(1.3); }
                .acu-switch input:checked + .acu-switch-slider:before { transform: translateX(18px); }
                
                .acu-card-edit-field { margin-bottom: 10px; }
                .acu-card-edit-label { display: block; font-size: 12px; color: var(--acu-highlight); font-weight: bold; margin-bottom: 4px; }
                .acu-card-edit-input { width: 100%; min-height: 38px; padding: 8px; border: 1px solid var(--acu-border); background: var(--acu-input-bg); color: var(--acu-text-main); border-radius: 6px; resize: none; overflow-y: hidden; line-height: 1.4; font-family: inherit; font-size: 14px; box-sizing: border-box; }
                .acu-card-edit-input:focus { border-color: var(--acu-highlight); outline: none; }
                .acu-cell-menu-item#act-edit-card { color: var(--acu-highlight); }
                .acu-cell-menu-item#act-insert { color: #2980b9; }
                .acu-wrapper button:focus, .acu-edit-dialog button:focus, .acu-cell-menu button:focus { outline: none !important; }
                
                /* 历史遗留的无条件 blur 覆盖已移除(16.10.16 卡顿修复):nav-container blur(16px)
                   与基础规则 blur(5px)重复且更重;data-display 展开时近全屏(95vh),blur(20px)
                   saturate(180%) = 整屏每帧高斯模糊(卡顿源)。毛玻璃只给局部小面积容器。 */
                
                .acu-theme-aurora .acu-data-card::before, .acu-theme-sunset .acu-data-card::before, .acu-theme-starship .acu-data-card::before, .acu-theme-sky .acu-data-card::before {
                    content: ''; position: absolute; top: 0; left: 0; right: 0; bottom: 0;
                    background: linear-gradient(135deg, var(--acu-highlight), var(--acu-text-sub));
                    border-radius: inherit; z-index: -1; opacity: 0; transition: opacity 0.3s ease;
                }
                /* 性能审查 P3-1:blur 只在 hover 时应用——常驻 blur(8px) 会让浏览器为每张卡片
                   维护一个合成层(即使 opacity:0 不绘制),一页 20 卡 = 20 个 blur 层;移入 hover
                   后非 hover 卡片不建层,零风险纯 CSS 优化 */
                .acu-theme-aurora .acu-data-card:hover::before, .acu-theme-sunset .acu-data-card:hover::before, .acu-theme-starship .acu-data-card:hover::before, .acu-theme-sky .acu-data-card:hover::before { opacity: 0.3; filter: blur(8px); }
                
                @media (max-width: 768px) {
                    .acu-nav-btn {
                        padding: 8px 1px !important;
                        font-size: 11px !important;
                    } .acu-nav-btn i { font-size: 0.85em; }
                    .acu-nav-actions-area {
                         padding-top: 2px !important;
                         gap: 8px !important;
                         display: flex !important;
                         width: 100% !important;
                    }
                    .acu-action-btn {
                         width: auto !important;
                         flex: 1 !important;
                         height: 30px !important;
                         border-radius: 8px !important;
                         background: var(--acu-btn-bg);
                         margin: 0 !important;
                    }
                    .acu-opt-btn {
                         white-space: normal !important;
                         height: auto !important;
                    }
                }

                
                .acu-edit-dialog.acu-theme-aurora, .acu-edit-dialog.acu-theme-starship, .acu-edit-dialog.acu-theme-sunset, .acu-edit-dialog.acu-theme-sky {
                     background-image: none !important;
                }
                .acu-edit-dialog.acu-theme-aurora { background-color: #0f172a !important; }
                .acu-edit-dialog.acu-theme-aurora textarea, .acu-edit-dialog.acu-theme-aurora input:not([type="checkbox"]):not([type="radio"]):not([type="color"]) { background-color: #1e293b !important; }

                .acu-edit-dialog.acu-theme-dark { background-color: rgba(20, 20, 20, 0.98) !important; }
                .acu-edit-dialog.acu-theme-dark textarea, .acu-edit-dialog.acu-theme-dark input:not([type="checkbox"]):not([type="radio"]):not([type="color"]) { background-color: rgba(15, 15, 15, 0.95) !important; color: #f5f5f5 !important; border-color: #666 !important; }

                .acu-edit-dialog.acu-theme-starship { background-color: #0b0f19 !important; }
                .acu-edit-dialog.acu-theme-starship textarea, .acu-edit-dialog.acu-theme-starship input:not([type="checkbox"]):not([type="radio"]):not([type="color"]) { background-color: #1e293b !important; }

                .acu-edit-dialog.acu-theme-sunset { background-color: #fffbf0 !important; }
                .acu-edit-dialog.acu-theme-sunset textarea, .acu-edit-dialog.acu-theme-sunset input:not([type="checkbox"]):not([type="radio"]):not([type="color"]) { background-color: #ffffff !important; border-color: #fed7aa !important; }
                .acu-edit-dialog.acu-theme-sky { background-color: #f0f9ff !important; }
                .acu-edit-dialog.acu-theme-sky textarea, .acu-edit-dialog.acu-theme-sky input:not([type="checkbox"]):not([type="radio"]):not([type="color"]) { background-color: #ffffff !important; border-color: #bae6fd !important; }
                
                /* 苹果主题设置弹窗：毛玻璃材料化——半透明白背景 + blur，替代默认纯色面板。
                   内联样式 background-color !important 优先级高，此处同样 !important 覆盖。 */
                .acu-edit-dialog.acu-theme-apple {
                    background-color: rgba(250, 250, 252, 0.55) !important;
                    -webkit-backdrop-filter: blur(24px) saturate(180%) !important;
                    backdrop-filter: blur(24px) saturate(180%) !important;
                    border-top: 1px solid rgba(255, 255, 255, 0.7) !important;
                    border-left: 1px solid rgba(255, 255, 255, 0.45) !important;
                }
                .acu-edit-dialog.acu-theme-apple textarea,
                .acu-edit-dialog.acu-theme-apple input:not([type="checkbox"]):not([type="radio"]):not([type="color"]),
                .acu-edit-dialog.acu-theme-apple select {
                    background-color: rgba(255, 255, 255, 0.6) !important;
                    border-color: rgba(0, 0, 0, 0.08) !important;
                    color: #1d1d1f !important;
                }
                .acu-edit-dialog.acu-theme-apple .acu-section-header {
                    border-bottom: 1px solid rgba(0, 0, 0, 0.06) !important;
                }
                /* 苹果主题 overlay（JS 已给 overlay 加 acu-theme-apple 类）：更轻压暗 + 更强模糊，
                   让弹窗毛玻璃背景透出聊天内容而非黑幕。 */
                .acu-edit-overlay.acu-theme-apple {
                    background: rgba(0, 0, 0, 0.28) !important;
                    /* 遮罩层(fixed 全屏)不 blur——全屏每帧高斯模糊是卡顿源(explore-57),毛玻璃由卡片本体 blur 承担 */
                    -webkit-backdrop-filter: none !important;
                    backdrop-filter: none !important;
                }
                /* 苹果主题详情弹窗（点单元格/卡片弹出的快速查看）：
                   默认只有 background: var(--acu-card-bg)，苹果主题下那是 rgba(255,255,255,0.6)——
                   半透明白底却没有 backdrop-filter，深色文字直接压在聊天内容上，几乎读不了。
                   这里补上与设置弹窗一致的毛玻璃材料 + 提高底色不透明度保证对比度。 */
                .acu-quick-view-card.acu-theme-apple {
                    background: rgba(250, 250, 252, 0.72) !important;
                    -webkit-backdrop-filter: blur(24px) saturate(180%) !important;
                    backdrop-filter: blur(24px) saturate(180%) !important;
                    border-top: 1px solid rgba(255, 255, 255, 0.7) !important;
                    border-left: 1px solid rgba(255, 255, 255, 0.45) !important;
                    color: #1d1d1f !important;
                }
                /* 表头/正文分区在毛玻璃上要用极浅的实色分隔，避免叠加透明层糊成一片 */
                .acu-quick-view-card.acu-theme-apple .acu-quick-view-header {
                    background: rgba(255, 255, 255, 0.5) !important;
                    border-bottom: 1px solid rgba(0, 0, 0, 0.08) !important;
                }
                .acu-quick-view-card.acu-theme-apple .acu-full-item,
                .acu-quick-view-card.acu-theme-apple .acu-grid-item {
                    background: rgba(255, 255, 255, 0.55) !important;
                    border: 1px solid rgba(0, 0, 0, 0.06) !important;
                }
                .acu-quick-view-card.acu-theme-apple .acu-full-item:hover,
                .acu-quick-view-card.acu-theme-apple .acu-grid-item:hover {
                    background: rgba(0, 122, 255, 0.08) !important;
                }
                /* 列表布局（savedStyles 缺省即 'list'，是最常见的布局）用 .acu-inline-item，
                   其分隔线是 1px dashed var(--acu-border)——苹果主题下那是 rgba(255,255,255,0.5)，
                   压在浅色毛玻璃上等于看不见。这里换成极浅实色，保证行与行分得开。 */
                .acu-quick-view-card.acu-theme-apple .acu-inline-item {
                    border-bottom-color: rgba(0, 0, 0, 0.08) !important;
                }
                .acu-quick-view-card.acu-theme-apple .acu-inline-item:hover {
                    background: rgba(0, 122, 255, 0.08) !important;
                }
                .acu-quick-view-card.acu-theme-apple .acu-full-value,
                .acu-quick-view-card.acu-theme-apple .acu-inline-value,
                .acu-quick-view-card.acu-theme-apple .acu-grid-value {
                    color: #1d1d1f !important;
                }
                .acu-quick-view-card.acu-theme-apple .acu-full-label,
                .acu-quick-view-card.acu-theme-apple .acu-inline-label,
                .acu-quick-view-card.acu-theme-apple .acu-grid-label {
                    color: #6e6e73 !important;
                }
                /* 苹果主题详情弹窗 overlay：轻压暗 + 模糊，和设置弹窗一致 */
                .acu-quick-view-overlay.acu-theme-apple {
                    background: rgba(0, 0, 0, 0.28) !important;
                    /* 遮罩层(fixed 全屏)不 blur——全屏每帧高斯模糊是卡顿源(explore-57),毛玻璃由卡片本体 blur 承担 */
                    -webkit-backdrop-filter: none !important;
                    backdrop-filter: none !important;
                }
                /* 不支持 backdrop-filter 时设置弹窗/详情弹窗都提实背景 */
                @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
                    .acu-edit-dialog.acu-theme-apple { background-color: #f5f5f7 !important; -webkit-backdrop-filter: none !important; backdrop-filter: none !important; }
                    .acu-edit-dialog.acu-theme-apple textarea,
                    .acu-edit-dialog.acu-theme-apple input:not([type="checkbox"]):not([type="radio"]):not([type="color"]),
                    .acu-edit-dialog.acu-theme-apple select { background-color: #ffffff !important; }
                    .acu-quick-view-card.acu-theme-apple { background: #f5f5f7 !important; -webkit-backdrop-filter: none !important; backdrop-filter: none !important; }
                    .acu-quick-view-card.acu-theme-apple .acu-quick-view-header { background: #ffffff !important; }
                    .acu-quick-view-card.acu-theme-apple .acu-full-item,
                    .acu-quick-view-card.acu-theme-apple .acu-grid-item { background: #ffffff !important; }
                }
                
                .acu-theme-modern .acu-opt-btn { background: var(--acu-btn-bg) !important; }

                .acu-theme-dark .acu-data-card, .acu-theme-dark .acu-quick-view-card { background-color: rgba(30, 30, 30, 0.95) !important; color: #f5f5f5 !important; }
                .acu-theme-dark .acu-card-title, .acu-theme-dark .acu-card-value, .acu-theme-dark .acu-full-value { color: #f5f5f5 !important; }
                .acu-theme-dark .acu-cell-menu { background-color: rgba(25, 25, 25, 0.98) !important; color: #f5f5f5 !important; border-color: #666 !important; }
                
                .acu-full-value::-webkit-scrollbar, 
                .acu-inline-item::-webkit-scrollbar, 
                .acu-no-scrollbar::-webkit-scrollbar, .acu-data-card::-webkit-scrollbar { 
                    display: none !important; 
                    width: 0 !important; 
                    height: 0 !important; 
                    background: transparent !important;
                }
    
            .acu-embedded-dashboard-container .acu-dash-container { gap: 0 !important; padding: 0 !important; }
                .acu-embedded-dashboard-container .acu-dash-col { gap: 0 !important; }
                .acu-embedded-dashboard-container .acu-dash-card { border-radius: 0 !important; box-shadow: none !important; border: none !important; margin: 0 !important; } @media (max-width: 768px) { .acu-embedded-dashboard-container .acu-dash-container { overflow: visible !important; height: auto !important; } } /* 全局隐藏仪表盘卡槽滚动条 (嵌入+悬浮) */ .acu-dash-npc-grid::-webkit-scrollbar, .acu-dash-char-info::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; background: transparent !important; } .acu-dash-npc-grid, .acu-dash-char-info { scrollbar-width: none !important; -ms-overflow-style: none !important; } .acu-theme-aurora .acu-dash-card { background: rgba(30, 41, 59, 0.95) !important; } .acu-theme-starship .acu-dash-card { background: rgba(30, 27, 75, 0.95) !important; } .acu-theme-sky .acu-dash-card { background: rgba(240, 249, 255, 0.95) !important; } 
                /* TT 增量：移动端 safe area / IME 视口补充；ST 无该变量时退化为 0，不影响布局 */
                .acu-wrapper { padding-bottom: max(0px, var(--tt-ime-bottom, 0px)); }
                /* 滚动模式面板宽度不再用 CSS 猜值：由 alignWrapperToMessageColumnNow 与仪表盘/选项
                   同一测量对齐函数写入（planPanelAlignment，inset-3px），此处仅保留盒模型兜底 */
                .acu-wrapper.acu-tt-scroll { box-sizing: border-box !important; }

                /* ───────── 透线 · 纯白 / 纯黑 ─────────
                   无圆角、无阴影、无磨砂；按钮和卡片都是透明的，层级只靠 1px 细线。
                   两个主题共用下面的规则，颜色全部来自 --acu-tl-* 变量。
                   选择器统一带 :not(#acu-tl)：多出一个 id 的优先级，稳压各处的内联样式
                   和设置弹窗自带的 <style>（它插在后面，同优先级会赢）。 */
                .acu-theme-traceline-light {
                    --acu-tl-line: rgba(0, 0, 0, 0.13); --acu-tl-line-soft: rgba(0, 0, 0, 0.07);
                    --acu-tl-ink: #111111; --acu-tl-mute: #707070; --acu-tl-wash: rgba(0, 0, 0, 0.045);
                    --acu-tl-solid: #ffffff; --acu-tl-solid-2: #f7f7f7; --acu-tl-scrim: rgba(0, 0, 0, 0.28);
                    --acu-tl-sheet: rgba(255, 255, 255, 0.86);
                    --acu-tl-off: rgba(0, 0, 0, 0.18);
                }
                .acu-theme-traceline {
                    --acu-tl-line: rgba(255, 255, 255, 0.16); --acu-tl-line-soft: rgba(255, 255, 255, 0.08);
                    --acu-tl-ink: #f2f2f2; --acu-tl-mute: #9a9a9a; --acu-tl-wash: rgba(255, 255, 255, 0.07);
                    --acu-tl-solid: #000000; --acu-tl-solid-2: #0b0b0b; --acu-tl-scrim: rgba(0, 0, 0, 0.6);
                    --acu-tl-sheet: rgba(0, 0, 0, 0.78);
                    --acu-tl-off: rgba(255, 255, 255, 0.22);
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl),
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) *,
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) *::before,
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) *::after {
                    border-radius: 0 !important;
                }
                /* 面：半透明底，去掉阴影和模糊 */
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-nav-container, .acu-data-display, .acu-option-panel, .acu-dash-ctrl-bar, .acu-dash-content-wrapper, .acu-opt-ctrl-bar, .acu-opt-content-wrapper, .acu-rep-ctrl-bar, .acu-rep-content-wrapper) {
                    box-shadow: none !important;
                    backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
                    border-color: var(--acu-tl-line) !important;
                }
                /* 表格面板浮在仪表盘和正文上方：比导航栏更实一些（--acu-tl-sheet），但仍半透明（用户要求淡一点） */
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-data-display {
                    background: var(--acu-tl-sheet) !important; border: 1px solid var(--acu-tl-line) !important;
                    /* 半透明后背后的正文/仪表盘文字会和卡片叠在一起，加一点轻模糊只为让它们别抢字 */
                    backdrop-filter: blur(6px) !important; -webkit-backdrop-filter: blur(6px) !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-nav-container { background: var(--acu-bg-nav) !important; border: 1px solid var(--acu-tl-line) !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-dash-ctrl-bar, .acu-opt-ctrl-bar, .acu-rep-ctrl-bar, .acu-dash-content-wrapper, .acu-opt-content-wrapper, .acu-rep-content-wrapper, .acu-option-panel) {
                    background: var(--acu-bg-nav) !important;
                }
                /* 选项面板嵌在 wrapper 里时只让外层上色，两层半透明叠在一起会发暗 */
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-opt-content-wrapper, .acu-dash-content-wrapper, .acu-rep-content-wrapper) :is(.acu-option-panel, .acu-dash-container) { background: transparent !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-panel-header {
                    background: transparent !important; border-bottom: 1px solid var(--acu-tl-line) !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-panel-title, .acu-dash-ctrl-bar span, .acu-opt-ctrl-bar span, .acu-rep-ctrl-bar span) {
                    color: var(--acu-tl-ink) !important; font-weight: 500 !important; letter-spacing: 0.04em;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-dash-ctrl-bar, .acu-opt-ctrl-bar, .acu-rep-ctrl-bar) i { color: var(--acu-tl-mute) !important; }

                /* 按钮：透明、无框，悬停只铺一层极淡的底色；当前标签用下方一条短线标出 */
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-nav-btn, .acu-action-btn, .acu-header-btn, .acu-page-btn, .acu-tab-btn) {
                    position: relative;
                    background: transparent !important; border: 1px solid transparent !important;
                    box-shadow: none !important; transform: none !important;
                    color: var(--acu-tl-mute) !important; font-weight: 400 !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-nav-btn, .acu-action-btn, .acu-header-btn, .acu-page-btn, .acu-tab-btn):hover {
                    background: var(--acu-tl-wash) !important; color: var(--acu-tl-ink) !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-nav-btn, .acu-tab-btn, .acu-page-btn).active {
                    background: transparent !important; color: var(--acu-tl-ink) !important; font-weight: 600 !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-nav-btn, .acu-tab-btn).active::after {
                    content: ''; position: absolute; left: 50%; bottom: 2px; width: 22px; height: 1px;
                    margin-left: -11px; background: var(--acu-tl-ink); pointer-events: none;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-page-btn.active { border-color: var(--acu-tl-ink) !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-nav-btn i { opacity: 0.7; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-nav-separator,
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-nav-actions-area { border-color: var(--acu-tl-line-soft) !important; }
                /* 排序模式的虚线提示要保留 */
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-nav-container.editing-order :is(.acu-nav-btn, .acu-action-btn) {
                    border: 1px dashed var(--acu-tl-mute) !important;
                }
                /* 选项按钮：细线框，悬停加深 */
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-opt-btn {
                    background: transparent !important; border: 1px solid var(--acu-tl-line) !important;
                    box-shadow: none !important; transform: none !important; color: var(--acu-tl-ink) !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-opt-btn:hover {
                    background: var(--acu-tl-wash) !important; border-color: var(--acu-tl-ink) !important;
                }

                /* 卡片：透明，四边细线；卡片内部的分隔改成更淡的实线 */
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-data-card {
                    background: transparent !important; border: none !important; border-bottom: 1px solid var(--acu-tl-line) !important;
                    box-shadow: none !important; transform: none !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-data-card::before { display: none !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-data-card:hover { border-bottom-color: var(--acu-tl-mute) !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-data-card.acu-card-selected { border-color: var(--acu-tl-ink) !important; outline: 1px solid var(--acu-tl-ink); outline-offset: -2px; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-card-header {
                    background: transparent !important; border-bottom: none !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-card-index { background: transparent !important; color: var(--acu-tl-mute) !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-grid-item, .acu-full-item) {
                    background: transparent !important; border: 1px solid var(--acu-tl-line-soft) !important; box-shadow: none !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-inline-item { border-bottom: 1px solid var(--acu-tl-line-soft) !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-grid-item, .acu-full-item, .acu-inline-item):hover { background: var(--acu-tl-wash) !important; }

                /* 仪表盘：卡槽之间只留细线，标题小一号、灰色 */
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-dash-container, .acu-dash-col) { background: transparent !important; box-shadow: none !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-dash-card {
                    background: transparent !important; box-shadow: none !important; border: none !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-dash-title {
                    background: transparent !important; border: none !important; color: var(--acu-tl-mute) !important;
                    font-weight: 500 !important; letter-spacing: 0.08em; justify-content: flex-start !important; text-align: left !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-dash-stat-row, .acu-dash-npc-item, .acu-dash-list-item) {
                    background: transparent !important; border: none !important; border-bottom: 1px solid var(--acu-tl-line-soft) !important; box-shadow: none !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-dash-stat-label { color: var(--acu-tl-mute) !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-dash-npc-item:hover { background: var(--acu-tl-wash) !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-tab-header { background: transparent !important; border-color: var(--acu-tl-line) !important; justify-content: flex-start !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-tab-btn:only-child {
                    color: var(--acu-tl-mute) !important; font-weight: 500 !important; letter-spacing: 0.08em; padding-left: 0 !important; cursor: default;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-tab-btn:only-child::after { display: none !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-tab-btn:only-child:hover { background: transparent !important; }

                /* 弹窗、单元格菜单、快速查看：与表格面板同一层半透明底（弹窗背后有遮罩压暗，不会花），细线框 */
                .acu-edit-overlay:not(.acu-transparent-mode) > .acu-edit-dialog:is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl),
                .acu-quick-view-card:is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl),
                .acu-cell-menu:is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) {
                    --acu-bg-panel: var(--acu-tl-sheet); --acu-card-bg: transparent; --acu-table-head: transparent;
                    background: var(--acu-tl-sheet) !important; color: var(--acu-tl-ink) !important;
                    border: 1px solid var(--acu-tl-line) !important; box-shadow: none !important;
                    backdrop-filter: blur(6px) !important; -webkit-backdrop-filter: blur(6px) !important;
                }
                .acu-edit-overlay:has(> :is(.acu-theme-traceline, .acu-theme-traceline-light)):not(.acu-transparent-mode),
                .acu-quick-view-overlay:has(> :is(.acu-theme-traceline, .acu-theme-traceline-light)) {
                    background: var(--acu-tl-scrim, rgba(0, 0, 0, 0.4)) !important;
                    backdrop-filter: none !important; -webkit-backdrop-filter: none !important;
                }
                .acu-edit-overlay:has(> .acu-theme-traceline-light):not(.acu-transparent-mode),
                .acu-quick-view-overlay:has(> .acu-theme-traceline-light) { background: rgba(0, 0, 0, 0.28) !important; }
                .acu-edit-overlay:has(> .acu-theme-traceline):not(.acu-transparent-mode),
                .acu-quick-view-overlay:has(> .acu-theme-traceline) { background: rgba(0, 0, 0, 0.6) !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-edit-header, .acu-quick-view-header) {
                    background: transparent !important; border-bottom: 1px solid var(--acu-tl-line) !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-cell-menu-item:hover { background: var(--acu-tl-wash) !important; }
                /* 设置页 */
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-section-header {
                    background: transparent !important; border: none !important; border-bottom: 1px solid var(--acu-tl-line) !important;
                    box-shadow: none !important; transform: none !important; margin-bottom: 0 !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-section-header:hover { background: var(--acu-tl-wash) !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-section-title { font-weight: 500 !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-section-title i { color: var(--acu-tl-mute) !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-section-content, .acu-settings-group) {
                    background: transparent !important; border: none !important; border-bottom: 1px solid var(--acu-tl-line) !important; box-shadow: none !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-control-row { border-bottom: 1px solid var(--acu-tl-line-soft) !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-btn-block {
                    background: transparent !important; border: 1px solid var(--acu-tl-line) !important; box-shadow: none !important; color: var(--acu-tl-ink) !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-btn-block:hover { background: var(--acu-tl-wash) !important; border-color: var(--acu-tl-ink) !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-close-pill {
                    background: transparent !important; color: var(--acu-tl-ink) !important;
                    border: 1px solid var(--acu-tl-ink) !important; box-shadow: none !important; transform: none !important; font-weight: 500 !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-close-pill:hover { background: var(--acu-tl-ink) !important; color: var(--acu-tl-solid) !important; filter: none !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(input:not([type="checkbox"]):not([type="radio"]):not([type="color"]):not([type="range"]), textarea, select, .acu-nice-select, .acu-stepper) {
                    background-color: transparent !important; border: 1px solid var(--acu-tl-line) !important;
                    box-shadow: none !important; color: var(--acu-tl-ink) !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(input, textarea, select):focus { border-color: var(--acu-tl-ink) !important; outline: none !important; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) select option { background: var(--acu-tl-solid); color: var(--acu-tl-ink); }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) .acu-step-val { border-color: var(--acu-tl-line) !important; }
                /* 开关：方形细线，开启时实心 */
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-slider-switch, .acu-switch-slider) {
                    background: transparent !important; border: 1px solid var(--acu-tl-off) !important; box-shadow: none !important; filter: none !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-slider-switch, .acu-switch-slider)::before {
                    background: var(--acu-tl-off) !important; box-shadow: none !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) input:checked + :is(.acu-slider-switch, .acu-switch-slider) {
                    background: var(--acu-tl-ink) !important; border-color: var(--acu-tl-ink) !important; box-shadow: none !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) input:checked + :is(.acu-slider-switch, .acu-switch-slider)::before {
                    background: var(--acu-tl-solid) !important;
                }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(.acu-color-circle, .acu-custom-color-btn).selected { box-shadow: none !important; outline: 1px solid var(--acu-tl-ink); outline-offset: 2px; }
                :is(.acu-theme-traceline, .acu-theme-traceline-light):not(#acu-tl) :is(button, input, select, textarea):focus-visible { outline: 1px solid var(--acu-tl-ink) !important; outline-offset: 2px; }

                /* ───────── 悬浮球形态（V17.8.1）─────────
                   主面板和行动选项窗口挂到 body 上、position:fixed，平时只显示一个可拖动的主球；点主球竖排展开
                   仪表盘/表格/行动选项小球。窗口位置/宽度/最大高度由 positionFloatWindow 写进 --acu-float-* 变量
                   （跟着 #sheld 的左右边、输入框的上沿走）。
                   写在透线规则之后：透线那条「本元素及子元素全部 border-radius:0」会把球压成方块，
                   这里用同等优先级、靠后的规则把球保持为圆形。 */
                .acu-wrapper.acu-float-mode, #acu-float-options.acu-float-window {
                    position: fixed !important; margin: 0 !important; display: none;
                    left: var(--acu-float-left, 8px); width: var(--acu-float-width, calc(100vw - 16px));
                    bottom: var(--acu-float-bottom, 12px); top: auto; z-index: 20000; box-sizing: border-box;
                }
                .acu-wrapper.acu-float-mode.acu-float-open, #acu-float-options.acu-float-window.acu-float-open { display: flex; flex-direction: column; animation: acuFloatIn 0.18s ease-out; }
                @keyframes acuFloatIn { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: none; } }
                .acu-wrapper.acu-float-mode .acu-data-display { max-height: var(--acu-float-panel-max, 70vh) !important; }
                /* 选项窗口浮在聊天正文上：底色用面板色（透线主题用它那层半透明 + 轻模糊），可滚动 */
                #acu-float-options.acu-float-window .acu-option-panel {
                    margin: 0 !important; max-height: var(--acu-float-panel-max, 60vh); overflow-y: auto;
                    background: var(--acu-tl-sheet, var(--acu-bg-panel)) !important;
                    box-shadow: 0 8px 30px var(--acu-shadow);
                    backdrop-filter: blur(6px) !important; -webkit-backdrop-filter: blur(6px) !important;
                }
                #acu-float-ball.acu-float-ball {
                    position: fixed; z-index: 20005; width: 46px; height: 46px; box-sizing: border-box;
                    border-radius: 50% !important; display: flex; align-items: center; justify-content: center;
                    background: var(--acu-bg-nav); border: 1px solid var(--acu-border); color: var(--acu-ui-color);
                    box-shadow: 0 4px 14px var(--acu-shadow); font-size: 18px; cursor: pointer;
                    touch-action: none; user-select: none; -webkit-user-select: none; -webkit-tap-highlight-color: transparent;
                    opacity: 0.82; transition: opacity 0.2s, transform 0.15s, left 0.2s ease, top 0.2s ease, background 0.2s, color 0.2s;
                    backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
                }
                #acu-float-ball.acu-float-ball:hover { opacity: 1; }
                #acu-float-ball.acu-float-ball.dragging { transition: none; opacity: 1; transform: scale(1.08); }
                /* 展开时主球变成 ×，仍在最上层：随时点它都能收起 */
                #acu-float-ball.acu-float-ball.active { opacity: 1; background: var(--acu-btn-active-bg); color: var(--acu-btn-active-text); border-color: transparent; }
                /* 有可选的行动选项时主球右上角一个小圆点 */
                #acu-float-ball.acu-float-ball.acu-float-has-dot::after {
                    content: ''; position: absolute; top: 2px; right: 2px; width: 9px; height: 9px;
                    border-radius: 50% !important; background: var(--acu-highlight, #e74c3c); border: 1px solid var(--acu-bg-panel);
                }
                /* 漏填提醒：主球外圈一道同色的环慢慢明暗。不动主球自己的 transform（拖动、吸附都在用） */
                #acu-float-ball.acu-float-ball.acu-float-overdue { opacity: 1; }
                #acu-float-ball.acu-float-ball.acu-float-overdue::before {
                    content: ''; position: absolute; inset: -4px; border-radius: 50% !important; pointer-events: none;
                    border: 2px solid currentColor; animation: acuOverdueSheen 2.6s ease-in-out infinite;
                }
                @media (prefers-reduced-motion: reduce) { #acu-float-ball.acu-float-ball.acu-float-overdue::before { animation: none; opacity: 0.7; } }
                /* 小球列：竖排，主球在下半屏时往上展开（column-reverse 让第一个小球最贴近主球） */
                #acu-float-menu.acu-float-menu {
                    position: fixed; z-index: 20004; display: none; flex-direction: column; gap: 10px;
                    width: 40px; pointer-events: none;
                }
                #acu-float-menu.acu-float-menu.acu-float-up { flex-direction: column-reverse; }
                #acu-float-menu.acu-float-menu.acu-float-open { display: flex; }
                #acu-float-menu .acu-float-sub {
                    position: relative; width: 40px; height: 40px; pointer-events: auto; cursor: pointer;
                    -webkit-tap-highlight-color: transparent; user-select: none; -webkit-user-select: none;
                    animation: acuFloatSubIn 0.16s ease-out both;
                }
                #acu-float-menu .acu-float-sub:nth-child(2) { animation-delay: 0.03s; }
                #acu-float-menu .acu-float-sub:nth-child(3) { animation-delay: 0.06s; }
                @keyframes acuFloatSubIn { from { opacity: 0; transform: scale(0.6); } to { opacity: 1; transform: none; } }
                #acu-float-menu .acu-float-sub .acu-float-sub-btn {
                    width: 40px; height: 40px; box-sizing: border-box; border-radius: 50% !important;
                    display: flex; align-items: center; justify-content: center; font-size: 15px;
                    background: var(--acu-bg-panel); border: 1px solid var(--acu-border); color: var(--acu-ui-color);
                    box-shadow: 0 3px 10px var(--acu-shadow); transition: background 0.15s, color 0.15s;
                }
                #acu-float-menu .acu-float-sub:hover .acu-float-sub-btn { background: var(--acu-btn-active-bg); color: var(--acu-btn-active-text); border-color: transparent; }
                /* 文字标签放在靠屏幕中间的一侧（球在右边 → 标签在左边） */
                #acu-float-menu .acu-float-sub .acu-float-sub-label {
                    position: absolute; top: 50%; right: 48px; transform: translateY(-50%); white-space: nowrap;
                    padding: 3px 10px; border-radius: 10px; font-size: 12px; font-weight: 600;
                    background: var(--acu-bg-panel); color: var(--acu-text-main); border: 1px solid var(--acu-border);
                    box-shadow: 0 2px 8px var(--acu-shadow);
                }
                #acu-float-menu.acu-float-side-left .acu-float-sub .acu-float-sub-label { right: auto; left: 48px; }
            </style>
        `;
        $('head').append(styles);
    };

    // 轻量指纹：每表行数 + 步长采样（前 20 行内隔行取）+ 末行全列。
    // 追平/填表主要写最新楼层（末行），也可能改更早楼层（中间行）；步长采样覆盖中间行变更，
    // 又避免对整份数据 JSON.stringify（大表/高楼层开销大）。顶层定义，供两个轮询共享。
    const lightFingerprint = (data) => {
        if (!data || typeof data !== 'object') return '';
        try {
            let out = '';
            const sheets = Object.keys(data).filter(k => k.startsWith('sheet_'));
            for (const k of sheets) {
                const s = data[k];
                if (!s || !Array.isArray(s.content) || s.content.length === 0) { out += k + ':0;'; continue; }
                out += k + ':' + s.content.length + ';';
                // N-02 列采样一致性：与 sheetFingerprints 统一全列采样，消除宽表第7+列盲区（开销+30%可接受）
                const n = s.content.length;
                const step = Math.max(1, Math.ceil(n / 40));
                for (let r = 0; r < n; r += step) {
                    const row = s.content[r];
                    if (Array.isArray(row)) {
                        for (let cc = 0; cc < row.length; cc++) out += (row[cc] ?? '') + '|';
                    }
                    out += ';';
                }
                // 末行全列（补最新楼层写入；若末行已被采样，此处重复但确定性一致）
                const last = s.content[n - 1];
                if (Array.isArray(last)) {
                    for (let cc = 0; cc < last.length; cc++) out += (last[cc] ?? '') + '|';
                }
                out += ';';
            }
            return out;
        } catch (_) { return String(Date.now()); }
    };

    // 是否处于用户编辑/弹窗上下文：排序模式、设置弹窗、单元格编辑、cell menu、快速预览任一打开即 true。
    // 顶层定义，供 init 的填表轮询与 bindEvents 的追平轮询共用（两者是兄弟 IIFE 闭包）。
    const inEditingContext = () => {
        const jq = getCore().$;
        return isEditingOrder || !!(jq && (jq('.acu-edit-overlay, .acu-cell-menu, .acu-quick-view-overlay').length));
    };

    // 消息选择器边界：宿主只认 `#chat` 的**直属子** `.mes`
    // （chat-dom-adapter.js:7 `directMessages()` = `:scope > .mes`），
    // 它的投影断言也按这个边界比对数量/顺序/mesid。用后代选择器（`#chat .mes`）
    // 在出现嵌套 `.mes` 时会把面板挂进内层那个，位置就错了。
    // 故下面所有取消息的地方一律用 children()，与宿主同边界。
    // TT 聊天 DOM 虚拟化（bounded ChatSurface）检测。三处消费：insertHtmlToPage 挂载决策、
    // handleChatMutation 归位决策、设置面板「TT 适配」分区显隐。仅虚拟化开启时才提供
    // 固定/滚动双模式；未开启（含纯 ST）一律走原 frontendPosition 逻辑，不给用户选择。
    const detectTTBounded = () => {
        let cs = null;
        try {
            cs = (typeof window !== 'undefined' && window.__TAURITAVERN__?.api?.chatSurface);
        } catch (_) {}
        if (cs && typeof cs.isManagedOwnershipRequired === 'function') {
            try {
                return !!cs.isManagedOwnershipRequired();
            } catch (_) {
                // TT 已暴露宿主 API 但状态尚未初始化时 fail-safe 到 bounded 路径，
                // 避免误走 $chat.append 直挂导致几何漂移。
                return true;
            }
        }
        // 老宿主兜底：**故意保留**，不要当死代码删掉。
        // 它朝「是 bounded」的方向 fail-safe：命中就按虚拟化路径走（不碰 #chat 直属），
        // 删掉则老宿主会落到下面的 return false → 走原生直挂 #chat → 触发
        // `Bounded ChatSurface contains an unknown direct child`。一个永不命中的兜底
        // 换成「命中即 fault」，不划算。
        // 2.3.0 起该设置已改存 Rust settings（chat-virtualization-state.js:12），
        // 本仓无任何 localStorage 写入，所以这条在现代 TT 上确实不命中；
        // 且 `__TAURITAVERN__` 由 bootstrap.js:288 装载，早于扩展加载，
        // 因此「API 完全不在」在 TT 上不可达，在 ST 上则是正确答案（ST 从不虚拟化）。
        try {
            if (typeof localStorage !== 'undefined' && localStorage.getItem('chat_virtualization_enabled') === 'true') return true;
        } catch (_) {}
        return false;
    };

    // 深拷贝工具：避免对外暴露数据库内部对象的引用，防止前端就地修改污染 DB 运行时状态。
    // 高楼层大数据时 structuredClone/JSON 都可能抛错，必须有最终兜底，不能让调用方被异常打断。
    const cloneTableData = (data) => {
        if (!data || typeof data !== 'object') return data;
        try { return structuredClone(data); }
        catch (e1) {
            try { return JSON.parse(JSON.stringify(data)); }
            catch (e2) {
                console.warn('[ACU-UI] cloneTableData failed, returning detached sheet shell:', e2);
                // 最后兜底：按 sheet 浅拷贝 + content 逐行 slice（字符串是不可变原语可安全共享）。
                // 绝不返回 DB 活引用（9.0 exportTableAsJson 返回 currentJsonTableData_ACU 本体，
                // 就地写会绕过 DB 事务/校验/引用替换）。连这都失败则返回 null，宁可不缓存。
                const shell = {};
                try {
                    for (const k of Object.keys(data)) {
                        const v = data[k];
                        if (v && typeof v === 'object' && Array.isArray(v.content)) {
                            shell[k] = { ...v, content: v.content.map(r => Array.isArray(r) ? r.slice() : r) };
                        } else {
                            shell[k] = v;
                        }
                    }
                } catch (_) { return null; }
                return shell;
            }
        }
    };

    // 逐表轻量指纹(性能审查 P1-1):对每个 sheet 独立算指纹,用于定位「哪几张表真的变了」,
    // 支持只 clone 变化表、复用其余表缓存(避免填表/追平期间每 1.5-2s 全表深拷贝 8.3MB)。
    //
    // ⚠ 采样边界(勿夸大):步长是 ceil(content.length/40),所以 **content.length ≤ 40 时是
    // 全行覆盖**(含表头行,表头行恒被采样 → 列增删/列位移必被检出);超过 40 行即隔行抽样,
    // 「行数不变、列数不变、仅未采样中间行的值不同」这种替换不会被检出。
    // 这是**已知取舍**(全量取值等于一次深拷贝,正是 P1-1 要避免的),不是已消除的盲区。
    // 写安全不依赖本信号——身份闸门读的是 DB 活引用(见 readLiveTableData),
    // 因此这里的漏检最坏只表现为「显示略滞后」,不会导致写错行。
    const sheetFingerprints = (data) => {
        const out = {};
        if (!data || typeof data !== 'object') return out;
        try {
            const sheets = Object.keys(data).filter(k => k.startsWith('sheet_'));
            for (const k of sheets) {
                const s = data[k];
                if (!s || !Array.isArray(s.content) || s.content.length === 0) { out[k] = k + ':0;'; continue; }
                let fp = k + ':' + s.content.length + ';';
                // 全列采样 + 均匀约 40 行覆盖(步长随行数缩放)。注意边界:
                // content.length ≤ 40 → step=1 → 全行覆盖;> 40 → 隔行抽样(见上方说明)。
                const n = s.content.length;
                const step = Math.max(1, Math.ceil(n / 40));
                for (let r = 0; r < n; r += step) {
                    const row = s.content[r];
                    if (Array.isArray(row)) {
                        for (let cc = 0; cc < row.length; cc++) fp += (row[cc] ?? '') + '|';
                    }
                    fp += ';';
                }
                const last = s.content[n - 1];
                if (Array.isArray(last)) {
                    for (let cc = 0; cc < last.length; cc++) fp += (last[cc] ?? '') + '|';
                }
                fp += ';';
                out[k] = fp;
            }
            return out;
        } catch (_) { return out; }
    };

    // 按表克隆(性能审查 P1-1):对比新旧逐表指纹,只深拷贝变化的 sheet,其余 sheet 复用旧缓存引用。
    // 保持「克隆副本」不变式(读/写路径依赖非 DB 引用副本),但粒度从全表降到单表——
    // 填表/追平期间通常只有 1-2 张表在变,其余表(如 8.3MB 里的历史大表)不再每次深拷贝。
    const cloneTableDataPartial = (raw, oldCached, precomputedNewFp) => {
        if (!raw || typeof raw !== 'object') return raw;
        // cloneOne 双失败时返回 undefined（绝不返回 v——那会把 DB 活引用漏进缓存，
        // 后续就地写直接改 DB 运行时视图）；调用方检测到 undefined 退回全量克隆兜底。
        const cloneOne = (v) => { try { return structuredClone(v); } catch (_) { try { return JSON.parse(JSON.stringify(v)); } catch (__) { return undefined; } } };
        try {
            const newFp = precomputedNewFp || sheetFingerprints(raw);
            const oldFp = sheetFingerprints(oldCached);
            const sheets = Object.keys(raw).filter(k => k.startsWith('sheet_'));
            // 表集合差检测(第二轮审查 P1-1-B):raw 与 oldCached 的 sheet key 列表不等
            // (增表/删表) → 指纹循环不覆盖「oldFp 有而 newFp 无」的表,直接全量克隆,
            // 避免被删表残留在缓存中继续渲染。
            if (oldCached && typeof oldCached === 'object') {
                const oldSheets = Object.keys(oldCached).filter(k => k.startsWith('sheet_')).sort();
                const newSheets = sheets.slice().sort();
                if (oldSheets.length !== newSheets.length || oldSheets.some((k, i) => k !== newSheets[i])) {
                    return cloneTableData(raw);
                }
            }
            let anyChanged = false;
            for (const k of sheets) { if (newFp[k] !== oldFp[k]) { anyChanged = true; break; } }
            if (!anyChanged && oldCached) return oldCached; // 指纹全同 = 数据未动,直接复用旧缓存
            const out = {};
            for (const k of Object.keys(raw)) {
                if (!k.startsWith('sheet_')) { const c0 = cloneOne(raw[k]); if (c0 === undefined) return cloneTableData(raw); out[k] = c0; continue; } // 非 sheet 元数据克隆
                if (!oldCached || newFp[k] !== oldFp[k]) {
                    const c1 = cloneOne(raw[k]); // 变化表(或无旧缓存):克隆新副本
                    if (c1 === undefined) return cloneTableData(raw); // 双失败退回全量克隆(其兜底逐行 slice,不漏 DB 引用)
                    out[k] = c1;
                } else {
                    out[k] = oldCached[k]; // 未变化表:复用旧缓存引用(读路径只读,安全)
                }
            }
            return out;
        } catch (_) { return cloneTableData(raw); } // 兜底:异常时退回全量克隆
    };

    // 缓存数据来源的原始引用：exportTableAsJson 返回 DB 内部 currentJsonTableData_ACU，
    // DB 在数据合并时以不可变式替换整个对象（_set_currentJsonTableData_ACU 换新引用）。
    // 引用相同 = 数据未变 → forceRefresh 时可跳过深拷贝直接复用缓存，避免高频全表 clone。
    // ⚠ 已知例外（交叉验证确认）：DB 的 SqlTableService._ensureTablesFromTemplate 在 SQLite
    // 缺表建表时会原地往活对象加 sheet key（引用不变但表集合变），故引用未变时仍须比对表集合。
    let lastRawTableRef = null;
    // 标记最近一次 getTableData 是否产生了新数据（引用变化 → 需要重算 diffMap）
    let lastTableDataRefreshed = false;
    // 上次缓存的表集合指纹（sheet key 名 + 数量），用于捕获"引用不变但新增/删除了表"的建表场景
    let lastTableSetFingerprint = '';
    // ⚠ 已知例外之二：missingSheets 的入选判据是「SQLite 里缺该物理表」
    // （sql-table-service.ts `!existingTables.has(runtimeTableName)`），**不是**「视图里缺该 key」。
    // 于是一张已存在于视图、但物理表缺失（休眠表恢复 / 删楼回滚重建 runtime / DDL 名解析变化）的表
    // 会被 `currentView[key] = sheet` **整对象原地替换**——引用不变、key 集合也不变，
    // 上面两个信号都不亮，缓存克隆会陈旧。
    //
    // 职责分工（重要，别把安全寄托在指纹上）：
    //   · **写安全**由 readLiveTableData 承担——身份闸门读 DB 活引用，
    //     活引用是自更新的，原地替换对任何持有者立即可见，故不依赖任何采样启发式。
    //   · 第三个信号只负责**渲染新鲜度**：尽量少做无谓的深拷贝，同时让显示跟上数据。
    //     它的边界见 sheetFingerprints 上方说明（content.length ≤ 40 全覆盖，超过则抽样）。
    let lastSheetFingerprints = null;
    const sheetFingerprintsChanged = (newFp) => {
        const oldFp = lastSheetFingerprints;
        if (!oldFp) return true;
        const nk = Object.keys(newFp);
        const ok = Object.keys(oldFp);
        if (nk.length !== ok.length) return true;
        for (const k of nk) { if (newFp[k] !== oldFp[k]) return true; }
        return false;
    };

    // 轻量表集合指纹：只列 sheet key 名与数量，成本极低
    const tableSetFingerprint = (raw) => {
        if (!raw || typeof raw !== 'object') return '';
        const keys = Object.keys(raw).filter(k => k.startsWith('sheet_')).sort();
        return keys.join(',') + '#' + keys.length;
    };

    const getTableData = (forceRefresh = false) => {
        if (!forceRefresh && cachedTableData) {
            lastTableDataRefreshed = false;
            return cachedTableData;
        }
        try {
            const api = getCore().getDB();
            const raw = api && api.exportTableAsJson ? api.exportTableAsJson() : null;
            // 引用未变时仍比对表集合：DB 建表场景会原地加 sheet key（引用不变但表集合变）
            const setFp = tableSetFingerprint(raw);
            const setChanged = setFp !== lastTableSetFingerprint;
            // 第三信号：逐表内容指纹，捕获「引用不变 + 表集合不变 + 同 key 被整表原地替换」
            const sheetFp = sheetFingerprints(raw);
            const contentChanged = sheetFingerprintsChanged(sheetFp);
            // 引用未变 + 表集合未变 + 逐表内容未变 + 已有缓存 → 数据确实没动，复用缓存跳过 clone
            if (forceRefresh && raw === lastRawTableRef && !setChanged && !contentChanged && cachedTableData) {
                lastTableDataRefreshed = false;
                return cachedTableData;
            }
            lastRawTableRef = raw;
            lastTableSetFingerprint = setFp;
            lastSheetFingerprints = sheetFp;
            lastTableDataRefreshed = true;
            // 关键：exportTableAsJson 返回的是 DB 内部 currentJsonTableData_ACU 的直接引用，
            // 必须深拷贝后再对外返回，否则前端的就地修改会绕过 DB 的事务/校验逻辑。
            // 性能审查 P1-1：按表克隆——只深拷贝指纹变化的 sheet，其余 sheet 复用旧缓存，
            // 填表/追平期间避免每 1.5-2s 全表 8.3MB 深拷贝。
            const data = cloneTableDataPartial(raw, cachedTableData, sheetFp);
            if (data) {
                // R-2:仅当产生新对象(数据真正变化/表集合差全量)时递增 dataVersion;
                // 指纹全同复用旧缓存时 data===cachedTableData,不递增,避免搜索缓存无谓失效。
                if (data !== cachedTableData) dataVersion++;
                cachedTableData = data;
            }
            return data;
        } catch (e) {
            console.error('[ACU-UI] getTableData failed:', e);
            lastTableDataRefreshed = false;
            return cachedTableData || null;
        }
    };

    // 从数据模型读回某个单元格的原文。
    // 取代表格单元格上一度内嵌的 data-val 属性（已因体积暴涨被移除）：
    // 页面上的 cell 带 data-key/data-row/data-col，row 是 0 起的数据行索引，
    // 对应 content[rowIdx + 1]（content[0] 是表头）。读不到时退回可见文本，
    // 保证 showCellMenu 至少有个可编辑的起手内容，不至于空白。
    const readCellValue = (cell, rowIdx, colIdx, tableKey) => {
        try {
            const data = getTableData(false) || cachedTableData;
            const sheet = data && tableKey ? data[tableKey] : null;
            const content = sheet && Array.isArray(sheet.content) ? sheet.content : null;
            if (content) {
                const row = content[rowIdx + 1];
                if (Array.isArray(row)) {
                    // 空单元格(null/undefined)是有效取值，必须返回 '' 而不是继续往下走：
                    // 走到 DOM 兜底会把页面上渲染出的字面量 "null" 当成原文，用户不改直接保存
                    // 就会把字符串 "null" 持久化进数据库。
                    if (colIdx >= 0 && colIdx < row.length) return cellText(row[colIdx]);
                    return '';
                }
            }
        } catch (_) { /* 走可见文本兜底 */ }
        // 兜底：从单元格可见内容反取（先精确子元素，再退到整体文本）
        try {
            const $c = $(cell);
            const $t = $c.find('.acu-grid-value, .acu-full-value, .acu-inline-value, .acu-editable-title').first();
            const txt = ($t.length ? $t.text() : $c.text());
            return cellText(txt);
        } catch (_) { return ''; }
    };

    // 手动编辑总闸门：设置里「允许手动编辑表格」默认关闭。关闭时前端仅可查看。
    // 判定逻辑收敛于此，但**每个写库入口都要各自调用**（saveDataToDatabaseImpl /
    // insertRow / 批量 deleteRow 三处直连路径 + 事件绑定层），不能只改这一处。
    // 只拦前端手改：数据库自身填表/追平/正文替换、以及数据库自带的表格编辑器不经过这些入口。
    const isTableEditAllowed = () => getConfig().allowTableEdit === true;

    // 闸门拒绝时的统一提示（静默失败会让用户以为功能坏了）。
    const notifyEditBlocked = () => {
        if (window.toastr) window.toastr.warning('当前为只读模式，未开启手动编辑。如需修改表格，请到「全能设置」开启「允许手动编辑表格」。');
    };

    const saveDataToDatabaseImpl = async (tableData, skipRender = false, updateContext = null) => {
        // 最深闸门：任何写库请求在此被拦。UI 层也已各自拦截，这里是防止将来新增调用点绕过。
        if (!isTableEditAllowed()) { notifyEditBlocked(); return false; }
        if (isSaving) return false;
        if (tableData && typeof tableData === 'object') {
            if (!tableData.mate) {
                tableData.mate = { type: 'chatSheets', version: 1 };
            }
            // 9.0 存储契约：顶层键必须是导出视图里的 sheet_* 稳定键。自造随机键会与
            // DB 的稳定 sheetKey（显示名 slug）身份归并冲突/物理表名碰撞，一律拒绝保存。
            if (!Object.keys(tableData).some(k => k.startsWith('sheet_'))) {
                console.warn('[ACU-API] 保存被拒：数据缺少 sheet_* 顶层键（不自造随机 sheetKey，避免与 DB 9.0 身份契约冲突）');
                if (window.toastr) window.toastr.error('保存被拒：表格数据结构异常，请刷新后重试。');
                return false;
            }
        }
        const { $ } = getCore();
        const $saveBtn = $('#acu-btn-save-global');
        let originalIcon = '';

        const executeCoreSave = async () => {
            isSaving = true;
            const api = getCore().getDB();
            let saveSuccessful = false;
            let preciseRejected = false;

            try {
                if (api && updateContext) {
                    let apiResult;
                    let preciseApiCalled = false;
                    if (updateContext.type === 'cell_edit' && api.updateCell) {
                        preciseApiCalled = true;
                        apiResult = await api.updateCell(updateContext.tableName, updateContext.rowIndex + 1, updateContext.colIndex, updateContext.newValue);
                    } else if (updateContext.type === 'row_edit' && api.updateRow) {
                        preciseApiCalled = true;
                        apiResult = await api.updateRow(updateContext.tableName, updateContext.rowIndex + 1, updateContext.updateObj);
                    } else if (updateContext.type === 'row_delete' && api.deleteRow) {
                        preciseApiCalled = true;
                        apiResult = await api.deleteRow(updateContext.tableName, updateContext.rowIndex + 1);
                    }
                    // 未调用到与当前操作对应的精确 API 时，apiResult 仍是 undefined；
                    // 必须按“未执行/拒绝”处理，不能把旧库的 import 兜底误判为成功。
                    if (!preciseApiCalled) {
                        preciseRejected = true;
                    } else if (apiResult !== false) {
                        saveSuccessful = true;
                    } else {
                        preciseRejected = true;
                    }
                }
            } catch (apiErr) {
                preciseRejected = true;
                console.warn('[ACU-API] API 调用失败:', apiErr);
            }

            // 9.0 存储护栏：import 是全量 data_replace（绕过表锁/填表互斥，陈旧克隆会整库回退
            // 并重建 SQLite 引擎）。有精确写 API 时绝不降级全量——被拒即如实报错；
            // 仅当 DB 完全没有精确 API（旧版）时 import 才是合法通道。
            const hasPreciseApi = !!(api && (api.updateCell || api.updateRow || api.deleteRow || api.insertRow));
            if (!saveSuccessful && preciseRejected && hasPreciseApi) {
                // 具体提示由调用方统一展示，避免同一次拒绝在内部/外层/调用方重复弹 toast。
                return false;
            }
            if (!saveSuccessful && !hasPreciseApi && api && api.importTableAsJson) {
                try {
                    saveSuccessful = await api.importTableAsJson(JSON.stringify(tableData));
                } catch (bulkErr) {
                    console.warn('[ACU-API] 全量保存异常:', bulkErr);
                }
            }

            return !!saveSuccessful;
        };

        try {
            if (!skipRender) {
                originalIcon = $saveBtn.html();
                $saveBtn.html('<i class="fa-solid fa-spinner fa-spin"></i>').prop('disabled', true);
            }

            const saveResult = await UpdateController.runSilently(executeCoreSave);
            if (saveResult === false) {
                throw new Error('保存失败');
            }

            cachedTableData = null;
            if (!skipRender) {
                if (window.toastr) window.toastr.success('保存成功！');
                $('.acu-highlight-changed').removeClass('acu-highlight-changed');
                currentDiffMap.clear();
                saveSnapshot(tableData);
                renderInterface(true);
            }
            return true;
        } catch (e) {
            console.error("Save failed:", e);
            // 单元格/整行/插入调用方各自负责回滚与用户提示，避免同一次拒绝重复弹 toast。
            return false;
        } finally {
            isSaving = false;
            if (!skipRender && $saveBtn.length) {
                $saveBtn.html(originalIcon || '<i class="fa-solid fa-save"></i>').prop('disabled', false);
            }
        }
    };

    // 串行包装层：无论调用方是否在上一笔保存完成前再次编辑，第二次请求都会排队，
    // 而不是直接返回 false 让上层把乐观值回滚并误报保存失败。
    const saveDataToDatabase = (tableData, skipRender = false, updateContext = null) => {
        const run = () => saveDataToDatabaseImpl(tableData, skipRender, updateContext);
        const queued = saveQueue.then(run, run);
        saveQueue = queued.catch(() => {});
        return queued;
    };

    // 空表读取诊断：「没有表」和「有表但只有表头」是两回事。如果前端读到的全是空表，
    // 而当前聊天里却保存过表格数据，多半是装了两份数据库——数据库在导入时就把公共接口
    // 挂到酒馆窗口上，早于它自己的重复实例检查，后加载的那份（内存是空的）会覆盖接口。
    // 前端拿不到另一份实例的数据，只能把情况讲清楚，提示用户只保留一份。
    const STORED_TABLE_KEYS = ['TavernDB_ACU_IsolatedData', 'TavernDB_ACU_Data', 'TavernDB_ACU_IndependentData', 'TavernDB_ACU_SummaryData'];
    const countStoredTableFloors = () => {
        try {
            const w = window.parent || window;
            const ST = w.SillyTavern || window.SillyTavern;
            const chat = ST && typeof ST.getContext === 'function' ? ST.getContext()?.chat : null;
            if (!Array.isArray(chat)) return null;
            let floors = 0;
            for (const message of chat) {
                if (!message || typeof message !== 'object') continue;
                if (STORED_TABLE_KEYS.some(key => {
                    const value = message[key];
                    if (value == null || value === '') return false;
                    return typeof value !== 'object' || Object.keys(value).length > 0;
                })) floors++;
            }
            return floors;
        } catch (_) { return null; }
    };
    const countDatabaseMenuEntries = () => {
        try { return (window.parent || window).document.querySelectorAll('#extensionsMenu .fa-database').length; }
        catch (_) { return null; }
    };
    const auditTableRows = (data) => {
        const audit = { tables: 0, withRows: 0, rows: 0 };
        if (!data || typeof data !== 'object') return audit;
        for (const key of Object.keys(data)) {
            const sheet = data[key];
            if (!key.startsWith('sheet_') || !sheet || !sheet.name || !Array.isArray(sheet.content)) continue;
            audit.tables++;
            const rows = Math.max(0, sheet.content.length - 1);
            audit.rows += rows;
            if (rows) audit.withRows++;
        }
        return audit;
    };
    // 表都在但全是空表，且聊天里保存过表格 → 返回统计；否则 null
    const getEmptyReadMismatch = (data = cachedTableData) => {
        const audit = auditTableRows(data);
        if (!audit.tables || audit.rows) return null;
        const floors = countStoredTableFloors();
        return floors ? { ...audit, floors } : null;
    };
    const EMPTY_MISMATCH_HINT = '前端读到的全是空表，但当前聊天里保存过表格数据。如果数据库自带的编辑器里能看到内容，多半是数据库装了两份（例如插件版和酒馆助手脚本版同时启用、全局脚本和角色脚本里各一份，或新旧版本同时启用），前端连到了没有数据的那一份。请只保留一份最新版数据库，然后刷新酒馆页面。';
    const getTableReadReport = (data) => {
        const api = getCore().getDB();
        const audit = auditTableRows(data);
        const floors = countStoredTableFloors();
        const menuEntries = countDatabaseMenuEntries();
        const lines = [
            `前端：V${EXT_VERSION}`,
            `数据库接口：${api ? '已连接' : '未连接'}；exportTableAsJson：${typeof api?.exportTableAsJson === 'function' ? '有' : '无'}`,
            `表格：${audit.tables} 张；有数据的表：${audit.withRows}；数据行：共 ${audit.rows} 行`,
            `聊天中保存过表格的楼层：${floors === null ? '无法读取' : floors}；扩展菜单数据库入口：${menuEntries === null ? '无法读取' : menuEntries}`,
            '诊断仅包含状态和数量，不包含表格、聊天内容或账号信息。'
        ];
        if (menuEntries > 1) lines.push('扩展菜单里有多个数据库入口，可能同时启用了多份数据库。');
        let message = '';
        if (!api) message = '没有连接到数据库接口：请确认数据库已安装并启用，然后刷新酒馆页面。';
        else if (!audit.tables) message = '暂时没有读到任何表格：如果是新聊天，发一条消息等数据库建表后会自动显示。';
        else if (!audit.rows) message = floors ? EMPTY_MISMATCH_HINT : '已读取到表格，但所有表都还没有数据（只有表头）。填表完成后会自动显示。';
        return { message, text: lines.join('\n'), warn: !!(api && audit.tables && !audit.rows && floors) };
    };

    // 在数据库里给表加了新列后，老的行数组常常没补齐新列（选项面板那边早就按表头列数遍历了）。
    // 卡片、详情、整行编辑、仪表盘按行数组长度遍历的话，新列既看不到也点不到，这里按表头补齐空格。
    const padRowToHeaders = (row, headerLen) => {
        if (!Array.isArray(row)) return [];
        if (!(headerLen > row.length)) return row;
        const out = row.slice();
        for (let i = row.length; i < headerLen; i++) out.push('');
        return out;
    };

    const processJsonData = (json) => {
        const tables = {};
        if (!json || typeof json !== 'object') return {};
        try {
            for (const sheetId in json) {
                const sheet = json[sheetId];
                if (!sheet || typeof sheet !== 'object' || !sheet.name) continue;
                // content 可能缺失/非数组（脏数据、半残快照）；一律兜底为空表，避免上层 throw
                const content = Array.isArray(sheet.content) ? sheet.content : [];
                const headers = Array.isArray(content[0]) ? content[0] : [];
                const rows = content.length > 1 ? content.slice(1) : [];
                tables[sheet.name] = { key: sheetId, headers, rows };
            }
        } catch (e) {
            console.warn('[ACU-UI] processJsonData partial failure:', e);
        }
        // 始终返回对象，调用方无需再判 null（旧实现返回 null 会让 Object.keys 直接抛错）
        return tables;
    };
    
    const showSettingsModal = () => {
        const { $ } = getCore();
        if (!$) {
            if (window.toastr) window.toastr.error('设置面板打开失败：jQuery 未就绪');
            return;
        }
        $('.acu-edit-overlay').remove();
        const config = getConfig();
        let allTableNames = [];
        // 每张表的数据行数 + 读取诊断（空表/两份数据库时自动展开并标红）
        const tableRowCounts = { total: 0 };
        let readReport = { message: '', text: '', warn: false };
        try {
            const rawData = getTableData();
            const processed = processJsonData(rawData || {});
            allTableNames = Object.keys(processed || {});
            allTableNames.forEach(n => { const c = (processed[n].rows || []).length; tableRowCounts[n] = c; tableRowCounts.total += c; });
            readReport = getTableReadReport(rawData);
        } catch (e) {
            console.warn('[ACU-UI] showSettingsModal: 读取表名失败，以空列表继续:', e);
            allTableNames = [];
        }
        const reversedTables = getReverseOrderTables();
        const hiddenTables = getHiddenTables();
        
        const modalStyles = `
        <style>
            .acu-edit-overlay { 
                position: fixed !important; top: 0; left: 0; right: 0; bottom: 0; 
                background: rgba(0, 0, 0, 0.5) !important; 
                z-index: 2147483647 !important; 
                display: flex !important; 
                align-items: center; justify-content: center;
                opacity: 0; animation: acuFadeIn 0.2s forwards;
            }
            .acu-edit-dialog { 
                background: var(--acu-bg-panel) !important; 
                color: var(--acu-text-main) !important; 
                border: 1px solid var(--acu-border) !important; 
                display: flex; flex-direction: column;
                box-shadow: 0 10px 50px rgba(0,0,0,0.3) !important;
                transition: background 0.3s, box-shadow 0.3s, opacity 0.3s, transform 0.3s;
                overflow: hidden;
            }
            @media (min-width: 769px) {
                .acu-edit-dialog { 
                    width: 60% !important; max-width: 800px !important; min-width: 400px;
                    height: auto !important; max-height: 70vh !important;
                    border-radius: 16px !important;
                    margin: auto !important;
                }
            }
            @media (max-width: 768px) {
                .acu-edit-overlay {
                    display: block !important;
                    height: 100vh !important;
                    height: 100dvh !important;
                }
                .acu-edit-dialog {
                    position: absolute !important;
                    bottom: 0 !important;
                    left: 0 !important;
                    margin: 0 !important;
                    width: 100% !important;
                    max-width: 100% !important;
                    height: 70vh !important;
                    border-radius: 20px 20px 0 0 !important;
                    animation: acuSlideUp 0.3s cubic-bezier(0.2, 0.8, 0.2, 1);
                    transform-origin: bottom center;
                }
            }
            @keyframes acuFadeIn { from { opacity: 0; } to { opacity: 1; } }
            @keyframes acuSlideUp { from { transform: translateY(100%); } to { transform: translateY(0); } }
            .acu-control-row {
                display: flex; justify-content: space-between; align-items: center;
                padding: 12px 0;
                border-bottom: 1px dashed var(--acu-border);
            }
            .acu-control-row:last-child { border-bottom: none; }
            .acu-label-col { display: flex; flex-direction: column; gap: 4px; max-width: 60%; }
            .acu-label-main { font-size: 12px; font-weight: bold; color: var(--acu-text-main); }
            .acu-label-sub { font-size: 10px; color: var(--acu-text-sub); }
            .acu-input-col { width: 40%; display: flex; justify-content: flex-end; align-items: center; }
			.acu-switch {
				position: relative; display: inline-block; width: 40px; height: 20px;
                -webkit-tap-highlight-color: transparent;
			}
			.acu-switch input { opacity: 0; width: 0; height: 0; }
            .acu-slider-switch {
                position: absolute; cursor: pointer;
                top: 0; left: 0; right: 0; bottom: 0;
                background-color: var(--acu-border);
                transition: .4s; border-radius: 34px;
                border: 1px solid rgba(0,0,0,0.15);
                box-sizing: border-box;
            }
            .acu-slider-switch:before {
                position: absolute; content: "";
                height: 16px; width: 16px; left: 1px; bottom: 1px;
                background-color: white; transition: .4s; border-radius: 50%;
                box-shadow: 0 2px 4px rgba(0,0,0,0.2);
            }
			input:checked + .acu-slider-switch { background-color: var(--acu-ui-color) !important; border: 1px solid var(--acu-ui-color) !important; opacity: 1 !important; }
			input:checked + .acu-slider-switch:before { transform: translateX(20px); background-color: #ffffff !important; box-shadow: 0 1px 3px rgba(0,0,0,0.3); }
            .acu-sub-setting {
                background: rgba(0,0,0,0.02);
                padding-left: 20px !important;
                display: none;
            }
            .acu-color-row {
                display: flex; gap: 8px; justify-content: flex-end; flex-wrap: nowrap;
            }
            .acu-color-circle {
                width: 22px; height: 22px; border-radius: 50%; cursor: pointer;
                border: 2px solid transparent; transition: all 0.3s cubic-bezier(0.34, 1.56, 0.64, 1);
                position: relative;
                flex-shrink: 0;
                -webkit-tap-highlight-color: transparent;
                outline: none;
            }
            .acu-color-circle:hover { transform: scale(1.15); }
            .acu-color-circle:active { transform: scale(0.9); }
            .acu-color-circle.selected {
                border-color: var(--acu-ui-color);
                box-shadow: 0 4px 12px rgba(0,0,0,0.2);
                transform: scale(1.25);
            }
            .acu-color-circle.selected::after {
                content: ''; position: absolute; top: 50%; left: 50%;
                width: 6px; height: 6px; background: var(--acu-ui-color);
                border-radius: 50%; transform: translate(-50%, -50%);
                opacity: 0.7;
            }
            .acu-nice-select {
                appearance: none !important; border: 1px solid var(--acu-border) !important; background-color: var(--acu-btn-bg) !important;
                color: var(--acu-text-main) !important; padding: 6px 24px 6px 10px !important; border-radius: 8px !important;
                font-size: 12px !important; text-align: center !important; font-weight: bold !important; outline: none !important; box-shadow: none !important;
                background-image: url("data:image/svg+xml;charset=US-ASCII,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22292.4%22%20height%3D%22292.4%22%3E%3Cpath%20fill%3D%22%23999%22%20d%3D%22M287%2069.4a17.6%2017.6%200%200%200-13-5.4H18.4c-5%200-9.3%201.8-12.9%205.4A17.6%2017.6%200%200%200%200%2082.2c0%205%201.8%209.3%205.4%2012.9l128%20127.9c3.6%203.6%207.8%205.4%2012.8%205.4s9.2-1.8%2012.8-5.4L287%2095c3.5-3.5%205.4-7.8%205.4-12.8%200-5-1.9-9.2-5.5-12.8z%22%2F%3E%3C%2Fsvg%3E") !important;
                background-repeat: no-repeat !important; background-position: right 8px center !important; background-size: 10px !important;
                min-width: 100px !important;
            }
            .acu-nice-slider { width: 100% !important; height: 6px !important; background: var(--acu-text-sub) !important; opacity: 0.5; border-radius: 3px !important; outline: none !important; appearance: none !important; }
            .acu-nice-slider::-webkit-slider-thumb { appearance: none !important; width: 20px !important; height: 20px !important; background: var(--acu-text-main) !important; border: 2px solid var(--acu-highlight) !important; border-radius: 50% !important; cursor: pointer !important; box-shadow: 0 2px 5px rgba(0,0,0,0.2) !important; }
            .acu-settings-group { background: var(--acu-table-head); border-radius: 12px; padding: 0 15px; margin-bottom: 10px; border: 1px solid rgba(0,0,0,0.05); }
            .acu-edit-header { padding: 10px 20px; border-bottom: 1px solid var(--acu-border); display: flex; justify-content: space-between; align-items: center; background: rgba(0,0,0,0.02); }
            .acu-close-pill {
                background-color: var(--acu-ui-color) !important;
                color: var(--acu-menu-bg) !important;
                border: none !important;
                padding: 6px 20px;
                border-radius: 20px;
                font-weight: bold; font-size: 12px;
                cursor: pointer;
                box-shadow: 0 4px 10px var(--acu-highlight-bg);
                transition: transform 0.2s, filter 0.2s;
                display: inline-flex; align-items: center; justify-content: center;
            }
            .acu-close-pill:hover {
                filter: brightness(0.85);
                transform: scale(1.05);
            }
            .acu-btn-block {
                width: 100%;
                display: flex;
                justify-content: center;
                align-items: center;
                background: var(--acu-btn-bg);
                color: var(--acu-text-main);
                border: 1px solid var(--acu-border);
                border-radius: 8px;
                cursor: pointer;
                transition: background 0.2s;
                text-align: center;
            }
            .acu-btn-block:hover {
                background: var(--acu-btn-hover);
            }
            

            .acu-edit-overlay.acu-transparent-mode { background: transparent !important; backdrop-filter: none !important; }
            .acu-edit-overlay.acu-transparent-mode .acu-edit-dialog { background: transparent !important; box-shadow: none !important; border: none !important; }
            .acu-edit-overlay.acu-transparent-mode .acu-edit-dialog > *:not(.acu-settings-content) { opacity: 0; pointer-events: none; }
            .acu-edit-overlay.acu-transparent-mode .acu-settings-group { background: transparent !important; border: none !important; }
            .acu-edit-overlay.acu-transparent-mode .acu-control-row { opacity: 0; pointer-events: none; }
            .acu-edit-overlay.acu-transparent-mode .acu-settings-content > div:not(.acu-settings-group) { opacity: 0; pointer-events: none; }
            .acu-edit-overlay.acu-transparent-mode .acu-control-row.acu-active-control { opacity: 1; pointer-events: auto; background: var(--acu-bg-panel); border-radius: 8px; box-shadow: 0 4px 20px rgba(0,0,0,0.3); border: 1px solid var(--acu-border); }
            
            .acu-theme-aurora .acu-slider-switch { background-color: rgba(226, 232, 240, 0.2) !important; border-color: rgba(226, 232, 240, 0.2) !important; opacity: 1 !important; }
            .acu-theme-aurora input:checked + .acu-slider-switch { background-color: var(--acu-border) !important; border-color: var(--acu-border) !important; opacity: 1 !important; }
        
            
            .acu-edit-dialog ::-webkit-scrollbar { width: 6px; height: 6px; }
            .acu-edit-dialog ::-webkit-scrollbar-thumb { background-color: transparent; border-radius: 3px; transition: background-color 0.2s; } 
            
            .acu-stepper { display: flex; align-items: center; border: 1px solid var(--acu-border); border-radius: 8px; background: var(--acu-btn-bg); overflow: hidden; width: 100%; box-shadow: 0 1px 2px rgba(0,0,0,0.05); }
            .acu-step-btn { background: transparent; border: none; color: var(--acu-text-main); width: 36px; height: 32px; flex: 0 0 36px; cursor: pointer; display: flex; align-items: center; justify-content: center; transition: background 0.2s; font-size: 14px; }
            .acu-step-btn:hover { background: var(--acu-btn-hover); color: var(--acu-highlight); }
            .acu-step-btn:active { background: var(--acu-btn-active-bg); color: var(--acu-btn-active-text); }
            .acu-step-val { flex: 1; text-align: center; font-weight: bold; font-size: 14px; color: var(--acu-text-main); user-select: none; border-left: 1px solid var(--acu-border); border-right: 1px solid var(--acu-border); height: 32px; display: flex; align-items: center; justify-content: center; background: var(--acu-input-bg); }
.acu-edit-dialog .acu-show-scroll::-webkit-scrollbar-thumb { background-color: var(--acu-text-sub); }
        
            .acu-custom-color-btn { width: 22px; height: 22px; border-radius: 50%; cursor: pointer; border: 2px solid transparent; transition: all 0.3s cubic-bezier(0.34, 1.56, 0.64, 1); position: relative; flex-shrink: 0; -webkit-tap-highlight-color: transparent; outline: none; box-sizing: content-box; overflow: hidden; }
            .acu-custom-color-btn:hover { transform: scale(1.15); }
            .acu-custom-color-btn:active { transform: scale(0.9); }
            .acu-custom-color-btn.selected { border-color: var(--acu-ui-color); box-shadow: 0 4px 12px rgba(0,0,0,0.2); transform: scale(1.25); }
            .acu-custom-color-btn.selected::after { content: ''; position: absolute; top: 50%; left: 50%; width: 6px; height: 6px; background: var(--acu-ui-color); border-radius: 50%; transform: translate(-50%, -50%); opacity: 0.7; pointer-events: none; z-index: 3; }
            .acu-custom-bg { position: absolute; top: 0; left: 0; width: 100%; height: 100%; border-radius: 50%; z-index: 1; }
            .acu-custom-color-btn input[type="color"] { position: absolute; top: -10px; left: -10px; width: 200%; height: 200%; opacity: 0; cursor: pointer; z-index: 2; padding: 0; margin: 0; border: none; outline: none; }
            .acu-settings-content::-webkit-scrollbar { display: none !important; width: 0 !important; }
            .acu-section-header { display: flex; justify-content: space-between; align-items: center; padding: 12px 16px; background: var(--acu-btn-bg); border: 1px solid var(--acu-border); border-radius: 12px; margin-bottom: 8px; cursor: pointer; transition: all 0.2s; user-select: none; -webkit-tap-highlight-color: transparent; outline: none; }
            .acu-section-header:hover { background: var(--acu-btn-hover); transform: translateY(-1px); }
            .acu-section-header.active { background: var(--acu-table-head); border-radius: 12px 12px 0 0; border-bottom: 1px solid var(--acu-border); margin-bottom: 0; box-shadow: none; }
            .acu-section-header.active:hover { transform: none; }
            .acu-section-title { font-weight: bold; font-size: 13px; color: var(--acu-text-main); display: flex; align-items: center; gap: 10px; } .acu-section-title i { color: var(--acu-ui-color); }
            .acu-section-desc { font-size: 11px; color: var(--acu-text-sub); font-weight: normal; margin-left: 5px; display: none; } .acu-section-header.active .acu-section-desc { display: inline; }
            .acu-section-icon { color: var(--acu-text-sub); transition: transform 0.3s; font-size: 12px; }
            .acu-section-header.active .acu-section-icon { transform: rotate(90deg); }
            .acu-section-content { display: none; background: var(--acu-table-head); border: 1px solid var(--acu-border); border-top: none; border-radius: 0 0 12px 12px; padding: 0 15px 15px 15px; margin-bottom: 8px; }
            .acu-section-content .acu-settings-group { border: none !important; background: transparent !important; padding: 0 !important; margin: 0 !important; box-shadow: none !important; }

        </style>

        `;



        const dialog = $(`
            <div class="acu-edit-overlay${overlayThemeClass(config.theme)}">
                ${modalStyles}
                <div class="acu-edit-dialog acu-theme-${config.theme}">                     <div class="acu-edit-header">
                        <span style="font-size:13px; font-weight:bold;">设置选项</span>
                        <button id="dlg-close" class="acu-close-pill">完成</button>
                     </div>
                    <div class="acu-settings-content" style="flex: 1; overflow-y: auto; padding: 20px;">
                        
                        <div class="acu-section-header" data-target="sec-appearance"><div class="acu-section-title"><i class="fa-solid fa-palette"></i> 主题与外观</div><i class="fa-solid fa-chevron-right acu-section-icon"></i></div><div class="acu-section-content" id="sec-appearance"><div class="acu-settings-group">
                            <div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">背景主题</span></div>
                                <div class="acu-input-col">
                                    <select id="cfg-theme" class="acu-nice-select">
                                        ${THEMES.map(t => `<option value="${t.id}" ${t.id === config.theme ? 'selected' : ''}>${t.name}</option>`).join('')}
                                    </select>
                                </div>
                            </div>
                            <div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">数据库UI风格</span><span class="acu-label-sub" style="font-weight:normal">数据库新UI(#acu-app-v2)的玻璃风格</span></div>
                                <div class="acu-input-col">
                                    <select id="cfg-db-glass-style" class="acu-nice-select">
                                        <option value="off" ${config.dbGlassStyle === 'off' ? 'selected' : ''}>关闭(默认)</option>
                                        <option value="apple" ${config.dbGlassStyle === 'apple' ? 'selected' : ''}>苹果风格</option>
                                        <option value="lavender" ${config.dbGlassStyle === 'lavender' ? 'selected' : ''}>香薰衣草</option>
                                    </select>
                                </div>
                            </div>
                            <div class="acu-control-row" id="row-db-accent" style="display:${config.dbGlassStyle === 'apple' ? 'flex' : 'none'}">
                                <div class="acu-label-col"><span class="acu-label-main">数据库UI主色调</span><span class="acu-label-sub" style="font-weight:normal">苹果风格的强调色</span></div>
                                <div class="acu-input-col">
                                    <select id="cfg-db-accent" class="acu-nice-select">
                                        ${Object.entries(DB_ACCENTS).map(([k, a]) => `<option value="${k}" ${(config.dbAccent || 'blue') === k ? 'selected' : ''}>${a.name}</option>`).join('')}
                                    </select>
                                </div>
                            </div>
                            
                             
                            <div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">字体样式</span></div>
                                <div class="acu-input-col">
                                    <select id="cfg-font-family" class="acu-nice-select">
                                        ${FONTS.map(f => `<option value="${f.id}" ${f.id === config.fontFamily ? 'selected' : ''}>${f.name}</option>`).join('')}
                                    </select>
                                </div>
                            </div><div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">字体大小</span></div>
                                <div class="acu-input-col">
                                    <div class="acu-stepper">
                                        <button class="acu-step-btn minus" data-key="fontSize" data-step="1" data-min="10" data-max="20"><i class="fa-solid fa-minus"></i></button>
                                        <div class="acu-step-val" id="val-fontSize">${config.fontSize}</div>
                                        <button class="acu-step-btn plus" data-key="fontSize" data-step="1" data-min="10" data-max="20"><i class="fa-solid fa-plus"></i></button>
                                    </div>
                                </div>
                            </div><div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">卡片宽度</span></div>
                                <div class="acu-input-col">
                                    <div class="acu-stepper">
                                        <button class="acu-step-btn minus" data-key="cardWidth" data-step="10" data-min="220" data-max="500"><i class="fa-solid fa-minus"></i></button>
                                        <div class="acu-step-val" id="val-cardWidth">${config.cardWidth}</div>
                                        <button class="acu-step-btn plus" data-key="cardWidth" data-step="10" data-min="220" data-max="500"><i class="fa-solid fa-plus"></i></button>
                                    </div>
                                </div>
                            </div>
                            
                            
                        <div class="acu-control-row" style="border-bottom:none; ${config.highlightNew ? 'padding-bottom:5px' : ''}">
                                <div class="acu-label-col">
                                    <span class="acu-label-main">新增内容高亮 <span id="hint-new" style="font-size:11px;color:var(--acu-text-sub);font-weight:normal;margin-left:5px;display:${config.highlightNew ? 'inline' : 'none'}">下方选择高亮颜色</span></span>
                                </div>
                                <div class="acu-input-col">
                                    <label class="acu-switch">
                                        <input type="checkbox" id="cfg-new" ${config.highlightNew ? 'checked' : ''}>
                                        <span class="acu-slider-switch"></span>
                                    </label>
                                </div>
                            </div><div class="acu-control-row" id="row-highlight-color" style="display:${config.highlightNew ? 'flex' : 'none'}; border-top:none; border-bottom:none; padding-top:8px;">
                                  <div style="width:100%">
                                      <div class="acu-color-row" id="cfg-color-opts" style="justify-content: flex-start; align-items: center;">
                                        ${Object.keys(HIGHLIGHT_COLORS).map(k => `<div class="acu-color-circle ${config.highlightColor === k ? 'selected' : ''}" data-val="${k}" data-type="highlight" title="${HIGHLIGHT_COLORS[k].name}" style="background-color:${HIGHLIGHT_COLORS[k].main}"></div>`).join('')}
                                      <div style="width:1px;height:20px;background:var(--acu-border);margin:0 8px;"></div>
                                      <div class="acu-custom-color-btn ${(config.highlightColor && !HIGHLIGHT_COLORS[config.highlightColor] && String(config.highlightColor).startsWith('#')) ? 'selected' : ''}" title="自定义颜色">
                                          <div class="acu-custom-bg" style="background:${(config.highlightColor && !HIGHLIGHT_COLORS[config.highlightColor] && String(config.highlightColor).startsWith('#')) ? config.highlightColor : 'conic-gradient(red, orange, yellow, green, blue, indigo, violet, red)'}"></div>
                                          <input type="color" id="cfg-highlight-custom" value="${(config.highlightColor && String(config.highlightColor).startsWith('#')) ? config.highlightColor : '#d35400'}">
                                      </div>
                                      </div>
                                </div>
                            </div><div class="acu-nav-separator"></div><div class="acu-control-row" style="${config.customTitleColor ? 'border-bottom:none; padding-bottom:5px' : ''}">
                                <div class="acu-label-col">
                                    <span class="acu-label-main">标题颜色自定义 <span id="hint-title" style="font-size:11px;color:var(--acu-text-sub);font-weight:normal;margin-left:5px;display:${config.customTitleColor ? 'inline' : 'none'}">下方选择标题颜色</span></span>
                                </div>
                                <div class="acu-input-col">
                                    <label class="acu-switch">
                                        <input type="checkbox" id="cfg-custom-title" ${config.customTitleColor ? 'checked' : ''}>
                                        <span class="acu-slider-switch"></span>
                                    </label>
                                </div>
                            </div><div class="acu-control-row" id="row-title-color" style="display:${config.customTitleColor ? 'flex' : 'none'}; border-top:none; padding-top:8px;">
                                  <div style="width:100%">
                                      <div class="acu-color-row" id="cfg-title-color-opts" style="justify-content: flex-start; align-items: center;">
                                        ${Object.keys(HIGHLIGHT_COLORS).map(k => `<div class="acu-color-circle ${config.titleColor === k ? 'selected' : ''}" data-val="${k}" data-type="title" title="${HIGHLIGHT_COLORS[k].name}" style="background-color:${HIGHLIGHT_COLORS[k].main}"></div>`).join('')}
                                      <div style="width:1px;height:20px;background:var(--acu-border);margin:0 8px;"></div>
                                      <div class="acu-custom-color-btn ${(config.titleColor && !HIGHLIGHT_COLORS[config.titleColor] && String(config.titleColor).startsWith('#')) ? 'selected' : ''}" title="自定义颜色">
                                          <div class="acu-custom-bg" style="background:${(config.titleColor && !HIGHLIGHT_COLORS[config.titleColor] && String(config.titleColor).startsWith('#')) ? config.titleColor : 'conic-gradient(red, orange, yellow, green, blue, indigo, violet, red)'}"></div>
                                          <input type="color" id="cfg-title-custom" value="${(config.titleColor && String(config.titleColor).startsWith('#')) ? config.titleColor : '#d35400'}">
                                      </div>
                                      </div>
                                </div>
                            </div><div class="acu-control-row">
                                <div class="acu-label-col" style="flex-direction:row;align-items:center;gap:8px"><span class="acu-label-main">长文本折叠</span><span class="acu-label-sub" style="font-weight:normal;margin-top:2px">限制卡片内文本高度</span></div>
                                <div class="acu-input-col">
                                    <label class="acu-switch">
                                        <input type="checkbox" id="cfg-limit-height" ${config.limitLongText !== false ? 'checked' : ''}>
                                        <span class="acu-slider-switch"></span>
                                    </label>
                                </div>
                            </div></div></div><div class="acu-section-header" data-target="sec-layout"><div class="acu-section-title"><i class="fa-solid fa-layer-group"></i> 布局与样式</div><i class="fa-solid fa-chevron-right acu-section-icon"></i></div><div class="acu-section-content" id="sec-layout"><div class="acu-settings-group"><div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">页面布局</span></div>
                                <div class="acu-input-col">
                                    <select id="cfg-layout" class="acu-nice-select">
                                       <option value="vertical" ${config.layout === 'vertical' ? 'selected' : ''}>竖向布局</option>
                                        <option value="horizontal" ${config.layout === 'horizontal' ? 'selected' : ''}>横向布局</option>
                                    </select>
                                </div>
                            </div><div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">前端位置</span></div>
                                <div class="acu-input-col">
                                    <select id="cfg-frontend-pos" class="acu-nice-select">
                                        <option value="bottom" ${config.frontendPosition === 'bottom' ? 'selected' : ''}>上下文底部</option>
                                        <option value="message" ${config.frontendPosition === 'message' ? 'selected' : ''}>最新消息内</option>
                                    </select>
                                </div>
                            </div><div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">前端形态</span><span class="acu-label-sub" style="font-weight:normal">悬浮球：底部栏、仪表盘、行动选项都收进一个可拖动的小球；此时「前端位置」「收起样式」「仪表盘位置」不生效</span></div>
                                <div class="acu-input-col">
                                    <select id="cfg-float-ball" class="acu-nice-select">
                                        <option value="default" ${config.floatBall ? '' : 'selected'}>默认形态</option>
                                        <option value="float" ${config.floatBall ? 'selected' : ''}>悬浮球形态</option>
                                    </select>
                                </div>
                            </div><div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">底部按钮列数</span></div>
                                 <div class="acu-input-col">
                                     <select id="cfg-grid-cols" class="acu-nice-select">
                                        <option value="0" ${!config.gridColumns ? 'selected' : ''}>自动</option>
                                        <option value="2" ${config.gridColumns == 2 ? 'selected' : ''}>2 列</option>
                                        <option value="3" ${config.gridColumns == 3 ? 'selected' : ''}>3 列</option>
                                        <option value="4" ${config.gridColumns == 4 ? 'selected' : ''}>4 列</option>
                                    </select>
                                </div>
                            </div><div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">收起样式</span></div>
                                <div class="acu-input-col" style="gap:5px">
                                    <select id="cfg-collapse-pos" class="acu-nice-select" style="display:${config.collapseStyle === 'pill' ? 'block' : 'none'}; width:auto; min-width:80px;">
                                        <option value="left" ${config.collapsePosition === 'left' ? 'selected' : ''}>左侧</option>
                                        <option value="center" ${config.collapsePosition === 'center' ? 'selected' : ''}>居中</option>
                                        <option value="right" ${config.collapsePosition === 'right' ? 'selected' : ''}>右侧</option>
                                    </select>
                                    <select id="cfg-collapse-style" class="acu-nice-select">
                                        <option value="bar" ${config.collapseStyle === 'bar' ? 'selected' : ''}>全宽窄条</option>
                                        <option value="pill" ${config.collapseStyle === 'pill' ? 'selected' : ''}>胶囊按钮</option>
                                    </select>
                                </div>
                            </div><div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">每页卡片数</span></div>
                                <div class="acu-input-col">
                                    <div class="acu-stepper">
                                        <button class="acu-step-btn minus" data-key="itemsPerPage" data-step="5" data-min="5" data-max="100"><i class="fa-solid fa-minus"></i></button>
                                        <div class="acu-step-val" id="val-itemsPerPage">${config.itemsPerPage || 20}</div>
                                        <button class="acu-step-btn plus" data-key="itemsPerPage" data-step="5" data-min="5" data-max="100"><i class="fa-solid fa-plus"></i></button>
                                    </div>
                                </div>
                            </div><div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">漏填提醒</span><span class="acu-label-sub" style="font-weight:normal">有表攒够了楼层却没填时，⚡ 键会轻轻呼吸（需要数据库 1.4.2 及以上；回复太短、数据库自己不填的不算）</span></div>
                                <div class="acu-input-col">
                                    <label class="acu-switch">
                                        <input type="checkbox" id="cfg-overdue-hint" ${config.overdueHint !== false ? 'checked' : ''}>
                                        <span class="acu-slider-switch"></span>
                                    </label>
                                </div>
                            </div></div></div>${detectTTBounded() ? `<div class="acu-section-header" data-target="sec-tt-adapt"><div class="acu-section-title"><i class="fa-solid fa-tablet-screen-button"></i> TT 适配</div><i class="fa-solid fa-chevron-right acu-section-icon"></i></div><div class="acu-section-content" id="sec-tt-adapt"><div class="acu-settings-group"><div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">面板位置</span><span class="acu-label-sub" style="font-weight:normal">固定在输入框上方 / 随聊天滚动（参照仪表盘）</span></div>
                                <div class="acu-input-col">
                                    <select id="cfg-tt-panel-mode" class="acu-nice-select">
                                        <option value="fixed" ${config.ttPanelMode === 'fixed' ? 'selected' : ''}>固定（输入框上方）</option>
                                        <option value="scroll" ${config.ttPanelMode === 'scroll' ? 'selected' : ''}>滚动（随聊天）</option>
                                    </select>
                                </div>
                            </div></div></div>` : ''}<div class="acu-section-header" data-target="sec-actions"><div class="acu-section-title"><i class="fa-solid fa-list-check"></i> 选项面板 ${!allTableNames.some(n => n.includes('选项')) ? '<span class="acu-section-desc" style="color:#e74c3c !important;">未检测到选项表</span>' : ''}</div><i class="fa-solid fa-chevron-right acu-section-icon"></i></div><div class="acu-section-content" id="sec-actions"><div class="acu-settings-group">
<div class="acu-control-row" >
                                <div class="acu-label-col"><span class="acu-label-main">选项面板开关</span></div>
                                <div class="acu-input-col">
                                    <label class="acu-switch">
                                        <input type="checkbox" id="cfg-show-option" ${config.showOptionPanel !== false ? 'checked' : ''}>
                                        <span class="acu-slider-switch"></span>
                                    </label>
                                </div>
                            </div>
<div class="acu-control-row" id="row-auto-send" >
                                <div class="acu-label-col"><span class="acu-label-main">点击选项直接发送</span></div>
                                <div class="acu-input-col">
                                    <label class="acu-switch">
                                        <input type="checkbox" id="cfg-auto-send" ${config.clickOptionToAutoSend ? 'checked' : ''}>
                                        <span class="acu-slider-switch"></span>
                                    </label>
                                </div>
                            </div>
<!-- 选项字体大小 -->
                            <div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">选项字体大小</span></div>
                                <div class="acu-input-col">
                                    <div class="acu-stepper">
                                        <button class="acu-step-btn minus" data-key="optionFontSize" data-step="1" data-min="10" data-max="20"><i class="fa-solid fa-minus"></i></button>
                                        <div class="acu-step-val" id="val-optionFontSize">${config.optionFontSize || 13}</div>
                                        <button class="acu-step-btn plus" data-key="optionFontSize" data-step="1" data-min="10" data-max="20"><i class="fa-solid fa-plus"></i></button>
                                    </div>
                                </div>
                            </div>
</div></div><div class="acu-section-header" data-target="sec-repbox"><div class="acu-section-title"><i class="fa-solid fa-rotate-left"></i> 正文替换</div><i class="fa-solid fa-chevron-right acu-section-icon"></i></div><div class="acu-section-content" id="sec-repbox"><div class="acu-settings-group"><div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">被替换正文显示</span></div>
                                <div class="acu-input-col">
                                    <label class="acu-switch">
                                        <input type="checkbox" id="cfg-rep-enabled" ${config.repBoxEnabled !== false ? 'checked' : ''}>
                                        <span class="acu-slider-switch"></span>
                                    </label>
                                </div>
                            </div><div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">显示范围</span></div>
                                <div class="acu-input-col">
                                    <select id="cfg-rep-scope" class="acu-nice-select">
                                        <option value="latest" ${config.repBoxScope !== 'all' ? 'selected' : ''}>仅最新一层</option>
                                        <option value="all" ${config.repBoxScope === 'all' ? 'selected' : ''}>所有有替换的楼层</option>
                                    </select>
                                </div>
                            </div><div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">显示位置</span></div>
                                <div class="acu-input-col">
                                    <select id="cfg-rep-position" class="acu-nice-select">
                                        <option value="top" ${config.repBoxPosition !== 'bottom' ? 'selected' : ''}>楼层顶部</option>
                                        <option value="bottom" ${config.repBoxPosition === 'bottom' ? 'selected' : ''}>楼层底部（选项上方）</option>
                                    </select>
                                </div>
                            </div></div></div><div class="acu-section-header" data-target="sec-dashboard"><div class="acu-section-title"><i class="fa-solid fa-tachometer-alt"></i> 仪表盘</div><i class="fa-solid fa-chevron-right acu-section-icon"></i></div><div class="acu-section-content" id="sec-dashboard"><div class="acu-settings-group">
<div class="acu-control-row" >
                                <div class="acu-label-col"><span class="acu-label-main">仪表盘开关</span></div>
                                <div class="acu-input-col">
                                    <label class="acu-switch">
                                        <input type="checkbox" id="cfg-show-dash" ${config.showDashboard !== false ? 'checked' : ''}>
                                        <span class="acu-slider-switch"></span>
                                    </label>
                                </div>
                            </div>
<div class="acu-control-row" id="row-dash-pos" >
                                <div class="acu-label-col"><span class="acu-label-main">仪表盘位置</span></div>
                                <div class="acu-input-col">
                                    <select id="cfg-dash-pos" class="acu-nice-select">
                                        <option value="embedded" ${config.dashboardPosition === 'embedded' ? 'selected' : ''}>最新消息内</option>
                                        <option value="panel" ${config.dashboardPosition === 'panel' ? 'selected' : ''}>导航悬浮窗</option>
                                    </select>
                                </div>
                            </div>
                            <div class="acu-control-row">
                                <div class="acu-label-col"><span class="acu-label-main">仪表盘字体大小</span></div>
                                <div class="acu-input-col">
                                    <div class="acu-stepper">
                                        <button class="acu-step-btn minus" data-key="dashboardFontSize" data-step="1" data-min="10" data-max="20"><i class="fa-solid fa-minus"></i></button>
                                        <div class="acu-step-val" id="val-dashboardFontSize">${config.dashboardFontSize || 13}</div>
                                        <button class="acu-step-btn plus" data-key="dashboardFontSize" data-step="1" data-min="10" data-max="20"><i class="fa-solid fa-plus"></i></button>
                                    </div>
                                </div>
                            </div>
</div></div><div class="acu-section-header" data-target="sec-table-mgmt"><div class="acu-section-title"><i class="fa-solid fa-table"></i> 表格管理</div><i class="fa-solid fa-chevron-right acu-section-icon"></i></div><div class="acu-section-content" id="sec-table-mgmt"><div class="acu-settings-group">
<button type="button" class="acu-btn-block" id="btn-card-sheets" style="margin:12px 0 4px; padding:12px; gap:8px; font-weight:bold;"><i class="fa-solid fa-sliders"></i><span>角色卡分表开关</span></button>
<div class="acu-label-sub" style="padding-bottom:10px; line-height:1.6; border-bottom:1px dashed var(--acu-border);">每张角色卡单独决定开哪几张表。关掉的表数据库不再填，也不发给 AI；下面的小眼睛只是在前端里藏起来。</div>
<div class="acu-control-row" style="border-bottom:none; padding-bottom:5px;">
    <div class="acu-label-col">
        <span class="acu-label-main">允许手动编辑表格 <span id="hint-edit-lock" style="font-size:11px;color:var(--acu-text-sub);font-weight:normal;margin-left:5px;display:${config.allowTableEdit ? 'none' : 'inline'}">关闭时仅可查看</span></span>
        <span class="acu-label-sub" style="font-weight:normal">开启后可直接在面板里改单元格、整行编辑、插入行与删除行</span>
    </div>
    <div class="acu-input-col">
        <label class="acu-switch">
            <input type="checkbox" id="cfg-allow-edit" ${config.allowTableEdit ? 'checked' : ''}>
            <span class="acu-slider-switch"></span>
        </label>
    </div>
</div>
${readReport.message ? `<div class="acu-table-empty-hint" style="padding:12px;line-height:1.6;color:${readReport.warn ? '#e74c3c' : 'var(--acu-text-sub)'};">${escapeHtml(readReport.message)}</div>` : ''}
<details class="acu-read-diagnostics" ${(!allTableNames.length || readReport.warn) ? 'open' : ''} style="padding:8px 0;line-height:1.6;font-size:12px;overflow-wrap:anywhere;">
<summary style="cursor:pointer;">读取诊断</summary>
<div class="acu-read-report" style="white-space:pre-wrap;user-select:text;">${escapeHtml(readReport.text)}</div>
</details>
${allTableNames.map(tName => {
    const isHidden = hiddenTables.includes(tName);
    const isReversed = reversedTables.includes(tName);
    return `
        <div class="acu-control-row">
            <div class="acu-label-col">
                <span class="acu-label-main">${escapeHtml(tName)} <span style="font-weight:normal;color:var(--acu-text-sub);">${tableRowCounts[tName] || 0} 行</span></span>
            </div>
            <div class="acu-input-col" style="display:flex; gap:10px; align-items:center;">
                <label style="display:flex; align-items:center; gap:5px; cursor:pointer;">
                    <input type="checkbox" class="acu-reverse-check" value="${escapeHtml(tName)}" ${isReversed ? 'checked' : ''} style="cursor:pointer;">
                    <span style="font-size:12px; color:var(--acu-text-sub);">倒序</span>
                </label>
                <i class="fa-solid ${isHidden ? 'fa-eye-slash' : 'fa-eye'} acu-visibility-toggle" data-table="${escapeHtml(tName)}" style="cursor:pointer; color:var(--acu-text-sub); font-size:16px;" title="${isHidden ? '显示' : '隐藏'}表格"></i>
            </div>
        </div>
    `;
}).join('')}
</div></div>${renderBackupSection()}<div style="display:flex; gap:10px; margin: 10px 0;">
                            <button class="acu-btn-block" id="btn-enter-sort" style="margin:0; flex:1; justify-content:center; font-weight:bold; padding:12px;">进入表格排序模式</button>
                        </div>

                        <div style="display:flex; gap:10px; margin: 10px 0;">
                            <a href="https://github.com/LovanandYori/st-acu-visualizer" target="_blank" rel="noopener noreferrer" class="acu-btn-block" style="margin:0; flex:1; justify-content:center; padding:12px; text-decoration:none; display:inline-flex; align-items:center; gap:6px;"><i class="fa-solid fa-star"></i> 给项目点个星</a>
                        </div>

                    </div>
                </div>
            </div>
        `);
        $('body').append(dialog); bindScrollFade(dialog.find('.acu-settings-content, .acu-dash-npc-grid'));
        dialog.find('.acu-section-header').on('click', function() {
            const $this = $(this);
            const $target = dialog.find('#' + $this.data('target'));
            const isOpen = $this.hasClass('active');
            dialog.find('.acu-section-header.active').not(this).removeClass('active');
            dialog.find('.acu-section-content:visible').not($target).slideUp(200);
            if (isOpen) { $this.removeClass('active'); $target.slideUp(200); } 
            else { $this.addClass('active'); $target.slideDown(200); }
        });

        dialog.find('#cfg-theme').on('change', function() { 
              const newTheme = $(this).val();
            const allThemes = THEMES.map(t => 'acu-theme-' + t.id).join(' ');
            dialog.find('.acu-edit-dialog').removeClass(allThemes).addClass('acu-theme-' + newTheme);
            saveConfig({ theme: newTheme });
        });
        dialog.find('#cfg-layout').on('change', function() { saveConfig({ layout: $(this).val() }); renderInterface(false); });
        dialog.find('#cfg-frontend-pos').on('change', function() { saveConfig({ frontendPosition: $(this).val() }); renderInterface(false); });
        dialog.find('#cfg-float-ball').on('change', function() {
            const checked = $(this).val() === 'float';
            // 切换时先全部收起：设置弹窗关掉后用户看到的是新出现的球，而不是突然弹出的窗口
            removeFloatBall();
            saveConfig({ floatBall: checked });
            renderInterface(false);
            if (window.toastr) window.toastr.info(checked ? '已切换为悬浮球形态：点屏幕边上的小球展开，可拖动换位置。' : '已切换为默认形态，前端回到原来的位置。', '', { timeOut: 3000 });
        });
        dialog.find('#cfg-tt-panel-mode').on('change', function() { saveConfig({ ttPanelMode: $(this).val() }); renderInterface(false); });
        dialog.find('#cfg-font-family').on('change', function() { saveConfig({ fontFamily: $(this).val() }); });
        
        dialog.find('#cfg-highlight-custom').on('input change', function() {
            const hex = $(this).val();
            dialog.find('#cfg-color-opts .acu-color-circle').removeClass('selected');
            const $btn = $(this).closest('.acu-custom-color-btn');
            $btn.addClass('selected').find('.acu-custom-bg').css('background', hex);
            saveConfig({ highlightColor: hex });
        });
        dialog.find('#cfg-title-custom').on('input change', function() {
            const hex = $(this).val();
            dialog.find('#cfg-title-color-opts .acu-color-circle').removeClass('selected');
            const $btn = $(this).closest('.acu-custom-color-btn');
            $btn.addClass('selected').find('.acu-custom-bg').css('background', hex);
            saveConfig({ titleColor: hex });
        });
        dialog.find('.acu-color-circle').on('click', function() {
            const type = $(this).data('type');
            $(this).siblings().removeClass('selected'); $(this).addClass('selected');
            $(this).parent().find('.acu-custom-color-btn').removeClass('selected').find('.acu-custom-bg').css('background', 'conic-gradient(red, orange, yellow, green, blue, indigo, violet, red)');
            if (type === 'highlight') {
                 saveConfig({ highlightColor: $(this).data('val') });
            } else if (type === 'title') {
                 saveConfig({ titleColor: $(this).data('val') });
            }
        });
        
        

        
        dialog.find('.acu-step-btn').on('click', function() {
            const $btn = $(this);
            const key = $btn.data('key');
            const step = parseInt($btn.data('step'));
            const min = parseInt($btn.data('min'));
            const max = parseInt($btn.data('max'));
            const isPlus = $btn.hasClass('plus');
            const $disp = dialog.find('#val-' + key);

            let val = parseInt($disp.text());
            if (isNaN(val)) val = min;

            if (isPlus) val += step; else val -= step;

            if (val < min) val = min;
            if (val > max) val = max;

            $disp.text(val);

            const cfg = {};
            cfg[key] = val;
            saveConfig(cfg);

            if (key === 'itemsPerPage') renderInterface(false);
        });

        dialog.find('#cfg-show-dash').on('change', function() {
            const checked = $(this).is(':checked');
            saveConfig({ showDashboard: checked });
            renderInterface(false);
        });
        dialog.find('#cfg-dash-pos').on('change', function() { saveConfig({ dashboardPosition: $(this).val() }); renderInterface(false); });
        dialog.find('#cfg-show-option').on('change', function() {
            const checked = $(this).is(':checked');
            saveConfig({ showOptionPanel: checked });
            renderInterface(false);
        });
        dialog.find('#cfg-auto-send').on('change', function() { saveConfig({ clickOptionToAutoSend: $(this).is(':checked') }); });
        dialog.find('#cfg-rep-enabled').on('change', function() { saveConfig({ repBoxEnabled: $(this).is(':checked') }); renderInterface(false); });
        dialog.find('#cfg-overdue-hint').on('change', function() { saveConfig({ overdueHint: $(this).is(':checked') }); scheduleOverdueCheck(0); });
        dialog.find('#cfg-rep-scope').on('change', function() { saveConfig({ repBoxScope: $(this).val() }); renderInterface(false); });
        dialog.find('#cfg-rep-position').on('change', function() { saveConfig({ repBoxPosition: $(this).val() }); renderInterface(false); });
        dialog.find('#cfg-new').on('change', function() { 
            const checked = $(this).is(':checked');
            saveConfig({ highlightNew: checked }); 
            const $row = dialog.find('#row-highlight-color');
            const $hint = dialog.find('#hint-new');
            const $parent = $(this).closest('.acu-control-row');
            if(checked) { 
                $row.slideDown(200).css('display', 'flex');
                $hint.fadeIn(200).css('display', 'inline');
                $parent.css({'border-bottom': 'none', 'padding-bottom': '5px'});
            } else { 
                $row.slideUp(200); 
                $hint.fadeOut(200);
                $parent.css({'border-bottom': 'none', 'padding-bottom': '12px'});
            }
            renderInterface(false);
        });
        dialog.find('#cfg-grid-cols').on('change', function () { saveConfig({ gridColumns: parseInt($(this).val()) }); renderInterface(false); });
        dialog.find('#cfg-allow-edit').on('change', function () {
            const checked = $(this).is(':checked');
            const persisted = saveConfig({ allowTableEdit: checked });
            dialog.find('#hint-edit-lock').toggle(checked === false);
            // 立即重渲染：让单元格编辑菜单与多选按钮随开关出现/消失。
            // 关闭时顺带清掉多选/待删状态，避免残留勾选让用户以为还能删。
            if (!checked) {
                isMultiSelectMode = false;
                pendingDeletes.clear();
                pendingDeleteRowIds.clear();
                selectedRows.clear();
                $('.acu-cell-menu, .acu-menu-backdrop').remove();
            }
            try { renderInterface(true); } catch (_) {}
            if (window.toastr) {
                // 存储写失败时 saveConfig 已另弹警告，这里只补一句「刷新后失效」，不再说成功保存
                const tail = persisted ? '' : '（本次打开页面期间有效）';
                // 所有表都没有数据行时没有单元格可点，告诉用户从哪里开始
                const noRows = checked && !auditTableRows(cachedTableData).rows;
                window.toastr.info(checked
                    ? (noRows ? `已开启手动编辑${tail}。表格目前都还没有数据行：打开某张表，点「新增一行」后再点单元格修改。` : `已开启手动编辑${tail}：点表格里的单元格即可修改。`)
                    : `已切换为只读${tail}：面板仅可查看，不能修改表格。`, '', { timeOut: noRows ? 5000 : 2500 });
            }
        });
        
        dialog.find('#cfg-collapse-style').on('change', function() { 
            const val = $(this).val();
            saveConfig({ collapseStyle: val }); 
            const $posSelect = dialog.find('#cfg-collapse-pos');
            if (val === 'pill') {
                $posSelect.fadeIn(200);
            } else {
                $posSelect.fadeOut(200);
            }
            renderInterface(false);
        });
        dialog.find('#cfg-collapse-pos').on('change', function() { saveConfig({ collapsePosition: $(this).val() }); renderInterface(false); });

        dialog.find('#cfg-limit-height').on('change', function() { saveConfig({ limitLongText: $(this).is(':checked') }); renderInterface(false); });
        dialog.find('#cfg-custom-title').on('change', function() { 
            const checked = $(this).is(':checked');
            saveConfig({ customTitleColor: checked }); 
            const $row = dialog.find('#row-title-color');
            const $hint = dialog.find('#hint-title');
            const $parent = $(this).closest('.acu-control-row');
            if(checked) { 
                $row.slideDown(200).css('display', 'flex');
                $hint.fadeIn(200).css('display', 'inline');
                $parent.css({'border-bottom': 'none', 'padding-bottom': '5px'});
            } else { 
                $row.slideUp(200);
                $hint.fadeOut(200);
                $parent.css({'border-bottom': '', 'padding-bottom': '12px'});
            }
        });

        dialog.find('#cfg-db-accent').on('change', function() {
            saveConfig({ dbAccent: $(this).val() });
        });

        dialog.find('#cfg-db-glass-style').on('change', function() {
            const val = $(this).val();
            saveConfig({ dbGlassStyle: val });
            // 主色调行仅苹果风格显示(联动显隐)
            dialog.find('#row-db-accent').css('display', val === 'apple' ? 'flex' : 'none');
        });

        dialog.find('.acu-reverse-check').on('change', function() {
            const tName = $(this).val();
            const checked = $(this).is(':checked');
            let currentList = getReverseOrderTables();
            if (checked) { if (!currentList.includes(tName)) currentList.push(tName); }
            else { currentList = currentList.filter(n => n !== tName); }
            saveReverseOrderTables(currentList);
            const activeTab = getActiveTabState();
            if (activeTab === tName) renderInterface(false);
        });
        dialog.find('.acu-visibility-toggle').on('click', function() {
            const tName = $(this).attr('data-table');
            let currentList = getHiddenTables();
            if (currentList.includes(tName)) {
                currentList = currentList.filter(n => n !== tName);
                $(this).removeClass('fa-eye-slash').addClass('fa-eye');
            } else {
                currentList.push(tName);
                $(this).removeClass('fa-eye').addClass('fa-eye-slash');
            }
            saveHiddenTables(currentList);
            renderInterface(false);
        });
        dialog.find('.col-toggle').change(function() {
            const col = $(this).data('col');
            config.visibleColumns[col] = $(this).is(':checked');
            saveConfig();
            renderInterface(false);
        });
        bindBackupSection(dialog);
        dialog.find('#btn-card-sheets').on('click', () => openCardSheetPanel());
        dialog.find('#btn-enter-sort').click(() => { dialog.remove(); toggleOrderEditMode(); });
        dialog.find('#dlg-close').click(() => { dialog.remove(); renderInterface(false); });
        // 点弹窗外面关闭和点「关闭」按钮一样要重绘一次：换主题等设置只即时改了主面板，
        // 嵌入的行动选项框、被替换正文框要靠重绘才换成新主题（以前点外面关掉会留下两种主题混在一起）。
        bindBackdropClose(dialog, () => { dialog.remove(); renderInterface(false); });
    };


    const injectEmbeddedDashboard = (htmlContent, themeClass, cssVars) => {
        const { $ } = getCore();
        if (!htmlContent) {
            $('.acu-embedded-dashboard-container').remove();
            return;
        }

        // 共享选择器（倒序找 + offsetParent 判隐藏），替掉原来那份 per-message
        // getComputedStyle + 子树查询的内嵌 getTargetContainer
        const $target = getEmbeddedTargetBlock();
        if ($target && $target.length) {
            const $existing = $('.acu-embedded-dashboard-container');
            let shouldUpdate = false;
            // 检查是否存在且在正确的位置
            if ($existing.length && $existing.parent()[0] === $target[0]) {
                shouldUpdate = true;
            } else {
                $existing.remove();
            }

            if (shouldUpdate) {
                // 原地更新，避免滚动条跳动
                const $container = $('.acu-embedded-dashboard-container');
                $container.removeClass().addClass(`acu-embedded-dashboard-container ${themeClass}`);
                // 保留基本样式并更新变量
                $container.attr('style', 'margin-top: 6px; width: 100%; clear: both; ' + cssVars);

                const $wrapper = $container.find('.acu-dash-content-wrapper');
                $wrapper.html(htmlContent);

                // 处理编辑模式下的状态同步
                const $editBtn = $container.find('#acu-btn-dash-edit-emb');
                const $editIcon = $editBtn.find('i');
                const $header = $container.find('.acu-dash-ctrl-bar');

                if (isDashEditing) {
                    // 编辑模式强制展开
                    if ($wrapper.css('height') === '0px' || $wrapper.css('opacity') === '0') {
                        $wrapper.css({ 'height': (window.innerWidth <= 768 ? 'auto' : '500px'), 'opacity': '1', 'padding': '0' });
                        $header.css({ 'border-radius': '12px 12px 0 0', 'margin-bottom': '-1px' });
                    }
                    $editBtn.css('display', 'inline-flex');
                    $editIcon.removeClass('fa-edit').addClass('fa-check').css('color', 'var(--acu-highlight)');
                } else {
                    $editIcon.removeClass('fa-check').addClass('fa-edit').css('color', '');
                    // 非编辑模式下，根据折叠状态显示/隐藏编辑按钮
                    if ($wrapper.css('height') === '0px' || $wrapper.css('opacity') === '0') {
                        $editBtn.hide();
                    } else {
                        $editBtn.css('display', 'inline-flex');
                    }
                }
            } else {
                // 首次创建或位置变更
                // 记住上次展开/收起（默认收起）：新回复会新建容器，不记的话每次新回复仪表盘都会自己收起
                let isCollapsed = true;
                if (dashCollapseMem !== null) isCollapsed = dashCollapseMem;
                else { try { isCollapsed = localStorage.getItem(STORAGE_KEY_DASH_COLLAPSE) !== 'false'; } catch (_) {} }
                if (isDashEditing) isCollapsed = false;

                const $container = $('<div class="acu-embedded-dashboard-container" style="margin-top: 6px; width: 100%; clear: both;"></div>');
                $container.addClass(themeClass).attr('style', $container.attr('style') + '; ' + cssVars);

                const headerHtml = `
                    <div class="acu-dash-ctrl-bar" style="
                        display: flex; justify-content: space-between; align-items: center;
                        padding: 10px 12px;
                        background: var(--acu-bg-nav);
                        border: 1px solid var(--acu-border);
                        border-radius: ${isCollapsed ? '12px' : '12px 12px 0 0'};
                        cursor: pointer;
                        user-select: none;
                        transition: all 0.2s;
                        margin-bottom: ${isCollapsed ? '0' : '-1px'};
                        position: relative; z-index: 2;
                        backdrop-filter: blur(5px);
                        -webkit-tap-highlight-color: transparent;
                    ">
                        <div style="display:flex; align-items:center; gap:8px;">
                             <i class="fa-solid fa-tachometer-alt" style="color:var(--acu-highlight);"></i>
                             <span style="font-weight: bold; color: var(--acu-title-color); font-size: 13px;">仪表盘</span>
                        </div>
                        <div style="display:flex; align-items:center; gap:8px;">
                            <button id="acu-btn-dash-edit-emb" title="编辑布局" style="background:transparent; border:none; color:var(--acu-text-sub); cursor:pointer; padding:0 4px; height:16px; display:${isCollapsed ? 'none' : 'inline-flex'}; align-items:center;"><i class="fa-solid ${isDashEditing ? 'fa-check' : 'fa-edit'}" style="${isDashEditing ? 'color:var(--acu-highlight)' : ''}"></i></button>
                        </div>
                    </div>
                `;

                const contentStyle = isCollapsed ? 'height: 0; opacity: 0; padding: 0; overflow: hidden;' : (window.innerWidth <= 768 ? 'height: auto; opacity: 1; padding: 0; overflow: hidden;' : 'height: 500px; opacity: 1; padding: 0; overflow: hidden;');
                const contentWrapperHtml = `
                    <div class="acu-dash-content-wrapper" style="
                        overflow: hidden;
                        transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
                        background: var(--acu-bg-nav);
                        border: 1px solid var(--acu-border);
                        border-top: none;
                        border-radius: 0 0 12px 12px;
                        backdrop-filter: blur(5px);
                        ${contentStyle}
                    ">
                        ${htmlContent}
                    </div>
                `;

                $container.append(headerHtml);
                $container.append(contentWrapperHtml);

                const $header = $container.find('.acu-dash-ctrl-bar');
                const $wrapper = $container.find('.acu-dash-content-wrapper');

                $header.on('click', function(e) {
                    if ($(e.target).closest('button').length) return;
                    e.stopPropagation();

                    const currentOpacity = $wrapper.css('opacity');
                    const isCurrentlyCollapsed = (currentOpacity === '0' || $wrapper.css('height') === '0px');

                    if (isCurrentlyCollapsed) {
                        $wrapper.css({ 'height': (window.innerWidth <= 768 ? 'auto' : '500px'), 'opacity': '1', 'padding': '0' });
                        $header.css({ 'border-radius': '12px 12px 0 0', 'margin-bottom': '-1px' });
                        $container.find('#acu-btn-dash-edit-emb').css('display', 'inline-flex');
                        dashCollapseMem = false;
                        try { localStorage.setItem(STORAGE_KEY_DASH_COLLAPSE, 'false'); } catch (_) { /* 存储满：本页内存里仍记着 */ }
                    } else {
                        $wrapper.css({ 'height': '0', 'opacity': '0', 'padding': '0' });
                        $header.css({ 'border-radius': '12px', 'margin-bottom': '0' });
                        $container.find('#acu-btn-dash-edit-emb').hide();
                        dashCollapseMem = true;
                        try { localStorage.setItem(STORAGE_KEY_DASH_COLLAPSE, 'true'); } catch (_) { /* 存储满：本页内存里仍记着 */ }
                    }
                });

                const $opts = $target.find('.acu-embedded-options-container');
                if ($opts.length) { $opts.before($container); } else { appendAboveWrapper($target, $container); }
            }
            // 新建/原地更新后都要对齐正文列，否则容器保持 width:100% 会比 wrapper 宽
            alignWrapperToMessageColumn();
        } else {
            $('.acu-embedded-dashboard-container').remove();
        }
    };


    const injectIndependentOptions = (htmlContent, themeClass, cssVars) => {
        const { $ } = getCore();
        if (!htmlContent) {
            $('.acu-embedded-options-container').remove();
            return;
        }

        // 共享选择器，同 injectEmbeddedDashboard
        const $target = getEmbeddedTargetBlock();
        if ($target && $target.length) {
            const $existing = $('.acu-embedded-options-container');
            let shouldUpdate = false;
            if ($existing.length && $existing.parent()[0] === $target[0]) {
                shouldUpdate = true;
            } else {
                $existing.remove();
            }

            if (shouldUpdate) {
                const $container = $('.acu-embedded-options-container');
                $container.removeClass().addClass(`acu-embedded-options-container ${themeClass}`);
                $container.attr('style', 'margin-top: 6px; width: 100%; clear: both; ' + cssVars);

                const $panel = $container.find('.acu-option-panel');
                $panel.html(htmlContent);
            } else {
                const STORAGE_KEY_OPT_COLLAPSE = 'acu_opt_collapse_state';
                let isCollapsed;
                if (optCollapseMem !== null) isCollapsed = optCollapseMem;
                else {
                    try { isCollapsed = localStorage.getItem(STORAGE_KEY_OPT_COLLAPSE) === 'true'; }
                    catch (e) { isCollapsed = false; }
                }

                const $container = $('<div class="acu-embedded-options-container" style="margin-top: 6px; width: 100%; clear: both;"></div>');
                $container.addClass(themeClass).attr('style', $container.attr('style') + '; ' + cssVars);

                const headerHtml = `
                    <div class="acu-opt-ctrl-bar" style="
                        display: flex; justify-content: center; align-items: center;
                        padding: 10px 12px;
                        background: var(--acu-bg-nav);
                        border: 1px solid var(--acu-border);
                        border-radius: ${isCollapsed ? '12px' : '12px 12px 0 0'};
                        cursor: pointer;
                        user-select: none;
                        transition: all 0.2s;
                        margin-bottom: ${isCollapsed ? '0' : '-1px'};
                        position: relative; z-index: 2;
                        backdrop-filter: blur(5px);
                        -webkit-tap-highlight-color: transparent;
                    ">
                        <span style="font-weight: bold; color: var(--acu-title-color); font-size: 13px;">行动选项</span>
                    </div>
                `;

                const contentStyle = isCollapsed ? 'max-height: 0; opacity: 0; padding: 0;' : 'max-height: 1000px; opacity: 1; padding: 8px;';
                const contentWrapperHtml = `
                    <div class="acu-opt-content-wrapper" style="
                        overflow: hidden;
                        transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
                        background: var(--acu-bg-nav);
                        border: 1px solid var(--acu-border);
                        border-top: none;
                        border-radius: 0 0 12px 12px;
                        backdrop-filter: blur(5px);
                        ${contentStyle}
                    ">
                        <div class="acu-option-panel" style="display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; padding: 0; border: none; background: transparent; box-shadow: none; margin: 0;">
                            ${htmlContent}
                        </div>
                    </div>
                `;

                $container.append(headerHtml);
                $container.append(contentWrapperHtml);

                const $header = $container.find('.acu-opt-ctrl-bar');
                const $wrapper = $container.find('.acu-opt-content-wrapper');

                $header.on('click', function(e) {
                    e.stopPropagation();
                    let currentIsCollapsed = optCollapseMem;
                    if (currentIsCollapsed === null) {
                        try { currentIsCollapsed = localStorage.getItem(STORAGE_KEY_OPT_COLLAPSE) === 'true'; }
                        catch (_) { currentIsCollapsed = false; }
                    }

                    if (currentIsCollapsed) {
                        $wrapper.css({ 'max-height': '1000px', 'opacity': '1', 'padding': '8px' });
                        $header.css({ 'border-radius': '12px 12px 0 0', 'margin-bottom': '-1px' });
                    } else {
                        $wrapper.css({ 'max-height': '0', 'opacity': '0', 'padding': '0' });
                        $header.css({ 'border-radius': '12px', 'margin-bottom': '0' });
                    }
                    optCollapseMem = !currentIsCollapsed;
                    try { localStorage.setItem(STORAGE_KEY_OPT_COLLAPSE, String(optCollapseMem)); } catch (_) { /* 存储满：本页内存里仍记着 */ }
                });

                appendAboveWrapper($target, $container);
            }
            // 新建/原地更新后都要对齐正文列，否则容器保持 width:100% 会比 wrapper 宽
            alignWrapperToMessageColumn();
        } else {
             $('.acu-embedded-options-container').remove();
        }
    };

    // 「被替换正文」面板数据源：数据库正文替换写回时把替换前原文存进
    // chat[i].extra._acu_original_content（随聊天持久化，上游 9.2.4 与 rebuild 9.1.1 同式）。
    // 以嵌入目标楼（DOM 最新 AI 楼）的 mesid 为准查该楼数据：ST 中 mesid=当前聊天数组下标，
    // 与 getContext().chat 同源；楼不对/原文与现文相同/标记错帧则不显。
    // 首页（关掉聊天后 / 启动后还没进聊天）：宿主的欢迎页会往 chat[] 塞一条非用户、非系统的
    // 「助手欢迎语」，形态与 AI 楼无异，却不属于任何聊天；此时 DB 因 chat[] 非空也不清表，
    // 还留着上一个聊天的数据。故没有打开的聊天时一律视为「没有楼层」，选项/仪表盘/原文框都不挂。
    // 宿主没有 getCurrentChatId 时视为有聊天（保持旧行为）。
    const isNoChatOpen = (ctx) => {
        try {
            if (!ctx || typeof ctx.getCurrentChatId !== 'function') return false;
            const id = ctx.getCurrentChatId();
            return id === undefined || id === null || id === '';
        } catch (_) { return false; }
    };
    const getHostCtx = () => {
        const w = window.parent || window;
        const ST = w.SillyTavern || window.SillyTavern;
        return ST && typeof ST.getContext === 'function' ? ST.getContext() : null;
    };
    const getHostChat = () => {
        try {
            const ctx = getHostCtx();
            if (!ctx || !Array.isArray(ctx.chat)) return null;
            return isNoChatOpen(ctx) ? [] : ctx.chat;
        } catch (_) { return null; }
    };
    const hostHasNoChatOpen = () => { try { return isNoChatOpen(getHostCtx()); } catch (_) { return false; } };

    // ───────── 漏填提醒（V17.8.7）─────────
    // 哪张表攒够了该填的楼层却没填，就让导航栏的 ⚡ 键轻轻呼吸，鼠标悬停能看到是哪几张表。
    // 做法来自 弦九 制作的独立脚本「可视化DLC」，并入时把判定改成照数据库自己的口径算
    // （数据库仓库 update-scheduler.ts / table-history.ts / message-handler.ts）：
    //   · AI 楼 = 所有非用户楼，按出现顺序从 1 编号（开场白是第 1 楼）；
    //   · 一张表「已填到第几楼」= 聊天里最靠后那条填表记录的楼号，再和导入基线取大；
    //   · 待填楼 = 这之后的可填楼（旁白、工具调用楼不算）；去掉「跳过最新 N 层」后 >= 该表频率就是漏填；
    //   · 但数据库现在去填也什么都不会填的不算（回复太短，见 hasFillableBatch，V17.8.8）。
    // 只读聊天消息上的字段和数据库的只读接口，不写任何东西。
    const OVERDUE_BREATH_CLASS = 'acu-overdue-breath';
    const STORAGE_KEY_OVERDUE_SKIP = 'acu_overdue_global_skip';
    const OVERDUE_EVENT_DELAY_MS = 1500;   // 楼层事件后等一下再算：给数据库留出把自动填表排进队列的时间
    const OVERDUE_BUSY_RECHECK_MS = 4000;  // 数据库正在填表时，隔这么久再看一次
    const isObjRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
    const listHasKey = (list, key) => Array.isArray(list) && list.includes(key);
    const eventTracksFill = (ev, key) => !!ev && (listHasKey(ev.filledSheetKeys, key) || listHasKey(ev.groupKeys, key));
    const positiveFloor = (v) => (Number.isFinite(v) && v > 0 ? Number(v) : 0);
    // 消息上的隔离容器可能是对象，也可能是 JSON 字符串（数据库两种都认）。字符串的解析结果按消息缓存，
    // 字符串内容没变就不重新解析（一楼的存档可以有几百 KB）。
    const isoContainerCache = new WeakMap();
    const readIsoSlot = (msg, isoKey) => {
        const raw = msg && msg.TavernDB_ACU_IsolatedData;
        if (!raw) return null;
        let box = null;
        if (typeof raw === 'string') {
            const hit = isoContainerCache.get(msg);
            if (hit && hit.raw === raw) box = hit.box;
            else {
                try { box = JSON.parse(raw); } catch (_) { box = null; }
                if (!isObjRecord(box)) box = null;
                isoContainerCache.set(msg, { raw, box });
            }
        } else if (isObjRecord(raw)) box = raw;
        const slot = box ? box[isoKey] : null;
        return slot && typeof slot === 'object' ? slot : null;
    };
    const v2FrameOf = (slot) => {
        const frame = slot && slot.storageFrame;
        return isObjRecord(frame) && frame.version === 2 && Array.isArray(frame.logEntries) ? frame : null;
    };
    // 一帧里的单表存档点：旧字段 perSheetCheckpoints + 新字段 sheetTimelineEvents。同一张表可以有好几条，
    // 数据库只认排在最后的那条（storage-frame-v2-sheet-events.ts），排序规则照抄：先按 timeline.afterSeq，
    // 再按 ordinal（旧字段的记录没有 ordinal，排前面），再按创建时间，最后按出现顺序。
    // 不能图省事「全都看、取最大楼号」：靠后的楼上留着一条过期记录时，会把更早楼上的新记录挡住（对照测试实测）。
    // 字段形状不对时数据库会抛错、这一轮不填表；这里同样抛出，由调用方当作「算不出来，不提醒」。
    const sheetCheckpointBarrier = (frame, cp) => {
        const barrier = cp.timeline.afterSeq;
        if (!Number.isInteger(barrier) || barrier < 1 || !Number.isFinite(cp.createdAt)) return barrier;
        const raw = frame.logEntries;
        const entries = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
        const target = entries.find((e) => !!e && e.seq === barrier);
        if (target && !(Number.isFinite(target.createdAt) && target.createdAt > cp.createdAt)) return barrier;
        const preceding = entries.filter((e) => !!e && Number.isInteger(e.seq) && e.seq < barrier);
        if (!preceding.length || preceding.some((e) => !Number.isFinite(e.createdAt))) return barrier;
        const committed = preceding.filter((e) => e.createdAt <= cp.createdAt);
        if (!committed.length) return barrier;
        return Math.max(...committed.map((e) => e.seq));
    };
    const orderedSheetCheckpoints = (frame) => {
        const records = [];
        const legacy = frame.perSheetCheckpoints;
        if (legacy !== undefined) {
            if (!isObjRecord(legacy)) throw new Error('perSheetCheckpoints 不是按表索引的对象');
            for (const recordKey of Object.keys(legacy)) records.push({ recordKey, checkpoint: legacy[recordKey], position: records.length });
        }
        const events = frame.sheetTimelineEvents;
        if (events !== undefined) {
            if (!Array.isArray(events)) throw new Error('sheetTimelineEvents 不是数组');
            const ordinals = new Set();
            for (const ev of events) {
                if (!ev || !Number.isSafeInteger(ev.ordinal) || ev.ordinal < 0 || ordinals.has(ev.ordinal)) throw new Error('sheetTimelineEvents 的 ordinal 非法或重复');
                ordinals.add(ev.ordinal);
                records.push({ recordKey: ev.checkpoint ? ev.checkpoint.sheetKey : undefined, checkpoint: ev.checkpoint, ordinal: ev.ordinal, position: records.length });
            }
        }
        if (records.length < 2) return records;
        for (const r of records) {
            const cp = r.checkpoint;
            r.afterSeq = cp && cp.timeline ? (r.ordinal !== undefined ? cp.timeline.afterSeq : sheetCheckpointBarrier(frame, cp)) : undefined;
            r.hasTimeline = !!(cp && cp.timeline);
        }
        return records.sort((left, right) => {
            if (!left.hasTimeline || !right.hasTimeline) return left.hasTimeline ? 1 : right.hasTimeline ? -1 : left.position - right.position;
            const barrier = left.afterSeq - right.afterSeq;
            if (barrier) return barrier;
            if (left.ordinal !== undefined || right.ordinal !== undefined) {
                if (left.ordinal === undefined) return -1;
                if (right.ordinal === undefined) return 1;
                return left.ordinal - right.ordinal;
            }
            const time = left.checkpoint.createdAt - right.checkpoint.createdAt;
            return Number.isFinite(time) && time !== 0 ? time : left.position - right.position;
        });
    };
    const latestSheetCheckpoint = (ordered, key) => {
        for (let i = ordered.length - 1; i >= 0; i--) {
            const r = ordered[i];
            if (r.recordKey === key || (r.checkpoint && r.checkpoint.sheetKey === key)) return r.checkpoint || null;
        }
        return null;
    };
    // 这一楼上记着「某张表填到了第几楼」吗？没有返回 0。msgFloor = 这一楼自己的 AI 楼号。
    // ordered = 这一帧的 orderedSheetCheckpoints 结果（一楼算一次，各表共用）。
    const trackedFillFloorInMessage = (msg, slot, ordered, key, isoKey, msgFloor) => {
        const frame = v2FrameOf(slot);
        if (frame) {
            const cp = frame.checkpoint;
            const scp = latestSheetCheckpoint(ordered, key);
            let floor = Math.max(
                positiveFloor(cp && cp.scheduleSummary && cp.scheduleSummary[key] && cp.scheduleSummary[key].lastFilledAiFloor),
                positiveFloor(scp && scp.scheduleSummary && scp.scheduleSummary.lastFilledAiFloor));
            if (cp && eventTracksFill(cp.event, key)) floor = Math.max(floor, msgFloor);
            if (scp && eventTracksFill(scp.event, key)) floor = Math.max(floor, msgFloor);
            for (const entry of frame.logEntries) {
                if (!eventTracksFill(entry, key)) continue;
                // 补填别的楼时，记录会带上它实际填到的楼号
                const own = Number(entry.aiFloor);
                floor = Math.max(floor, Number.isFinite(own) && own > 0 ? own : msgFloor);
            }
            if (floor > 0) return floor;
        }
        if (slot && (listHasKey(slot.updateGroupKeys, key) || listHasKey(slot.modifiedKeys, key))) return msgFloor;
        // 更早版本数据库直接挂在消息上的字段：只认属于当前隔离槽的消息
        const identity = msg.TavernDB_ACU_Identity;
        if (isoKey !== '' ? identity !== isoKey : !!identity) return 0;
        return listHasKey(msg.TavernDB_ACU_UpdateGroupKeys, key) || listHasKey(msg.TavernDB_ACU_ModifiedKeys, key) ? msgFloor : 0;
    };
    // 导入/恢复表格时，数据库把「导入的数据已经覆盖到第几楼」记成基线，这之前的楼不用再填
    const importBaselineFloorInMessage = (frame, ordered, key, msgFloor) => {
        if (!key.startsWith('sheet_')) return 0;
        const valid = (v) => (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= msgFloor ? v : 0);
        const cp = frame.checkpoint;
        const scp = latestSheetCheckpoint(ordered, key);
        const floor = Math.max(
            valid(cp && cp.scheduleSummary && cp.scheduleSummary[key] && cp.scheduleSummary[key].lastImportBaselineAiFloor),
            valid(scp && scp.scheduleSummary && scp.scheduleSummary.lastImportBaselineAiFloor));
        const legacyRestore = !!cp && cp.kind === 'full' && cp.reason === 'import' && !!(cp.data && cp.data[key])
            && frame.logEntries.some((e) => e && e.source === 'import' && Array.isArray(e.operations)
                && e.operations.some((op) => op && op.kind === 'data_replace' && op.reason === 'checkpoint_fallback' && !!(op.data && op.data[key])));
        return Math.max(floor, legacyRestore ? msgFloor : 0);
    };
    // 旁白楼、工具调用楼不是可填楼（数据库 1.3.7 起的口径）
    const isNonFillAiFloor = (m) => !m || typeof m !== 'object'
        || !!(m.extra && m.extra.type === 'narrator')
        || (m.is_system === true && !!m.extra && Array.isArray(m.extra.tool_invocations));
    // 一趟正向扫描数 AI 楼并收集导入基线，一趟逆向扫描找每张表最靠后的填表记录（都找到就提前停）
    const resolveFillFrontier = (chat, sheetKeys, isoKey) => {
        const aiIndices = [];
        const floorAt = new Array(chat.length).fill(0);
        const tracked = {};
        const baseline = {};
        for (const k of sheetKeys) { tracked[k] = 0; baseline[k] = 0; }
        for (let i = 0; i < chat.length; i++) {
            const m = chat[i];
            if (m && !m.is_user) {
                aiIndices.push(i);
                const frame = v2FrameOf(readIsoSlot(m, isoKey));
                if (frame) {
                    const ordered = orderedSheetCheckpoints(frame);
                    for (const k of sheetKeys) baseline[k] = Math.max(baseline[k], importBaselineFloorInMessage(frame, ordered, k, aiIndices.length));
                }
            }
            floorAt[i] = aiIndices.length;
        }
        const unresolved = new Set(sheetKeys);
        for (let i = chat.length - 1; i >= 0 && unresolved.size > 0; i--) {
            const m = chat[i];
            if (!m || m.is_user) continue;
            const slot = readIsoSlot(m, isoKey);
            const frame = v2FrameOf(slot);
            const ordered = frame ? orderedSheetCheckpoints(frame) : [];
            for (const k of [...unresolved]) {
                const floor = trackedFillFloorInMessage(m, slot, ordered, k, isoKey, floorAt[i]);
                if (floor > 0) { tracked[k] = floor; unresolved.delete(k); }
            }
        }
        return { aiIndices, tracked, baseline };
    };
    // 数据库自动填表时把一张表的待填楼按「每批几楼」切成批，哪一批的最后一楼正文长度不到
    // 「触发填表的最小回复长度」（设置项 autoUpdateTokenThreshold，按字符数算，默认 500）就跳过那一批
    // （update-orchestrator.ts 的 reply_below_threshold）。所有批都会被跳过 = 数据库现在去填也什么都不填，
    // 这不算漏填：不照这条算的话，每来一条短回复 ⚡ 都会亮（V17.8.8 修）。
    // indices = 数据库会去填的那些楼在 chat 里的下标（已去掉「跳过最新 N 层」）。切法照抄数据库的循环。
    const replyLengthOf = (m) => { const t = m && (m.mes || m.message || ''); return typeof t === 'string' ? t.length : 0; };
    const hasFillableBatch = (chat, indices, batchSize, minReplyLength) => {
        if (!(minReplyLength > 0)) return indices.length > 0;
        const size = Math.max(1, Number(batchSize) || 2);
        for (let i = 0; i < indices.length; i += size) {
            const batch = indices.slice(i, i + size);
            if (batch.length && replyLengthOf(chat[batch[batch.length - 1]]) >= minReplyLength) return true;
        }
        return false;
    };
    // 返回 { overdue: [{key,name,freq,pending}], sheets: {key: {tracked,pending,followsGlobalSkip,tailShort,deferredShort}} }。
    // 开场白（聊天第 0 条）不计入待填楼：数据库不会为开场白单独安排填表，只有开场白的新聊天不该亮。
    // globalBatch / minReplyLength 不传时不做「回复太短」那条判断（等同旧行为）。
    const computeOverdueSheets = (chat, tableData, isoKey, globalFreq, globalSkip, globalBatch, minReplyLength) => {
        const result = { overdue: [], sheets: {} };
        if (!Array.isArray(chat) || !chat.length || !isObjRecord(tableData)) return result;
        const sheets = [];
        for (const key of Object.keys(tableData)) {
            const sheet = tableData[key];
            if (!key.startsWith('sheet_') || !isObjRecord(sheet)) continue;
            const uc = isObjRecord(sheet.updateConfig) ? sheet.updateConfig : {};
            // -1（或没填）= 跟随全局；0 = 这张表不参与自动填表
            const rawFreq = Number.isFinite(uc.updateFrequency) ? uc.updateFrequency : -1;
            const rawSkip = Number.isFinite(uc.skipFloors) ? uc.skipFloors : -1;
            const rawBatch = Number.isFinite(uc.batchSize) ? uc.batchSize : -1;
            const freq = rawFreq === -1 ? globalFreq : rawFreq;
            if (!(freq > 0)) continue;
            sheets.push({
                key, name: sheet.name || key, freq,
                followsGlobalSkip: rawSkip === -1,
                skip: Math.max(0, rawSkip === -1 ? globalSkip : rawSkip),
                // 每批几楼：表上填了正数用表的，否则用全局的（update-scheduler.ts 里全局缺省按 3）
                batch: rawBatch > 0 ? rawBatch : (Number(globalBatch) > 0 ? Number(globalBatch) : 3),
            });
        }
        if (!sheets.length) return result;
        const { aiIndices, tracked, baseline } = resolveFillFrontier(chat, sheets.map((s) => s.key), isoKey);
        for (const s of sheets) {
            const done = Math.max(tracked[s.key], baseline[s.key]);
            let pending = 0;
            // eligible = 数据库眼里的待填楼（含开场白，切批时它也占位置）
            const eligible = [];
            for (let ord = Math.max(0, Math.trunc(done) || 0); ord < aiIndices.length; ord++) {
                const idx = aiIndices[ord];
                if (isNonFillAiFloor(chat[idx])) continue;
                eligible.push(idx);
                if (idx !== 0) pending++;
            }
            const skipN = Math.max(0, Math.trunc(Number(s.skip)) || 0);
            const toFill = skipN > 0 ? eligible.slice(0, Math.max(0, eligible.length - skipN)) : eligible;
            const checkLength = minReplyLength > 0;
            // 剩下的待填楼里有没有「太短」的：有的话，它们没填上可能是因为短，不能拿来认「跳过最新 N 层」
            const tailShort = checkLength && eligible.some((idx) => idx !== 0 && replyLengthOf(chat[idx]) < minReplyLength);
            const due = pending - s.skip >= s.freq;
            const deferredShort = due && checkLength && !hasFillableBatch(chat, toFill, s.batch, minReplyLength);
            result.sheets[s.key] = { tracked: tracked[s.key], pending, followsGlobalSkip: s.followsGlobalSkip, tailShort, deferredShort };
            if (due && !deferredShort) result.overdue.push({ key: s.key, name: s.name, freq: s.freq, pending });
        }
        return result;
    };

    // 「跳过最新 N 层」是数据库的全局设置，但它的只读接口（getUpdateConfigParams）没把这个数给出来。
    // 不知道 N 的话，开着「跳过最新一层」的人每来一条回复 ⚡ 都会亮。这里从填表结果里认：
    // 一张跟随全局的表刚被填过之后，它后面还剩几层没填，N 就是几。认到的数存下来，刷新页面后接着用。
    // 提高要连续两次看到同一个数才算（填表中途失败只会偶然多剩几层），降低立刻生效。
    // 数据库以后要是在 getUpdateConfigParams 里给出 skipUpdateFloors，就直接用它的，不再自己认。
    let overdueLearnedSkip = null;      // null = 还没从存储里读
    let overdueSkipCandidate = null;
    let overdueSeen = { chatId: null, tracked: {} };
    const getLearnedGlobalSkip = () => {
        if (overdueLearnedSkip === null) {
            let v = 0;
            try { v = parseInt(localStorage.getItem(STORAGE_KEY_OVERDUE_SKIP), 10); } catch (_) {}
            overdueLearnedSkip = Number.isInteger(v) && v > 0 ? v : 0;
        }
        return overdueLearnedSkip;
    };
    const setLearnedGlobalSkip = (n) => {
        overdueLearnedSkip = n;
        try { localStorage.setItem(STORAGE_KEY_OVERDUE_SKIP, String(n)); } catch (_) {}
    };
    // 对比上一次看到的各表填表前沿；有跟随全局的表往前推进了，就返回它们剩下的待填层数里最小的那个
    const observeGlobalSkip = (chatId, sheets) => {
        const prev = overdueSeen.chatId === chatId ? overdueSeen.tracked : null;
        const now = {};
        let seen = null;
        for (const key of Object.keys(sheets)) {
            const s = sheets[key];
            now[key] = s.tracked;
            // 剩下的楼里有太短的（数据库因为短才没填）时这次不算数：分不清是「跳过最新 N 层」还是「太短」
            if (prev && s.followsGlobalSkip && !s.tailShort && Object.prototype.hasOwnProperty.call(prev, key) && s.tracked > prev[key]) {
                seen = seen === null ? s.pending : Math.min(seen, s.pending);
            }
        }
        overdueSeen = { chatId, tracked: now };
        return seen;
    };
    const applySkipObservation = (seen) => {
        const current = getLearnedGlobalSkip();
        if (seen <= current) {
            overdueSkipCandidate = null;
            if (seen !== current) setLearnedGlobalSkip(seen);
            return seen !== current;
        }
        if (overdueSkipCandidate === seen) {
            overdueSkipCandidate = null;
            setLearnedGlobalSkip(seen);
            return true;
        }
        overdueSkipCandidate = seen;
        return false;
    };

    // hostGenerating 靠酒馆的「生成结束」事件复位；酒馆偶尔漏发时它会一直为真。这里再看一眼酒馆的停止按钮：
    // 按钮已经藏起来了就不算在生成，免得漏填提醒被卡到下一次生成结束。
    const hostStillGenerating = () => {
        if (!hostGenerating) return false;
        try {
            const stop = document.getElementById('mes_stop');
            if (stop && getComputedStyle(stop).display === 'none') return false;
        } catch (_) {}
        return true;
    };
    let overdueList = [];
    let overdueTimer = null;
    let overdueWarned = false;
    let overdueBallBaseTitle = null;
    // status：off = 开关关着；unsupported = 数据库太旧（没有 isTableFillInProgress / getTableHistoryContext，
    // 1.4.2 起才都有）；busy = 正在填表，稍后再看；ok = 算出来了
    const evaluateOverdue = () => {
        const none = (status) => ({ status, list: [] });
        if (getConfig().overdueHint === false) return none('off');
        const api = getCore().getDB();
        if (!api || typeof api.exportTableAsJson !== 'function'
            || typeof api.isTableFillInProgress !== 'function'
            || typeof api.getTableHistoryContext !== 'function') return none('unsupported');
        // 前端自己知道的「还没到该算的时候」：批量删、填表稳定轮询、⚡ 追平轮询，以及酒馆正在生成回复——
        // 流式输出时新楼已经在 chat 里了，但数据库要等它生成完才会填；重新生成（滑动）时同理。
        if (bulkOpActive || fillPollTimer || catchupTimer || hostStillGenerating()) return none('busy');
        let filling = true;
        try { filling = !!api.isTableFillInProgress(); } catch (_) {}
        if (filling) return none('busy');
        const chat = getHostChat();
        if (!Array.isArray(chat) || !chat.length) return none('ok');
        let ctx = null;
        try { ctx = api.getTableHistoryContext(); } catch (_) {}
        if (!ctx || typeof ctx.isolationKey !== 'string') return none('ok');
        // 普通模式下 exportTableAsJson 每次给的是同一个内存对象；数据库的「零层」模式每次给一份副本，
        // 那时填表进度也不记在聊天楼层上，这里算不出来，不提醒。
        let data = null;
        let again = null;
        try { data = api.exportTableAsJson(); again = api.exportTableAsJson(); } catch (_) {}
        if (!isObjRecord(data) || data !== again) return none('ok');
        let cfg = null;
        try { cfg = typeof api.getUpdateConfigParams === 'function' ? api.getUpdateConfigParams() : null; } catch (_) {}
        const globalFreq = Number(cfg && cfg.autoUpdateFrequency) || 1;
        const exposedSkip = cfg && Number.isFinite(cfg.skipUpdateFloors) ? Math.max(0, Math.floor(cfg.skipUpdateFloors)) : null;
        // 每批几楼、触发填表的最小回复长度：数据库自动填表会跳过「最后一楼太短」的批（见 hasFillableBatch）
        const globalBatch = Number(cfg && cfg.updateBatchSize) || 0;
        const minReplyLength = Math.max(0, Number(cfg && cfg.autoUpdateTokenThreshold) || 0);
        let res = computeOverdueSheets(chat, data, ctx.isolationKey, globalFreq, exposedSkip !== null ? exposedSkip : getLearnedGlobalSkip(), globalBatch, minReplyLength);
        if (exposedSkip === null) {
            const seen = observeGlobalSkip(ctx.chatId, res.sheets);
            if (seen !== null && applySkipObservation(seen)) {
                res = computeOverdueSheets(chat, data, ctx.isolationKey, globalFreq, getLearnedGlobalSkip(), globalBatch, minReplyLength);
            }
        }
        return { status: 'ok', list: res.overdue };
    };
    // 把最近一次算出的结果画到 ⚡ 键上。导航栏每次重渲染都会重建按钮，所以渲染完也要调一次。
    const overdueSummaryText = () =>
        `有 ${overdueList.length} 张表漏填：${overdueList.map((o) => `${o.name} 攒了 ${o.pending} 层、每 ${o.freq} 层一填`).join('；')}`;
    const applyOverdueHint = () => {
        const on = overdueList.length > 0;
        // 悬浮球形态下 ⚡ 藏在表格窗口里，平时看不到：主球收着的时候也跟着呼吸（展开/开着窗口时主球是 ×，不加）
        try {
            const ball = document.getElementById('acu-float-ball');
            if (ball) {
                const idle = !ball.classList.contains('active');
                const wasOn = ball.classList.contains('acu-float-overdue');
                ball.classList.toggle('acu-float-overdue', on && idle);
                if (idle && on) {
                    // 第一次加上时记下主球原来的悬停文字，熄灭时还回去
                    if (!wasOn) overdueBallBaseTitle = ball.title;
                    ball.title = `数据库前端（${overdueSummaryText()}。点开「表格」，按 ⚡ 追平）`;
                } else if (idle && wasOn && overdueBallBaseTitle !== null) {
                    ball.title = overdueBallBaseTitle;
                }
            }
        } catch (_) {}
        try {
            const { $ } = getCore();
            const $btn = $('#acu-btn-manual-update');
            if (!$btn.length) return;
            $btn.toggleClass(OVERDUE_BREATH_CLASS, on);
            $btn.attr('title', on ? `立即手动更新（${overdueSummaryText()}）` : '立即手动更新');
        } catch (_) {}
    };
    const runOverdueCheck = () => {
        overdueTimer = null;
        let res = null;
        try { res = evaluateOverdue(); } catch (e) {
            // 多半是聊天里有形状不对的存档帧：每次都会失败，只说一次
            if (!overdueWarned) { overdueWarned = true; console.warn('[ACU-UI] 漏填提醒算不出来，本次页面不再提示这条:', e); }
        }
        overdueList = res ? res.list : [];
        applyOverdueHint();
        if (res && res.status === 'busy') scheduleOverdueCheck(OVERDUE_BUSY_RECHECK_MS);
    };
    // 防抖：新的安排会顶掉还没跑的那一次
    const scheduleOverdueCheck = (delayMs = OVERDUE_EVENT_DELAY_MS) => {
        if (overdueTimer) clearTimeout(overdueTimer);
        overdueTimer = setTimeout(runOverdueCheck, delayMs);
    };
    // 先把呼吸停掉、过一会儿再重新算（点了 ⚡、切了聊天时用）
    const resetOverdueHint = (delayMs) => {
        overdueList = [];
        applyOverdueHint();
        scheduleOverdueCheck(delayMs);
    };

    const getReplacedInfoForMesid = (mesid, chat) => {
        if (!Array.isArray(chat) || !chat.length) return null;
        const id = Number(mesid);
        if (!Number.isInteger(id) || id < 0 || id >= chat.length) return null;
        const m = chat[id];
        if (!m || m.is_user === true || m.is_system === true) return null;
        const extra = m.extra || {};
        const orig = extra._acu_original_content;
        if (typeof orig !== 'string' || !orig.trim()) return null;
        if (m.mes === orig) return null;
        const marker = extra._acu_last_optimized_message_id;
        if (marker != null && m.message_id != null && marker !== m.message_id) return null;
        return { original: orig, at: Number(extra._acu_last_optimized_at) || 0 };
    };

    // 与 getEmbeddedTargetBlock 同过滤的可见 AI 楼枚举（虚拟化下只含当前挂载的楼，滚回来的楼由 handleChatMutation 补挂）
    const collectAiMessageFloors = () => {
        const { $ } = getCore();
        if (hostHasNoChatOpen()) return [];
        return $('#chat > .mes').get()
            .filter(isEmbeddableAiMes)
            .map((el) => ({ $block: blockOfMes($(el)), mesid: el.getAttribute('mesid') }));
    };

    // 盒子落位：top=块顶 prepend；bottom=块底选项框之前（无选项框则 append）
    const placeRepBox = ($block, $box, position) => {
        if (position === 'bottom') {
            const $opts = $block.find('.acu-embedded-options-container');
            if ($opts.length) { $opts.before($box); return; }
            appendAboveWrapper($block, $box);
            return;
        }
        $block.prepend($box);
    };

    // 同楼里主面板（滚动/消息模式）固定排最后：handleChatMutation 会把不在末位的 wrapper
    // 重新 append 到末尾，嵌入块若直接 append 到它后面，下一次聊天区变动就会看到面板跳一下。
    const appendAboveWrapper = ($block, $el) => {
        const $wrapper = $block.children('.acu-wrapper');
        if ($wrapper.length) $wrapper.first().before($el); else $block.append($el);
    };

    const injectReplacedContentBox = () => {
        const { $ } = getCore();
        if (!$) return;
        const SEL = '.acu-embedded-replaced-container';
        const config = getConfig();
        if (config.repBoxEnabled === false) { $(SEL).remove(); return; }
        const scope = config.repBoxScope === 'all' ? 'all' : 'latest';
        const position = config.repBoxPosition === 'bottom' ? 'bottom' : 'top';
        const chat = getHostChat();
        // latest 与仪表盘/选项共用同一个「最新 AI 楼」认定（虚拟化下按 chat[] 认，见 getEmbeddedTargetBlock）
        let wanted;
        if (scope === 'all') {
            wanted = collectAiMessageFloors();
        } else {
            const $latest = getEmbeddedTargetBlock();
            wanted = $latest ? [{ $block: $latest, mesid: mesidOfBlock($latest) }] : [];
        }
        // 主题与变量从主 wrapper 现取（MESSAGE_UPDATED 轻量重渲染不经 renderInterface，无参可传）
        const $wrapper = $('.acu-wrapper').first();
        let themeClass = '';
        let cssVars = '';
        if ($wrapper.length) {
            const tm = ($wrapper.attr('class') || '').match(/acu-theme-[a-zA-Z0-9_-]+/);
            if (tm) themeClass = tm[0];
            cssVars = $wrapper.attr('style') || '';
        }
        const liveParents = new Set();
        wanted.forEach((f) => {
            const info = chat ? getReplacedInfoForMesid(f.mesid, chat) : null;
            if (!info) { f.$block.find(SEL).remove(); return; }
            liveParents.add(f.$block[0]);
            upsertRepBox(f.$block, info, position, themeClass, cssVars);
        });
        $(SEL).each(function () {
            if (!liveParents.has($(this).parent()[0])) $(this).remove();
        });
        alignWrapperToMessageColumn();
    };

    const upsertRepBox = ($target, info, position, themeClass, cssVars) => {
        const { $ } = getCore();
        const SEL = '.acu-embedded-replaced-container';
        const $existing = $target.find(SEL);
        if ($existing.length) {
            // 原地更新：目标楼未换只需刷新文本与徽章，并按当前位置设置落位
            const $txt = $existing.find('.acu-replaced-text');
            if ($txt.data('rep-src') !== info.original) {
                $txt.text(info.original).data('rep-src', info.original);
            }
            $existing.find('.acu-replaced-time').text(info.at ? formatOptTime(info.at) : '');
            // 主题/变量在原地更新时同步刷新；wrapper 缺失时保留旧主题，避免剥掉 class/变量。
            if (themeClass) {
                const oldThemeClasses = ($existing.attr('class') || '').match(/acu-theme-[a-zA-Z0-9_-]+/g) || [];
                if (oldThemeClasses.length) $existing.removeClass(oldThemeClasses.join(' '));
                $existing.addClass(themeClass);
                $existing.attr('style', (position === 'bottom' ? 'margin-top: 6px; ' : 'margin-bottom: 6px; ') + 'width: 100%; clear: both; ' + cssVars);
            }
            placeRepBox($target, $existing, position);
            return;
        }

        const STORAGE_KEY_REP_COLLAPSE = 'acu_rep_collapse_state';
        let isCollapsed = true; // 原文默认收起，不挤占屏幕
        if (repCollapseMem !== null) isCollapsed = repCollapseMem;
        else {
            try {
                const s = localStorage.getItem(STORAGE_KEY_REP_COLLAPSE);
                if (s !== null) isCollapsed = s === 'true';
            } catch (e) {}
        }

        const timeStr = info.at ? formatOptTime(info.at) : '';
        const $container = $(`<div class="acu-embedded-replaced-container"></div>`);
        $container.addClass(themeClass).attr('style', (position === 'bottom' ? 'margin-top: 6px; ' : 'margin-bottom: 6px; ') + 'width: 100%; clear: both; ' + cssVars);

        const headerHtml = `
            <div class="acu-rep-ctrl-bar" style="
                display: flex; justify-content: space-between; align-items: center;
                padding: 8px 12px;
                background: var(--acu-bg-nav);
                border: 1px solid var(--acu-border);
                border-radius: ${isCollapsed ? '12px' : '12px 12px 0 0'};
                cursor: pointer; user-select: none; transition: all 0.2s;
                margin-bottom: ${isCollapsed ? '0' : '-1px'};
                position: relative; z-index: 2;
                backdrop-filter: blur(5px);
                -webkit-tap-highlight-color: transparent;
            ">
                <span style="display:flex;align-items:center;gap:8px;font-weight:bold;color:var(--acu-title-color);font-size:13px;">
                    <i class="fa-solid fa-rotate-left"></i> 被替换的正文<span class="acu-replaced-time" style="font-weight:normal;opacity:0.7;font-size:11px;">${timeStr}</span>
                </span>
                <span style="display:flex;align-items:center;gap:10px;">
                    <button class="acu-header-btn acu-rep-copy" title="复制原文"><i class="fa-solid fa-copy"></i></button>
                    <i class="fa-solid acu-rep-chevron ${isCollapsed ? 'fa-chevron-down' : 'fa-chevron-up'}" style="opacity:0.6;"></i>
                </span>
            </div>
        `;
        const contentStyle = isCollapsed ? 'max-height: 0; opacity: 0; padding: 0;' : 'max-height: 260px; opacity: 1; padding: 10px 12px;';
        const contentWrapperHtml = `
            <div class="acu-rep-content-wrapper" style="
                overflow: hidden; transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
                background: var(--acu-bg-nav);
                border: 1px solid var(--acu-border); border-top: none;
                border-radius: 0 0 12px 12px; backdrop-filter: blur(5px);
                ${contentStyle}
            ">
                <div class="acu-replaced-text" style="
                    max-height: 236px; overflow-y: auto; white-space: pre-wrap;
                    word-break: break-word; font-size: 13px; line-height: 1.6;
                    color: var(--acu-text-main, var(--textColor, #333));
                "></div>
            </div>
        `;
        $container.append(headerHtml);
        $container.append(contentWrapperHtml);
        $container.find('.acu-replaced-text').text(info.original).data('rep-src', info.original);

        const $header = $container.find('.acu-rep-ctrl-bar');
        const $wrapperEl = $container.find('.acu-rep-content-wrapper');
        $header.on('click', function (e) {
            if ($(e.target).closest('.acu-rep-copy').length) return;
            e.stopPropagation();
            // 当前是展开还是收起，看这个框自己的箭头，不读存储：存储满了写不进时读回来的永远是旧值，
            // 点开就再也收不起来；「所有楼层都显示」时几个框共用一个存储值，点别的框也会对不上。
            const nowCollapsed = $header.find('.acu-rep-chevron').hasClass('fa-chevron-down');
            if (nowCollapsed) {
                $wrapperEl.css({ 'max-height': '260px', 'opacity': '1', 'padding': '10px 12px' });
                $header.css({ 'border-radius': '12px 12px 0 0', 'margin-bottom': '-1px' });
                $header.find('.acu-rep-chevron').removeClass('fa-chevron-down').addClass('fa-chevron-up');
            } else {
                $wrapperEl.css({ 'max-height': '0', 'opacity': '0', 'padding': '0' });
                $header.css({ 'border-radius': '12px', 'margin-bottom': '0' });
                $header.find('.acu-rep-chevron').removeClass('fa-chevron-up').addClass('fa-chevron-down');
            }
            repCollapseMem = !nowCollapsed;
            try { localStorage.setItem(STORAGE_KEY_REP_COLLAPSE, String(repCollapseMem)); } catch (_) { /* 存储满：本页内存里仍记着 */ }
        });
        $container.find('.acu-rep-copy').on('click', function (e) {
            e.stopPropagation();
            // 从实时 DOM 读（原地更新路径不重绑本 handler，闭包 info 会过期）
            const text = $container.find('.acu-replaced-text').text();
            const done = () => { if (window.toastr) toastr.success('已复制替换前原文。', '', { timeOut: 1500 }); };
            const fallback = () => {
                try {
                    const ta = document.createElement('textarea');
                    ta.value = text;
                    ta.style.position = 'fixed'; ta.style.opacity = '0';
                    document.body.appendChild(ta); ta.select();
                    document.execCommand('copy');
                    document.body.removeChild(ta);
                    done();
                } catch (_) {
                    if (window.toastr) toastr.error('复制失败，请手动选择文本复制。', '', { timeOut: 2000 });
                }
            };
            try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(text).then(done).catch(fallback);
                } else fallback();
            } catch (_) { fallback(); }
        });

        // 落位由 position 决定：top=块顶（紧贴本楼新正文上方，旧版本语义）；bottom=块底选项框之前
        placeRepBox($target, $container, position);
    };

    // 替换时间徽章：HH:MM（当天）/ M月D日 HH:MM（更早）
    const formatOptTime = (ts) => {
        try {
            const d = new Date(ts);
            const now = new Date();
            const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
            if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) return ' · ' + hm;
            return ' · ' + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm;
        } catch (_) { return ''; }
    };

    // 选项表识别（processJsonData 之后的 表名 → 表）：
    // 路径1 - 表名含'选项'（强信号）；
    // 路径2 - uid 为 sheet_OptionsNew（默认选项表）；
    // 路径3 - 形态特征：除 row_id 之外的列名都以'选项'开头。
    //   这是选项表的本质特征（选项一/二/…/N），既能兼容扩列，
    //   又能排除只是某列偶然含'选项'字样的其他表（上轮过宽识别的根因）。
    // 选项表不进导航栏、也不能当仪表盘卡槽的数据来源，两处共用这一个判断。
    const isOptionSheetEntry = (name, sheet) => {
        const headersNoId = Array.isArray(sheet?.headers)
            ? sheet.headers.filter(h => h && String(h).toLowerCase() !== 'row_id')
            : [];
        const looksLikeOptionsByShape = headersNoId.length > 0
            && headersNoId.every(h => String(h).trim().startsWith('选项'));
        return String(name).includes('选项')
            || sheet?.key === 'sheet_OptionsNew'
            || looksLikeOptionsByShape;
    };

    const renderInterface = (forceRefresh = false) => {
        const { $ } = getCore();
        if (!$) return;
        try {
             const $lastPanel = $('.acu-panel-content');
            if ($lastPanel.length) { globalScrollTop = $lastPanel.scrollTop(); }

            const rawData = getTableData(forceRefresh) || {};
            const allTables = processJsonData(rawData);
            const tables = {};
            const optionTables = [];

            const config = getConfig();

            if(allTables) {
                 Object.keys(allTables).forEach(k => {
                     const sheet = allTables[k];
                     if (isOptionSheetEntry(k, sheet)) {
                         if (config.showOptionPanel !== false) {
                             optionTables.push(sheet);
                         }
                     } else {
                         tables[k] = sheet;
                     }
                 });
            }

            // 优化D：diffMap 惰性重算——只有数据真正刷新（引用变化走深拷贝）才重算，
            // 纯 UI 态变化（切 tab/折叠/设置调整 renderInterface(false)）复用现有 diffMap，
            // 避免每次渲染都 O(rows×cols) 全表比对。
            if (lastTableDataRefreshed) {
                currentDiffMap = generateDiffMap(rawData);
            }
            const savedOrder = getSavedTableOrder();
            let orderedNames = Object.keys(tables);
            if (savedOrder) orderedNames = savedOrder.filter(n => tables[n]).concat(orderedNames.filter(n => !savedOrder.includes(n)));

            const hiddenTables = getHiddenTables();
            const showDash = config.showDashboard !== false;
            const activeTab = getActiveTabState();
            let currentTabName = activeTab;

            if (isEditingOrder) currentTabName = null;

            // 悬浮球形态没有嵌入位置：仪表盘一律按「导航悬浮窗」方式显示在面板里（由仪表盘小球打开）
            const dashPos = isFloatMode(config) ? 'panel' : config.dashboardPosition;
            if (currentTabName === TAB_DASHBOARD && dashPos !== 'panel') currentTabName = null;
            if (currentTabName && currentTabName !== TAB_DASHBOARD && !tables[currentTabName]) currentTabName = null;
            // 正开着的表被隐藏、或关掉了仪表盘：导航栏里已没有对应按钮，翻页/搜索/多选都读不到当前表，一并收起
            if (currentTabName && currentTabName !== TAB_DASHBOARD && hiddenTables.includes(currentTabName)) currentTabName = null;
            if (currentTabName === TAB_DASHBOARD && !showDash) currentTabName = null;

            let colorVal = HIGHLIGHT_COLORS[config.highlightColor];
        if (!colorVal && config.highlightColor && String(config.highlightColor).startsWith('#')) {
            colorVal = { main: config.highlightColor, bg: config.highlightColor + '1a' };
        }
        colorVal = colorVal || HIGHLIGHT_COLORS.orange;
            let titleColorVal = 'var(--acu-text-main)';
        if (config.customTitleColor) {
             const tRaw = config.titleColor;
             if (tRaw && String(tRaw).startsWith('#')) {
                 titleColorVal = tRaw;
             } else {
                 titleColorVal = (HIGHLIGHT_COLORS[tRaw] || HIGHLIGHT_COLORS.orange).main;
             }
        }
            // 悬浮球形态下「收起」由球负责：导航栏总是以展开态渲染，窗口的显隐看 floatView
            const floatMode = isFloatMode(config);
            const collapsedNow = isCollapsed && !floatMode;
            const showPanel = !collapsedNow && currentTabName !== null;
            const tableHeights = getTableHeights();
            let styleHeight = 'height:auto; max-height:500px;';

            if (currentTabName && (tables[currentTabName] || currentTabName === TAB_DASHBOARD)) {
                const h = tableHeights[currentTabName];
                styleHeight = h ? `height:${h}px; max-height:95vh;` : `height:60vh; max-height:95vh;`;
            }

            const gridCols = config.gridColumns > 0 ? `repeat(${config.gridColumns}, 1fr)` : 'repeat(auto-fill, minmax(110px, 1fr))';
            const collapseStyle = config.collapseStyle || 'bar';
            const collapsePos = config.collapsePosition || 'center';

            const isAlreadyVisible = $('#acu-data-area').hasClass('visible');
            // 悬浮窗口已经开着时重渲染（填表通知、翻页、改设置）不要重放弹出动画
            const floatWasOpen = floatMode && $('.acu-wrapper.acu-float-open').length > 0;

            const actionBtns = {
                'acu-btn-open-db': `<button class="acu-action-btn" id="acu-btn-open-db" title="打开数据库工作台（基础/高手模式）"><i class="fa-solid fa-database"></i></button>`,
                'acu-btn-open-visualizer': `<button class="acu-action-btn" id="acu-btn-open-visualizer" title="打开表格编辑器"><i class="fa-solid fa-table-cells"></i></button>`,
                'acu-btn-manual-update': `<button class="acu-action-btn" id="acu-btn-manual-update" title="立即手动更新"><i class="fa-solid fa-bolt"></i></button>`,
                'acu-btn-settings': `<button class="acu-action-btn" id="acu-btn-settings" title="全能设置"><i class="fa-solid fa-cog"></i></button>`,
                'acu-btn-toggle': floatMode
                    ? `<button class="acu-action-btn" id="acu-btn-toggle" title="收起到悬浮球"><i class="fa-solid fa-chevron-down"></i></button>`
                    : `<button class="acu-action-btn" id="acu-btn-toggle" title="${isCollapsed ? '展开' : '收起'}"><i class="fa-solid ${isCollapsed ? 'fa-chevron-up' : 'fa-chevron-down'}"></i></button>`
            };

            const savedActionOrder = getSavedActionOrder() || Object.keys(actionBtns);
            let finalActionOrder = savedActionOrder.filter(k => actionBtns[k]);
            Object.keys(actionBtns).forEach(k => { if (!finalActionOrder.includes(k)) finalActionOrder.push(k); });

            let navActionsHtml = '';
            finalActionOrder.forEach(k => { navActionsHtml += actionBtns[k]; });

            const orderControlsHtml = isEditingOrder 
                ? `<div class="acu-order-controls visible" id="acu-order-hint" style="display:flex;justify-content:space-between;align-items:center"><span style="color:var(--acu-title-color);font-weight:bold;">点击表格调整位置</span><div><button id="acu-btn-cancel-mode" style="margin-right:5px;cursor:pointer;background:var(--acu-btn-bg);border:1px solid var(--acu-border);padding:3px 8px;border-radius:4px;color:var(--acu-title-color)">取消</button><button id="acu-btn-save-mode" style="cursor:pointer;background:var(--acu-btn-active-bg);border:none;padding:3px 8px;border-radius:4px;color:var(--acu-btn-active-text);font-weight:bold">保存</button></div></div>`
                : `<div class="acu-order-controls" id="acu-order-hint"></div>`;

            let contentHtml = '';
            if (currentTabName === TAB_DASHBOARD) {
                contentHtml = renderDashboard(tables);
            } else if (currentTabName && tables[currentTabName]) {
                contentHtml = renderTableContent(tables[currentTabName], currentTabName);
            }

            // 选项表变化检测：用轻量采样指纹替代全量投影拼接(性能审查 P3-3)。
            // 全量 join(';') 在几百行选项表下每 render ~1ms;改为「行数 + 前 8 行每行前 8 列 + 末行」
            // 采样,检测增删行/前部/末部变化仍准,成本降一个量级。
            const optionStr = optionTables.map(ot => {
                const hdrArr = Array.isArray(ot?.headers) ? ot.headers : [];
                const h = hdrArr.join(',');
                const rowsArr = Array.isArray(ot?.rows) ? ot.rows : [];
                const n = rowsArr.length;
                // 采样覆盖:前 20 行全采 + 末行,列取全列。相比旧版全量投影,只牺牲
                // 「第 21+ 行(非末行)」的变化检测——选项表行数中低,前 20 行+末行覆盖绝大多数;
                // 增删行/前部/末部/任意列内容变化仍可靠捕获(探针实测)。
                const SAMPLE_ROWS = 20;
                const sampleRow = (r) => {
                    const row = rowsArr[r];
                    if (!Array.isArray(row)) return '';
                    let s = '';
                    const cl = row.length; // 全列采样
                    for (let cc = 0; cc < cl; cc++) s += (row[cc] ?? '') + '|';
                    return s;
                };
                let rs = n + ':';
                const rowLimit = Math.min(n, SAMPLE_ROWS + 1); // +1 覆盖索引 20(前 21 行全采)
                for (let r = 0; r < rowLimit; r++) rs += sampleRow(r) + ';';
                if (n > rowLimit) rs += sampleRow(n - 1) + ';'; // 末行补最新写入
                return h + '@' + rs;
            }).join('~');
            noteOptionDataChange(optionStr);

            let optionBtnContent = '';
            let optBtnCount = 0; if (optionTables.length > 0 && shouldShowOptions()) {
                let buttonsHtml = '';
                let hasBtns = false;
                // 选项按钮封顶(性能审查第4轮 explore-56/57):大选项表每行每列都生成按钮,
                // 无界增长会灌爆折叠容器+每次render全量重建(仿仪表盘 CAPSULE_RENDER_CAP=60),
                // 超出部分用提示条引导去表格页。
                const OPT_BTN_CAP = 60;
                let optShown = 0, optSkipped = 0;
                optionTables.forEach(table => {
                    if(table.rows && Array.isArray(table.headers)) {
                         // 关键修复：按 headers 的列数遍历，而不是按 row 的实际长度。
                         // 当用户在 DB 里把选项表从 4 列扩到 6/8 列后，row 数组往往没自动补齐新列，
                         // 旧的 row.forEach 遍历不到新增列下标，新增选项永远不显示。
                         // 这里按 headers 长度迭代并对 row[idx] 缺值做空字符串兜底，
                         // 同时用 encodeURIComponent 安全转义，空按钮跳过不生成（避免出现空格占位）。
                         const colCount = table.headers.length;
                         table.rows.forEach(row => {
                              for (let idx = 1; idx < colCount; idx++) {
                                   const cell = (row && row[idx] != null) ? String(row[idx]) : '';
                                   if (cell) {
                                       if (optShown >= OPT_BTN_CAP) { optSkipped++; continue; }
                                       buttonsHtml += `<button class="acu-opt-btn" data-val="${encodeURIComponent(cell)}">${escapeHtml(cell)}</button>`;
                                       hasBtns = true; optBtnCount++; optShown++;
                                   }
                              }
                         });
                    }
                });
                if (optSkipped > 0) {
                    buttonsHtml += `<div style="padding:8px 10px; color:var(--acu-text-sub); font-size:11px; text-align:center;">仅显示前 ${OPT_BTN_CAP} 个选项，另有 ${optSkipped} 个请到表格页查看</div>`;
                }
                if (hasBtns) {
                    optionBtnContent = buttonsHtml;
                }
            }
            // 该显示选项、却一个按钮都没有（选项表是空的 / 关了选项面板）：记下来，楼层事件不必为它反复重绘
            optionsNothingToShowKey = (!optionBtnContent && shouldShowOptions()) ? `${lastOptionDataCheck}|${getLatestFloorKey()}` : null;


            // ≤4：每行排满；>4：每行最多 3，flex 居中（末行也居中）
            let optMaxPerRow = 3;
            if (optBtnCount > 0) {
                 if (optBtnCount <= 4) optMaxPerRow = optBtnCount;
                 else optMaxPerRow = 3;
            }
            // 按钮宽度 = (100% - gap*(n-1)) / n；gap 与 CSS 中 8px 对齐
            const optGapPx = 8;
            const optBtnW = optMaxPerRow <= 1
                ? '100%'
                : `calc((100% - ${optGapPx * (optMaxPerRow - 1)}px) / ${optMaxPerRow})`;
            const cssVars = `--acu-opt-cols:repeat(${optMaxPerRow}, 1fr); --acu-opt-btn-w:${optBtnW}; --acu-card-width:${config.cardWidth}px; --acu-font-size:${config.fontSize}px; --acu-opt-font-size:${config.optionFontSize || 13}px; --acu-dash-font-size:${config.dashboardFontSize || 13}px; --acu-highlight:${colorVal.main}; --acu-highlight-bg:${colorVal.bg}; --acu-accent:${colorVal.main}; --acu-title-color:${titleColorVal}; --acu-nav-cols:${gridCols}; --acu-text-max-height:${config.limitLongText!==false?'80px':'none'}; --acu-text-overflow:${config.limitLongText!==false?'auto':'visible'}`;

            let html = `
                <div class="acu-wrapper acu-theme-${config.theme}${floatMode ? ` acu-float-mode${isFloatPanelView() ? ' acu-float-open' : ''}${floatWasOpen ? ' acu-no-anim' : ''}` : (detectTTBounded() ? ` acu-tt-${config.ttPanelMode || 'fixed'}` : '')}" style="${cssVars}">
                    <div class="acu-data-display acu-layout-${config.layout} ${showPanel ? 'visible' : ''} ${isAlreadyVisible ? 'acu-no-anim' : ''}" id="acu-data-area" style="${styleHeight}">
                        ${contentHtml}
                    </div>
                    <div class="acu-nav-container ${collapsedNow ? 'collapsed' : ''} ${isEditingOrder ? 'editing-order' : ''} acu-collapse-${collapseStyle} acu-pill-${collapsePos}" id="acu-nav-bar">
                        ${orderControlsHtml}
                        <div class="acu-nav-tabs-area">
                            ${(showDash && dashPos === 'panel') ? `<button class="acu-nav-btn ${currentTabName === TAB_DASHBOARD ? 'active' : ''}" data-table="${TAB_DASHBOARD}"><i class="fa-solid fa-tachometer-alt"></i><span>仪表盘</span></button>` : ''}
            `;
            orderedNames.forEach(name => {
                if (hiddenTables.includes(name)) return;
                let iconClass = getIconForTableName(name);

                const isActive = currentTabName === name ? 'active' : '';
                html += `<button class="acu-nav-btn ${isActive}" data-table="${escapeHtml(name)}"><i class="fa-solid ${iconClass}"></i><span>${escapeHtml(name)}</span></button>`;
              });
            html += `   </div>
                        <div class="acu-nav-separator"></div>
                        <div class="acu-nav-actions-area">
                            ${navActionsHtml}
                        </div>
                        <div class="acu-collapsed-text">展开面板</div>
                    </div>
                </div>`;
            insertHtmlToPage(html); 

            // 注入段各自独立兜错：若抛异常不能让 bindEvents 不达（否则新 DOM 零事件处理器，面板整体点不动）
            embedWanted = { dashboard: !!(showDash && dashPos === 'embedded') };
            if (showDash && dashPos === 'embedded') {
                 try {
                     const dashHtml = renderDashboard(tables, true);
                     injectEmbeddedDashboard(dashHtml, `acu-theme-${config.theme}`, cssVars);
                 } catch (e) { console.error('[ACU] 嵌入仪表盘注入失败(不影响面板):', e); }
            } else {
                 $('.acu-embedded-dashboard-container').remove();
            }

            if (floatMode) {
                // 悬浮球形态：选项进「行动选项」小球的窗口，不挂到消息里
                $('.acu-embedded-options-container').remove();
                try { updateFloatOptions(optionBtnContent, config, cssVars); applyFloatState(); }
                catch (e) { console.error('[ACU] 悬浮选项窗口更新失败(不影响面板):', e); }
            } else if (optionBtnContent) {
                try {
                    injectIndependentOptions(optionBtnContent, `acu-theme-${config.theme}`, cssVars);
                } catch (e) { console.error('[ACU] 选项容器注入失败(不影响面板):', e); }
            } else {
                $('.acu-embedded-options-container').remove();
            }
            // 被替换正文框与表格数据无关，随主刷新维护一次；替换成功但无填表时靠 MESSAGE_UPDATED 订阅兜底
            try { injectReplacedContentBox(); }
            catch (e) { console.error('[ACU] 被替换正文容器注入失败(不影响面板):', e); }

            bindEvents(tables);
            if (globalScrollTop > 0) {
                $('.acu-panel-content').scrollTop(globalScrollTop);
            }
            if (isEditingOrder) initSortable();
        } catch(e) { console.error("UI Render Error:", e); }
    };

    
    const renderDashboard = (tables, isEmbedded = false) => {
        const config = getConfig();
        const dashConfig = getDashConfig() || {};

        const defaults = {
            'slot_1_1': {isEmpty:true}, 'slot_1_2': {isEmpty:true}, 
            'slot_2_1': {isEmpty:true}, 'slot_2_2': {isEmpty:true}, 
            'slot_3_1': {isEmpty:true}, 'slot_3_2': {isEmpty:true}, 
            'slot_4_1': {isEmpty:true}, 'slot_4_2': {isEmpty:true}, 
            'slot_5_1': {isEmpty:true}, 'slot_5_2': {isEmpty:true}, 
            'slot_6_1': {isEmpty:true}, 'slot_6_2': {isEmpty:true}
        };

        const getSlotCfg = (id) => {
            const cfg = { ...defaults[id], ...(dashConfig[id] || {}) };
            // 旧配置里可能有「没填表名」的卡槽：当作未配置，而不是显示「未找到表格:」
            if (!cfg.isEmpty && !String(cfg.text ?? '').trim()) cfg.isEmpty = true;
            return cfg;
        };
        // 表存在但没有数据行时，区分「新聊天还没填表」和「读到了空的那份数据库」
        const emptyMismatch = getEmptyReadMismatch();
        const renderSlotMissing = (keyword, table) => {
            const text = !table ? `未找到表格：${escapeHtml(keyword)}`
                : emptyMismatch ? `「${escapeHtml(keyword)}」读到的是空表，请到 设置 → 表格管理 查看读取诊断`
                : `「${escapeHtml(keyword)}」暂无数据`;
            return `<div style="padding:15px; color:var(--acu-text-sub); font-size:12px; text-align:center; line-height:1.6;">${text}</div>`;
        };

        const findKey = (keyword, exact = false) => {
            if (!keyword) return null;
            // 先找同名表：卡槽里存的多是设置里选的完整表名，只做包含匹配的话
            // 「任务表」会先命中排在前面的「主线任务表」
            const keys = Object.keys(tables);
            if (keys.includes(keyword)) return keyword;
            return exact ? undefined : keys.find(k => k.includes(keyword));
        };

        let _cfgChanged = false;
        const _autoSetup = [
            { id: 'slot_2_1', kw: '主角信息', rule: 'kv' },
            { id: 'slot_3_1', kw: '全局数据', rule: 'kv' },
            { id: 'slot_4_1', kw: '重要角色', rule: 'capsule', col: 1 },
            { id: 'slot_5_1', kw: '背包', rule: 'capsule', col: 1 },
            { id: 'slot_5_2', kw: '技能', rule: 'capsule', col: 1 },
            { id: 'slot_6_1', kw: '任务', rule: 'capsule', col: 1, capCols: 2 },
            { id: 'slot_6_2', kw: '地点', rule: 'capsule', col: 1, capCols: 2 }
        ];
        _autoSetup.forEach(s => {
            if (!dashConfig[s.id]) {
                const k = findKey(s.kw);
                if (k && tables[k]) {
                    const t = tables[k];
                    const entry = { isEmpty: false, title: (k.endsWith('表') ? k.slice(0, -1) : k), text: k, rule: s.rule };
                    let valid = false;
                    if (s.rule === 'kv') {
                        // 不绑定具体卡片名：跟随第一行，换聊天或第一行改名后仍然有效
                        if (s.cols) entry.showCols = s.cols;
                        valid = true;
                    } else if (s.rule === 'capsule') {
                        entry.capCol = s.col;
                        if (s.capCols) entry.capCols = s.capCols;
                        valid = true;
                    }
                    if (valid) { dashConfig[s.id] = entry; _cfgChanged = true; }
                }
            }
        });
        if (_cfgChanged) saveDashConfig(dashConfig);

        const renderFirstRowAllCols = (slotId) => {
            const cfg = getSlotCfg(slotId);
            const keyword = cfg.text;
            const key = findKey(keyword);
            const table = key ? tables[key] : null;

            if (!table || !table.rows || table.rows.length === 0) return renderSlotMissing(keyword, table);

            const headers = table.headers || [];
            let targetRow = table.rows[0];

            if (cfg.card) {
                const found = table.rows.find(r => r[1] === cfg.card);
                if (found) targetRow = found;
            }

            let itemsHtml = '';
            const colsToShow = (cfg.showCols && cfg.showCols.length > 0) ? cfg.showCols.map(Number) : null;

            padRowToHeaders(targetRow, headers.length).forEach((cell, idx) => {
                if (idx === 0) return; 
                if (colsToShow && !colsToShow.includes(idx)) return;

                const label = headers[idx] || `列${idx}`;
                if (cell !== undefined && cell !== null && String(cell).trim() !== '') {
                    itemsHtml += `
                        <div class="acu-dash-stat-row" style="display:flex; justify-content:flex-start; align-items:center; padding:8px 10px; background:var(--acu-btn-bg); border-radius:8px; border:1px solid transparent; width:100%; box-sizing:border-box;">
                            <span class="acu-dash-stat-label" style="color:var(--acu-title-color); font-size:1em; margin-right:8px; white-space:normal; overflow-wrap:break-word; flex-shrink:0; width:90px;">${escapeHtml(label)}</span>
                            <span class="acu-dash-stat-val" style="color:var(--acu-text-main); font-weight:bold; font-size:1em; white-space:pre-wrap; word-break:break-word; text-align:left;">${escapeHtml(cell)}</span>
                        </div>
                    `;
                }
            });

            return `<div class="acu-dash-char-info" style="display:flex; flex-direction:column; gap:8px; overflow-y: auto; height: 100%; padding-right: 4px;">${itemsHtml}</div>`;
        };

        const renderSecondColCapsules = (slotId) => {
            const cfg = getSlotCfg(slotId);
            const keyword = cfg.text;
            const key = findKey(keyword);
            const table = key ? tables[key] : null;

            if (!table || !table.rows || table.rows.length === 0) return renderSlotMissing(keyword, table);

            const targetColIdx = (cfg.capCol !== undefined && cfg.capCol !== null) ? parseInt(cfg.capCol) : 1;
            const capCols = cfg.capCols || 0;

            let gridStyleOverride = '';
            if (capCols > 0) {
                gridStyleOverride = `grid-template-columns: repeat(${capCols}, 1fr) !important;`;
            }

            let iconHtml = '';
            if (capCols === 2) {
                const iconClass = getIconForTableName(key);
                iconHtml = `<i class="fa-solid ${iconClass}" style="margin-right:6px; opacity:0.7; font-size:0.9em;"></i>`;
            }

            // 胶囊槽位不分页会成为最大的渲染成本：任务/地点这类表会无界增长，
            // 实测 500 行 × 5 个默认槽位 = 929KB HTML，而嵌入式仪表盘创建时恒为
            // 折叠态（height:0/opacity:0），这些 DOM 用户根本看不到却每次渲染都重建。
            // 这里封顶：只渲染前 CAPSULE_RENDER_CAP 条，超出用一个提示条代替。
            const CAPSULE_RENDER_CAP = 60;
            let itemsHtml = '';
            let shown = 0, skipped = 0;
            for (let rIdx = 0; rIdx < table.rows.length; rIdx++) {
                const row = table.rows[rIdx];
                const val = (row && row[targetColIdx] !== undefined) ? row[targetColIdx] : '';
                if (!val || String(val).trim() === '') continue;
                if (shown >= CAPSULE_RENDER_CAP) { skipped++; continue; }
                shown++;
                const flexStyle = capCols === 2 ? 'display:flex; align-items:center; justify-content:center;' : '';
                itemsHtml += `<div class="acu-dash-npc-item acu-dash-interactive" data-tname="${escapeHtml(key)}" data-row="${rIdx}" data-col="${targetColIdx}" style="cursor:pointer; padding:10px 10px; background:var(--acu-table-head); border-radius:8px; border:1px solid transparent; font-size:0.9em; font-weight:500; transition:all 0.2s; ${flexStyle}">${iconHtml}${escapeHtml(val)}</div>`;
            }
            if (skipped > 0) {
                itemsHtml += `<div style="padding:8px 10px; color:var(--acu-text-sub); font-size:11px; text-align:center; grid-column:1/-1;">仅显示前 ${CAPSULE_RENDER_CAP} 条，另有 ${skipped} 条请到表格页查看</div>`;
            }

            const customStyle = 'height: 100%; ' + gridStyleOverride + (window.innerWidth <= 768 ? 'max-height: 200px;' : '');

            return `<div class="acu-dash-npc-grid acu-no-scrollbar" style="${customStyle}">${itemsHtml}</div>`;
        };

        const renderSlotContent = (slotId) => {
            const cfg = getSlotCfg(slotId);
            if (cfg.isEmpty) {
                return `<div style="width:100%; height:100%; min-height:120px; display:flex; flex-direction:column; align-items:center; justify-content:center; opacity:0.6;">
                    <button class="acu-slot-setting-btn" data-slot="${slotId}" style="width:40px; height:40px; border-radius:50%; background:transparent; color:var(--acu-text-sub); border:2px dashed var(--acu-text-sub); cursor:pointer; display:flex; align-items:center; justify-content:center; font-size:16px; transition:all 0.2s;">
                        <i class="fa-solid fa-plus"></i>
                    </button>
                    <div style="margin-top:8px; font-size:12px; color:var(--acu-text-sub);">点击配置</div>
                </div>`;
            }
            if (cfg.rule === 'kv') return renderFirstRowAllCols(slotId);
            return renderSecondColCapsules(slotId);
        };

        const getSlotTitle = (slotId) => {
            const cfg = getSlotCfg(slotId);
            return cfg.isEmpty ? '未配置' : cfg.title;
        };

        const renderSlotWrapper = (slotId, contentHtml) => {
             const cfg = getSlotCfg(slotId);
             if (cfg.isEmpty) {
                 return `<div class="acu-dash-card" style="position:relative; border: 2px dashed var(--acu-border); background: rgba(0,0,0,0.02); box-shadow:none;">
                    ${contentHtml}
                 </div>`;
             }
             const editBtn = isDashEditing ? 
                `<button class="acu-slot-setting-btn" data-slot="${slotId}" style="position:absolute; top:8px; right:8px; z-index:10; width:24px; height:24px; border-radius:50%; background:var(--acu-btn-active-bg); color:#fff; border:none; cursor:pointer; display:flex; align-items:center; justify-content:center; box-shadow:0 2px 5px rgba(0,0,0,0.2);"><i class="fa-solid fa-cog" style="font-size:12px;"></i></button>` : '';

             return `
                <div class="acu-dash-card" style="position:relative; width:100%; box-sizing:border-box; flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden;">
                    ${editBtn}
                    <div class="acu-dash-title">${escapeHtml(cfg.title || '未命名')}</div>
                    ${contentHtml}
                </div>
             `;
        };

        const getTabEditBtn = (sid) => isDashEditing ? 
             `<button class="acu-slot-setting-btn" data-slot="${sid}" style="margin-left:5px; width:20px; height:20px; border-radius:50%; background:var(--acu-btn-active-bg); color:#fff; border:none; cursor:pointer; display:inline-flex; align-items:center; justify-content:center;"><i class="fa-solid fa-cog" style="font-size:10px;"></i></button>` : '';

        const render3In1Group = (groupId, slotIds, minHeight, isAutoHeight) => {
            let visibleIds = slotIds.filter(id => !getSlotCfg(id).isEmpty);
            if (isDashEditing) visibleIds = slotIds; 

            if (visibleIds.length === 0) return '';

            let header = '<div class="acu-tab-header">';
            let body = '<div class="acu-tab-content-container" style="flex:1;">';

            visibleIds.forEach((sid, i) => {
                const active = i === 0 ? 'active' : '';
                const title = getSlotTitle(sid);
                const tabId = `${groupId}-${sid}`;
                header += `<div class="acu-tab-btn ${active}" data-target="${tabId}">${escapeHtml(title)} ${getTabEditBtn(sid)}</div>`;
                body += `<div id="${tabId}" class="acu-tab-pane ${active}">${renderSlotContent(sid)}</div>`;
            });
            header += '</div>';
            body += '</div>';

                const flexStyle = 'flex: 1 1 auto;';

            return `<div class="acu-dash-card" style="${minHeight ? 'min-height:'+minHeight+';' : ''} width:100%; box-sizing:border-box; display:flex; flex-direction:column; padding:0; overflow:hidden; gap:0; ${flexStyle} min-height: 0;">
                <div style="padding:10px 16px 0 16px;">${header}</div>
                <div class="acu-no-scrollbar" style="padding:6px 16px 16px 16px; flex:1; overflow-y:auto;">${body}</div>
            </div>`;
        };

                const c1Ids = ['slot_1_1', 'slot_1_2', 'slot_2_1', 'slot_2_2'];
        const c2Ids = ['slot_3_1', 'slot_3_2', 'slot_4_1', 'slot_4_2'];
        const c3Ids = ['slot_5_1', 'slot_5_2', 'slot_6_1', 'slot_6_2'];

        const hasC1 = isDashEditing || c1Ids.some(id => !getSlotCfg(id).isEmpty);
        const hasC2 = isDashEditing || c2Ids.some(id => !getSlotCfg(id).isEmpty);
        const hasC3 = isDashEditing || c3Ids.some(id => !getSlotCfg(id).isEmpty);

        let activeCols = 0;
        if (hasC1) activeCols++;
        if (hasC2) activeCols++;
        if (hasC3) activeCols++;

        const gridStyle = activeCols > 0 ? `grid-template-columns: repeat(${activeCols}, 1fr) !important;` : 'display: flex; flex-direction: column;';

        const content = `
            <div class="acu-dash-container" style="${gridStyle}">
                ${hasC1 ? `<div class="acu-dash-col">
                    ${render3In1Group('grp_1', ['slot_1_1', 'slot_1_2'], null, true)}
                    ${render3In1Group('grp_2', ['slot_2_1', 'slot_2_2'], null, false)}
                </div>` : ''}
                ${hasC2 ? `<div class="acu-dash-col">
                    ${render3In1Group('grp_3', ['slot_3_1', 'slot_3_2'], null, true)}
                    ${render3In1Group('grp_4', ['slot_4_1', 'slot_4_2'], null, false)}
                </div>` : ''}
                ${hasC3 ? `<div class="acu-dash-col">
                    ${render3In1Group('grp_5', ['slot_5_1', 'slot_5_2'], null, true)}
                    ${render3In1Group('grp_6', ['slot_6_1', 'slot_6_2'], null, false)}
                </div>` : ''}
            </div>
        `;

        if (isEmbedded) {
            return content;
        }

        const html = `
            <div class="acu-panel-header">
                <div class="acu-panel-title">
                    <i class="fa-solid fa-tachometer-alt"></i> 仪表盘
                    ${isDashEditing ? '<span style="font-size:12px; margin-left:10px; color:var(--acu-highlight); background:var(--acu-highlight-bg); padding:2px 8px; border-radius:4px;">编辑模式</span>' : ''}
                </div>
                <div class="acu-header-actions">
                    <div class="acu-header-btn-group" style="display:flex; gap:6px; align-items:center;">
                        <button class="acu-header-btn" id="acu-btn-dash-edit" title="${isDashEditing ? '退出编辑' : '编辑仪表盘'}">
                            <i class="fa-solid ${isDashEditing ? 'fa-check' : 'fa-edit'}" style="${isDashEditing ? 'color:var(--acu-highlight)' : ''}"></i>
                        </button>
                        <button class="acu-header-btn acu-height-drag-handle" data-table="acu_tab_dashboard_home" title="按住拖动调整高度">
                            <i class="fa-solid fa-arrows-up-down"></i>
                        </button>
                        
                        <button class="acu-header-btn" id="acu-btn-close" title="关闭">
                            <i class="fa-solid fa-times"></i>
                        </button>
                    </div>
                </div>
            </div>

            <div class="acu-panel-content acu-no-scrollbar" style="overflow-y:auto; padding:0;">
                ${content}
            </div>
        `;
        return html;
    };

    // 挑一条能代表正文列几何的消息来量。
    //
    // 不能无脑取最后一条：ST 给系统小消息加 .smallSysMes，其样式把
    // `.mes_text { padding: 0 !important }`、`.mes_block { margin-right: unset !important }`，
    // 量到的「正文宽」等于整块宽，面板就会又宽出 30px —— 正是本次要修的溢出。
    // 所以优先取最后一条正常消息（非系统/非小系统），没有再退回最后一条。
    const getMeasurableMes = () => {
        const { $ } = getCore();
        const $all = $('#chat > .mes');
        if (!$all.length) return null;
        // 从末尾倒着找，命中即停 —— 不要用 .filter() 扫全部消息。
        // 原写法对每条消息调 $m.css('display')，那是 per-message getComputedStyle：
        // 1000 层聊天实测单次 1.1ms、一次渲染 5 次扫描 5.7ms，且随聊天变长线性恶化。
        // 倒序 + offsetParent 判隐藏不触发样式解析，实测同规模 0.01ms（快 100 倍以上）。
        const nodes = $all.get();
        for (let i = nodes.length - 1; i >= 0; i--) {
            const el = nodes[i];
            if (el.classList.contains('smallSysMes') || el.classList.contains('sys_mes')) continue;
            if (el.getAttribute('is_system') === 'true') continue;
            // 隐藏判定：offsetParent 为空且无 client rect（比 getComputedStyle 便宜得多）
            if (el.offsetParent === null && el.getClientRects().length === 0) continue;
            return $(el);
        }
        const $last = $all.last();
        return $last.length ? $last : null;
    };

    // 找嵌入选项/仪表盘要挂的那条消息块。
    // 之前仪表盘注入和选项注入各自内置一份一模一样的 getTargetContainer，
    // 都靠 .filter() 全表扫 + 每条消息调 .css('display')（per-message getComputedStyle）
    // 和 .find('.name_text')（子树查询）。这里提一份共享的，倒序找 + offsetParent
    // 判隐藏，不再做那两个 per-node 调用。返回 .mes_block（没有则退回 .mes）。
    const isEmbeddableAiMes = (el) => {
        if (el.getAttribute('is_user') === 'true' || el.getAttribute('is_system') === 'true') return false;
        if (el.classList.contains('sys_mes')) return false;
        const nameEl = el.querySelector('.name_text');
        if (nameEl && nameEl.textContent.trim() === 'System') return false;
        return !(el.offsetParent === null && el.getClientRects().length === 0);
    };
    const blockOfMes = ($mes) => {
        const $block = $mes.find('.mes_block');
        return $block.length ? $block : $mes;
    };
    // TT 虚拟化下 DOM 只挂着视口附近几楼 + 末楼：「DOM 里最后一条 AI 楼」可能只是视口里某个
    // 历史楼（例如末楼是用户楼、而你正往上翻）。所以按 chat[] 认定真正的最新 AI 楼，
    // 它没挂载就返回 null（不挂到错楼上），等它重新挂载时由 handleChatMutation 补挂。
    const getLatestAiMesidFromChat = () => {
        const chat = getHostChat();
        if (!chat) return undefined;
        for (let i = chat.length - 1; i >= 0; i--) {
            const m = chat[i];
            if (m && !m.is_user && !m.is_system && m.name !== 'System') return i;
        }
        return null;
    };
    const getEmbeddedTargetBlock = () => {
        const { $ } = getCore();
        if (hostHasNoChatOpen()) return null; // 首页的助手欢迎语不是楼层（见 isNoChatOpen）
        if (detectTTBounded()) {
            const mesid = getLatestAiMesidFromChat();
            if (mesid === null) return null;
            if (mesid !== undefined) {
                const $mes = $(`#chat > .mes[mesid="${mesid}"]`);
                return $mes.length && isEmbeddableAiMes($mes[0]) ? blockOfMes($mes) : null;
            }
            // 拿不到 chat[] 时退回下面的 DOM 倒序查找
        }
        const nodes = $('#chat > .mes').get();
        for (let i = nodes.length - 1; i >= 0; i--) {
            if (isEmbeddableAiMes(nodes[i])) return blockOfMes($(nodes[i]));
        }
        return null;
    };
    const mesidOfBlock = ($block) => ($block && $block.length ? $block.closest('.mes').attr('mesid') : undefined);

    // 最新楼层身份：跳过隐藏/系统楼后的最后一楼；是用户楼返回 null，拿不到 chat[] 返回 undefined。
    // 身份含 swipe_id 与 send_date：滑到新回复、或删楼后同楼号重新生成，都算「另一楼」。
    const getLatestFloorKey = () => {
        const chat = getHostChat();
        if (!chat) return undefined;
        for (let i = chat.length - 1; i >= 0; i--) {
            const m = chat[i];
            if (!m || m.is_system) continue;
            if (m.is_user) return null;
            return `${i}|${m.swipe_id ?? 0}|${m.send_date ?? ''}`;
        }
        return null;
    };

    // 选项数据变了：不在生成中 → 归属当前最新楼层（null = 最新楼不是 AI 楼，不显示）。
    // 生成中的变化只记指纹不认领：那是 DB 在滑动/删楼后重放到上一楼的数据。
    const noteOptionDataChange = (optionStr) => {
        if (optionStr === lastOptionDataCheck) return;
        lastOptionDataCheck = optionStr;
        if (!hostGenerating) optionsOwnerFloorKey = getLatestFloorKey();
    };

    const shouldShowOptions = () => {
        const latest = getLatestFloorKey();
        if (latest === undefined) return true; // 拿不到聊天数据：无从判断，保持旧行为
        return latest !== null && latest === optionsOwnerFloorKey && latest !== optionsSendSuppressedKey;
    };

    // 楼层/生成状态变了（没有表格通知也要跟上）：该藏就立刻拿掉，该显而没显就走一次常规渲染。
    const syncOptionsVisibility = () => {
        const { $ } = getCore();
        if (!$) return;
        const show = shouldShowOptions();
        // 上次渲染已经确认过「没有可显示的选项」，之后选项数据和最新楼层都没变：再重绘一遍也还是没有
        const nothingToShow = show && optionsNothingToShowKey !== null
            && optionsNothingToShowKey === `${lastOptionDataCheck}|${getLatestFloorKey()}`;
        if (isFloatMode()) {
            if (!show) { clearFloatOptions(); return; }
            if (!floatOptionsHtml && lastOptionDataCheck !== '' && !nothingToShow && !inEditingContext()) { try { renderInterface(false); } catch (_) {} }
            return;
        }
        const $opts = $('.acu-embedded-options-container');
        if (!show) {
            if ($opts.length) $opts.remove();
            return;
        }
        // 目标楼没挂载（虚拟化下翻到了别处）时无处可挂，等它挂载后由 reattachEmbedsAfterRemount 补
        if (!$opts.length && !nothingToShow && !inEditingContext() && getEmbeddedTargetBlock()) {
            try { renderInterface(false); } catch (_) {}
        }
    };

    // 酒馆界面上是不是「生成中」的样子：停止按钮亮着，或 body 带 data-generating。数据库做发送前任务
    // （剧情推进等）时也会把这两样摆出来（1.2.4 起，host-input.ts 的 beginHostGenerationUi_ACU）。
    // 页面上找不到停止按钮时返回 null = 认不出来。
    const hostShowsGenerating = () => {
        try {
            const doc = (window.parent || window).document || document;
            const stop = doc.getElementById('mes_stop');
            if (!stop) return null;
            if (doc.body && doc.body.dataset && doc.body.dataset.generating === 'true') return true;
            return getComputedStyle(stop).display !== 'none';
        } catch (_) { return null; }
    };
    // 点了发送，酒馆却没有真的去生成：输入的是斜杠命令、没连上 API、没选角色……这些情况酒馆会发
    // 「开始生成」但不发「生成结束」（script.js 的 Generate 里那几处提前 return），选项就一直藏到
    // 下一次生成结束，那时已经是新的选项了。这里在发送后隔 2 秒看一眼，连续两次（约 4 秒）楼层没变、
    // 酒馆也不是生成中的样子，就当这次没发出去，把选项放回来。认不出酒馆状态时什么都不做（保持原行为）。
    const SEND_WATCH_MS = 2000;
    const armSendWatch = () => {
        if (sendWatchTimer) { clearTimeout(sendWatchTimer); sendWatchTimer = null; }
        const key = optionsSendSuppressedKey;
        if (key === null || key === undefined) return;
        let idleTicks = 0;
        const tick = () => {
            sendWatchTimer = null;
            // 已经解除（生成结束 / 切聊天），或楼层变了（用户楼入楼了）：没有要兜的了
            if (optionsSendSuppressedKey !== key || getLatestFloorKey() !== key) return;
            const busy = hostShowsGenerating();
            if (busy === null) return;
            idleTicks = busy ? 0 : idleTicks + 1;
            if (idleTicks >= 2) {
                optionsSendSuppressedKey = null;
                hostGenerating = false;
                syncOptionsVisibility();
                return;
            }
            sendWatchTimer = setTimeout(tick, SEND_WATCH_MS);
        };
        sendWatchTimer = setTimeout(tick, SEND_WATCH_MS);
    };

    // 点发送/点选项的那一刻先藏：用户楼要等剧情推进等前置处理完才入楼，期间最新楼层还是旧 AI 楼。
    const suppressOptionsForSend = () => {
        optionsSendSuppressedKey = getLatestFloorKey();
        $('.acu-embedded-options-container').remove();
        if (isFloatMode()) clearFloatOptions();
        armSendWatch();
    };

    // 正文列内容盒 = .mes_text 去掉左右 padding 后的可视文字区。
    // 取不到（正文被 inline_media 隐藏、消息不可见等）时回退到 .mes_block 内容宽
    // 减去 --mes-right-spacing，保证仍能对齐而不是干脆放弃。
    const getMessageColumnBox = ($lastMes) => {
        const contentBox = (el) => {
            const r = el.getBoundingClientRect();
            const cs = window.getComputedStyle(el);
            const pl = parseFloat(cs.paddingLeft) || 0;
            const pr = parseFloat(cs.paddingRight) || 0;
            return { left: r.left + pl, width: r.width - pl - pr };
        };

        const $mesText = $lastMes.find('.mes_text').first();
        if ($mesText.length && $mesText.is(':visible')) {
            const box = contentBox($mesText[0]);
            if (box.width > 0) return { box, contentBox };
        }
        // 回退：.mes_block 内容宽 - 正文右留白。
        // 没有 .mes_block 时不要退到 .mes——那个盒子含头像，量出来会偏左偏宽，
        // 宁可放弃对齐（保持原宽度）也不要对到错的盒子上。
        const $block = $lastMes.find('.mes_block').first();
        if (!$block.length) return null;
        const box = contentBox($block[0]);
        // 右留白直接读 .mes_text 的 computed padding-right：CSSOM 给的是已换算好的
        // 绝对 px，display:none 的元素同样能读到，所以不必解析 --mes-right-spacing
        // 的原始 token（'2em' 之类 parseFloat 会读错），也不用往 DOM 里塞探针。
        let spacing = 30; // 兜底用 ST 根变量默认值，别用 0——那等于没修
        if ($mesText.length) {
            const px = parseFloat(window.getComputedStyle($mesText[0]).paddingRight);
            if (px >= 0) spacing = px;
        }
        box.width -= spacing;
        return box.width > 0 ? { box, contentBox } : null;
    };

    // 把一个注入到消息里的面板对齐到正文列。
    //
    // 关键点：.mes_text 有 padding-right: var(--mes-right-spacing)（ST 默认 30px），
    // 所以 outerWidth() 含这段留白，恰好等于 .mes_block 的内容宽 —— 也就是面板
    // 作为块级子元素本来就有的宽度。早前版本用 outerWidth() 赋值是空操作，面板始终右溢。
    // 这里一律取「内容宽」，并用 margin-left 补上面板父容器与正文列的左缘差
    // （挂 .mes_block 时为 0；bottom 模式挂 #chat 时为头像+间距，约 70px）。
    //
    // 注意：选项容器的样式表规则带 !important（见 .acu-embedded-options-container），
    // 普通内联样式压不过它，必须用 setProperty 的 important 优先级写入。
    // inset：两侧各内缩多少 px。嵌入式仪表盘/选项是主面板的附属块，
    // 与主面板齐宽会显得呆板，内缩一点做出层次。
    // 只负责「量」，不写样式：读写必须分离，否则前一个面板的写会让后一个面板的
    // 读触发强制同步重排。实测 1000 层聊天下交错读写 3 次 ≈ 11.8ms，
    // 批量读再批量写 1 次 ≈ 3.4ms。
    const planPanelAlignment = ($panel, column, inset = 0) => {
        if (!$panel || !$panel.length || !column) return null;
        const { box, contentBox } = column;
        try {
            const el = $panel[0];
            const parentEl = el && el.parentElement;
            if (!parentEl) return null;
            const parent = contentBox(parentEl);
            // 窄屏别硬缩：内缩后至少留 240px 可用宽。
            // 注意是「夹住」不是「归零」——早前写成不够就 pad=0，会在列宽 260px 处
            // 突跳 19.5px，而且更宽的列反而得到更窄的面板（非单调）。实测该阈值
            // 正好落在 375px 和 390px 两种常见手机之间，拖窗宽跨过去会看到面板抽动。
            const pad = inset > 0
                ? Math.max(0, Math.min(inset, Math.floor((box.width - 240) / 2)))
                : 0;
            return {
                el,
                width: (box.width - pad * 2) + 'px',
                marginLeft: (box.left - parent.left + pad) + 'px',
            };
        } catch (e) {
            console.debug('[ACU-UI] 正文列测量失败:', e);
            return null;
        }
    };

    const applyPanelAlignment = (plan) => {
        if (!plan) return;
        try {
            // 幂等守卫：内联值已一致时跳过写入。无脑 setProperty 会给元素挂 style 脏标记，
            // 在 TT bounded 下引发「写样式→高度变→TT 重排→再触发对齐」的测量振荡（R1）。
            const s = plan.el.style;
            if (s.getPropertyValue('width') === plan.width &&
                s.getPropertyValue('max-width') === plan.width &&
                s.getPropertyValue('margin-left') === plan.marginLeft &&
                s.getPropertyValue('margin-right') === '0') return;
            plan.el.style.setProperty('width', plan.width, 'important');
            plan.el.style.setProperty('max-width', plan.width, 'important');
            plan.el.style.setProperty('margin-left', plan.marginLeft, 'important');
            plan.el.style.setProperty('margin-right', '0', 'important');
        } catch (e) {
            // 保持原宽度，不影响功能。留一条 debug：对齐失效过去很难发现
            // （量错宽度只是视觉偏移，不报错），排查时至少有个抓手。
            console.debug('[ACU-UI] 正文列对齐失败:', e);
        }
    };

    // 三个面板都注入在同一个 .mes_block 里（wrapper / 嵌入仪表盘 / 嵌入选项），
    // 只对齐其中一个会让它们右缘参差，所以统一在这里一起对齐。
    //
    // 主面板对齐正文列满宽；嵌入的仪表盘/选项两侧各内缩一点——它们是主面板的
    // 附属块，齐宽会显得跟主面板平级、整屏一根笔直的边，缩进后层次清楚。
    // 内缩量取正文列宽的 3%，夹在 10~28px：宽屏不至于缩太多，窄屏不至于没效果。
    const EMBED_INSET_RATIO = 0.03;
    const EMBED_INSET_MIN = 10;
    const EMBED_INSET_MAX = 28;
    // 一次 renderInterface 会经 insertHtmlToPage / 仪表盘注入 / 选项注入 三条路径
    // 各调一次对齐，而最后一次就已覆盖全部三个面板 —— 前两次纯属重复测量。
    // 用 rAF 合并到同一帧只跑一次；调用方仍可随便调，不必关心谁先谁后。
    let alignRafPending = false;
    const alignWrapperToMessageColumn = () => {
        if (alignRafPending) return;
        alignRafPending = true;
        requestAnimationFrame(() => {
            alignRafPending = false;
            alignWrapperToMessageColumnNow();
        });
    };

    const alignWrapperToMessageColumnNow = () => {
        const { $ } = getCore();
        const $mes = getMeasurableMes();
        if (!$mes) return;
        const column = getMessageColumnBox($mes);
        if (!column) return;
        const inset = Math.round(Math.min(
            EMBED_INSET_MAX,
            Math.max(EMBED_INSET_MIN, column.box.width * EMBED_INSET_RATIO)
        ));
        // 主面板(.acu-wrapper)不参与正文列对齐：保持 width:100% 全宽横跨屏幕。
        // 原因（用户实测确认）：对齐到正文列后左边是角色头像、右边空白，左右天生
        // 不等长，视觉上反而显得不居中；全宽铺满底部才是平衡的。
        // 嵌入的仪表盘/选项仍是附属块，对齐正文列并两侧内缩做出层次。
        // 先全部量完再全部写，避免写-读交错触发强制重排（见 planPanelAlignment 注释）
        // 透线主题：嵌入块取「正文列内缩」与「底部栏（#chat 内容宽）」两者的中间宽度——
        // 用户实测：正文列太窄、与底部栏齐宽又太长。取不到 #chat 时退回正文列对齐。
        let embedColumn = column, embedInset = inset;
        if (TRACELINE_THEMES.includes(getConfig().theme)) {
            const chatEl = $('#chat')[0];
            if (chatEl) {
                const chatBox = column.contentBox(chatEl);
                const pad = Math.max(0, Math.min(inset, Math.floor((column.box.width - 240) / 2)));
                const narrowL = column.box.left + pad, narrowR = column.box.left + column.box.width - pad;
                const left = (narrowL + chatBox.left) / 2, right = (narrowR + chatBox.left + chatBox.width) / 2;
                if (chatBox.width > 0 && right - left > 0) {
                    embedColumn = { box: { left, width: right - left }, contentBox: column.contentBox };
                    embedInset = 0;
                }
            }
        }
        const plans = [
            planPanelAlignment($('.acu-embedded-dashboard-container'), embedColumn, embedInset),
            planPanelAlignment($('.acu-embedded-options-container'), embedColumn, embedInset),
            // 被替换正文框：与仪表盘/选项同款附属块，同列同 inset（漏了它会 width:100% 右溢）
            planPanelAlignment($('.acu-embedded-replaced-container'), embedColumn, embedInset),
            // 滚动模式主面板（acu-tt-scroll）：挂末楼 mes_block 内，与嵌入式仪表盘/选项同挂点，
            // 用同一测量对齐机制（setProperty important），inset 减 6px = 比仪表盘略长且可感知。
            // 固定模式 wrapper 挂 #form_sheld 前不参与正文列对齐（保持全宽），本选择器不命中。
            planPanelAlignment($('.acu-wrapper.acu-tt-scroll'), column, Math.max(0, inset - 6)),
        ];
        for (const p of plans) applyPanelAlignment(p);
    };

    // TT 虚拟化下 #chat 的直属子变动绝大多数是宿主在挪 spacer（每次投影提交都会重插），
    // 只有 .mes 增删才可能影响面板挂点、对齐基准和嵌入块。
    const mutationTouchesMessages = (records) => records.some((r) =>
        [...r.addedNodes, ...r.removedNodes].some((n) => n.nodeType === 1 && n.classList.contains('mes')));
    const mutationAddsMessages = (records) => records.some((r) =>
        [...r.addedNodes].some((n) => n.nodeType === 1 && n.classList.contains('mes')));

    // 虚拟化会把滚出视口的楼拆掉、滚回来时重建成新元素，且宿主此时不发任何 ST 事件，
    // 挂在旧元素里的嵌入块随之消失。这里在有楼被（重新）挂载后补挂：
    // - 被替换正文框：handler 在 upsertRepBox 内联绑定，直接重跑注入即可；
    // - 仪表盘/选项：点击事件由 bindEvents 直接绑在元素上，复制一份挂回去会是「点不动」的死块，
    //   所以走一次常规 renderInterface(false)；同一目标楼只补一次，防注入失败时反复重渲染。
    // 返回是否做了整体重渲染（是则主面板已被替换，调用方手里的旧 wrapper 引用作废）。
    const reattachEmbedsAfterRemount = () => {
        try { if (getConfig().repBoxEnabled !== false) injectReplacedContentBox(); } catch (_) {}
        const $target = getEmbeddedTargetBlock();
        if (!$target || !$target.length || $target[0] === lastEmbedReattachTarget) return false;
        const missing = (wanted, sel) => wanted && !$target.children(sel).length;
        if (missing(embedWanted.dashboard, '.acu-embedded-dashboard-container')
            || missing(!isFloatMode() && shouldShowOptions() && lastOptionDataCheck !== '', '.acu-embedded-options-container')) {
            try { renderInterface(false); } catch (_) {}
            lastEmbedReattachTarget = $target[0];
            return true;
        }
        return false;
    };

    // H-05 单例 handleChatMutation：提升至模块级，rAF 合并复用
    let chatMutationTouchedMes = false;
    let chatMutationAddedMes = false;
    const handleChatMutation = (records) => {
        // 无 records（非 MutationObserver 调用）按「楼层有变」处理，保持旧语义
        const list = Array.isArray(records) ? records : null;
        if (!list || mutationTouchesMessages(list)) chatMutationTouchedMes = true;
        if (!list || mutationAddsMessages(list)) chatMutationAddedMes = true;
        if (chatObsRafPending) return;
        chatObsRafPending = true;
        requestAnimationFrame(() => {
            chatObsRafPending = false;
            const touchedMes = chatMutationTouchedMes;
            const addedMes = chatMutationAddedMes;
            chatMutationTouchedMes = false;
            chatMutationAddedMes = false;
            const currentConfig = getConfig();
            const $chatNode = $('#chat');
            const $wrapper = $('.acu-wrapper');
            if (!$chatNode.length) return;
            if (!$wrapper.length) { try { renderInterface(true); } catch (_) {} return; }
            // TT 适配（仅虚拟化开启时生效）：fixed=输入框上方常驻；scroll 落入下方 message/bottom 常规分支
            const isTTBoundedM = detectTTBounded();
            // 虚拟化下 spacer-only 的变动直接跳过：每次投影提交都会重插 spacer，没必要每次都强制重排测量一遍
            if (isTTBoundedM && !touchedMes) return;
            // 重渲染已按当前配置重新挂好主面板，继续往下会拿已脱离文档的旧 wrapper 再插一份
            if (isTTBoundedM && addedMes && reattachEmbedsAfterRemount()) return;
            // 悬浮球模式：主面板固定挂在 body，不跟着楼层挪；只需重新对齐嵌入块
            if (isFloatMode(currentConfig)) {
                if ($wrapper[0].parentNode !== document.body) $('body').append($wrapper);
                alignWrapperToMessageColumnNow();
                return;
            }
            if (isTTBoundedM && (currentConfig.ttPanelMode || 'fixed') === 'fixed') {
                // 固定模式：优先保持 wrapper 在 #form_sheld/#send_form 前，彻底脱离 #chat 虚拟化；找不到表单时回退
                const $formAnchorChk = $('#form_sheld, #send_form').first();
                if ($formAnchorChk.length) {
                    if ($wrapper[0].nextSibling !== $formAnchorChk[0]) $formAnchorChk.before($wrapper);
                    alignWrapperToMessageColumnNow();
                    return;
                }
                // 回退：无表单时改挂 #sheld，避免 unknown direct child fault
                const $sheld = $('#sheld');
                const $target = $sheld.length ? $sheld : $chatNode.parent();
                if ($target.length && $wrapper.parent()[0] !== $target[0]) $target.append($wrapper);
                alignWrapperToMessageColumnNow();
                return;
            }
            if (currentConfig.frontendPosition === 'message') {
                const $lastMes = $chatNode.children('.mes').last();
                if ($lastMes.length) {
                    const $targetBlock = $lastMes.find('.mes_block').length ? $lastMes.find('.mes_block') : $lastMes;
                    if (!$targetBlock.find('.acu-wrapper').length) {
                        $targetBlock.append($wrapper);
                    } else if ($targetBlock.children().last()[0] !== $wrapper[0]) {
                        $targetBlock.append($wrapper);
                    }
                    alignWrapperToMessageColumnNow();
                }
            } else if (isTTBoundedM) {
                // 滚动 + bottom（虚拟化开启）：挂末楼 mes_block 内，避免 #chat 直属触发 Bounded fault（与 JS-Slash-Runner 的 message-runtime 隔离）
                const $lastMesSc = $chatNode.children('.mes').last();
                if ($lastMesSc.length) {
                    const $tbSc = $lastMesSc.find('.mes_block').length ? $lastMesSc.find('.mes_block') : $lastMesSc;
                    if (!$tbSc.find('.acu-wrapper').length) $tbSc.append($wrapper);
                    else if ($tbSc.children().last()[0] !== $wrapper[0]) $tbSc.append($wrapper);
                }
                alignWrapperToMessageColumnNow();
            } else {
                // 原生 bottom（无虚拟化）：恢复原 #chat 末尾随聊挂载逻辑（原生位置样式）
                const children = $chatNode.children();
                const lastChild = children.last()[0];
                if (lastChild && lastChild !== $wrapper[0]) {
                    if ($(lastChild).hasClass('mes') || $(lastChild).hasClass('message-body')) {
                        $chatNode.append($wrapper);
                    }
                }
                alignWrapperToMessageColumnNow();
            }
        });
    };
    // H-05 单例初始化：三重监听仅首次创建，后续仅更新观察目标
    const ensureChatObservers = ($chat) => {
        if (chatObserversReady) {
            // 仅更新观察目标，避免每帧 disconnect/new
            if ($chat && $chat.length && $chat[0] !== lastObservedChatEl) {
                try { if (observer) observer.disconnect(); } catch (_) {}
                try { observer.observe($chat[0], { childList: true }); lastObservedChatEl = $chat[0]; } catch (_) {}
                try { if (columnResizeObserver) { columnResizeObserver.disconnect(); columnResizeObserver.observe($chat[0]); } } catch (_) {}
            }
            return;
        }
        observer = new MutationObserver(handleChatMutation);
        $(window).off('resize.acu_align').on('resize.acu_align', () => {
            if (chatResizeRafPending) return;
            chatResizeRafPending = true;
            requestAnimationFrame(() => {
                chatResizeRafPending = false;
                alignWrapperToMessageColumnNow();
            });
        });
        if (typeof ResizeObserver !== 'undefined') {
            columnResizeObserver = new ResizeObserver(() => {
                if (chatRoRafPending) return;
                chatRoRafPending = true;
                requestAnimationFrame(() => {
                    chatRoRafPending = false;
                    alignWrapperToMessageColumnNow();
                });
            });
        }
        chatObserversReady = true;
        // TT 增量：订阅 api.layout 视口/IME 变化，补充 safeInsets；ST 无该 API 时短路
        try {
            const layoutApi = (typeof window !== 'undefined' && window.__TAURITAVERN__?.api?.layout);
            if (layoutApi && typeof layoutApi.subscribe === 'function' && !ensureChatObservers._ttLayoutSub) {
                ensureChatObservers._ttLayoutSub = true;
                layoutApi.subscribe(() => { try { alignWrapperToMessageColumnNow(); } catch (_) {} }).catch(() => {});
            }
        } catch (_) {}
        if ($chat && $chat.length) {
            try { observer.observe($chat[0], { childList: true }); lastObservedChatEl = $chat[0]; } catch (_) {}
            if (columnResizeObserver) { try { columnResizeObserver.observe($chat[0]); } catch (_) {} }
        }
    };

    // ───────── 悬浮球形态（V17.8.1）─────────
    // 用户设想：消息下面不再显示前端的任何东西（底部栏、嵌入式仪表盘、行动选项），全部收进一个可拖动的小球。
    // 点主球 → 竖排展开「仪表盘 / 表格 / 行动选项」小球；点小球弹出对应窗口（小球随即收起，主球变成 ×）：
    //   仪表盘、表格 → 主面板（导航栏 + 表格面板；仪表盘按「导航悬浮窗」方式显示在面板里）
    //   行动选项     → 独立的选项窗口 #acu-float-options
    // 点主球（×）、点外面、点导航栏的收起按钮都收回球里。窗口/展开状态只存内存；球的位置存 STORAGE_KEY_FLOAT_BALL_POS。
    // 被替换正文框跟具体楼层绑定，仍留在消息里。
    // 事件一律用原生监听、只绑在球/小球菜单/选项窗口和 window 上——不要往 .mes 的上层元素绑 jQuery 处理器（见交接文档 5a）。
    const FLOAT_BALL_SIZE = 46;
    const FLOAT_SUB_SIZE = 40;
    const FLOAT_BALL_MARGIN = 8;
    let floatExpanded = false;   // 小球是否展开
    let floatView = null;        // 当前打开的窗口：null | 'dash' | 'table' | 'options'
    let floatOptionsHtml = '';   // 最近一次渲染出的选项按钮；空 = 没有可显示的选项，不出现选项小球
    let floatResizeBound = false;
    let floatResizeRaf = false;
    const isFloatMode = (config) => (config || getConfig()).floatBall === true;
    const isFloatPanelView = () => floatView === 'dash' || floatView === 'table';

    const loadFloatBallPos = () => {
        try {
            const v = JSON.parse(localStorage.getItem(STORAGE_KEY_FLOAT_BALL_POS));
            if (v && (v.side === 'left' || v.side === 'right') && typeof v.y === 'number' && isFinite(v.y)) return v;
        } catch (_) {}
        return { side: 'right', y: 0.35 };
    };
    const saveFloatBallPos = (pos) => { try { localStorage.setItem(STORAGE_KEY_FLOAT_BALL_POS, JSON.stringify(pos)); } catch (_) {} };

    // 把「离屏幕底边多少像素」换算成 position:fixed 元素的 CSS bottom 值（V17.8.3）。
    // 酒馆给 html 加了 transform: translateZ(0)，手机布局下又把 body 设成 position:fixed，
    // 于是 html 高度为 0、却成了所有 fixed 元素的包含块：bottom 是从屏幕顶端（y=0）往上算的，
    // 写 bottom:48px 的窗口整个跑到屏幕上方看不见（反馈「点了表格小球什么都没出来」）。
    // 用一个零尺寸的 fixed 探针量出包含块底边的实际位置，再按差值修正；桌面布局下差值是 0。
    const toFixedBottom = (fromViewportBottom) => {
        let cbBottom = window.innerHeight;
        try {
            const probe = document.createElement('div');
            probe.style.cssText = 'position:fixed;left:0;bottom:0;width:0;height:0;visibility:hidden;pointer-events:none;';
            document.body.appendChild(probe);
            cbBottom = probe.getBoundingClientRect().bottom;
            probe.remove();
        } catch (_) {}
        return Math.round(fromViewportBottom + cbBottom - window.innerHeight);
    };

    // 小球列跟着主球：主球在屏幕下半部分就往上展开，否则往下；文字标签放在靠屏幕中间的一侧
    const layoutFloatMenu = () => {
        const ball = document.getElementById('acu-float-ball');
        const menu = document.getElementById('acu-float-menu');
        if (!ball || !menu) return;
        const w = window.innerWidth, h = window.innerHeight;
        const left = parseFloat(ball.style.left) || 0, top = parseFloat(ball.style.top) || 0;
        const up = top + FLOAT_BALL_SIZE / 2 > h / 2;
        menu.classList.toggle('acu-float-up', up);
        menu.classList.toggle('acu-float-side-left', left + FLOAT_BALL_SIZE / 2 < w / 2);
        menu.style.left = Math.round(left + (FLOAT_BALL_SIZE - FLOAT_SUB_SIZE) / 2) + 'px';
        if (up) { menu.style.top = 'auto'; menu.style.bottom = toFixedBottom(h - top + 10) + 'px'; }
        else { menu.style.bottom = 'auto'; menu.style.top = Math.round(top + FLOAT_BALL_SIZE + 10) + 'px'; }
    };

    // 球贴左/右边，纵向按比例；视口变化（转屏、键盘弹出）后重新夹回可见范围
    const placeFloatBall = (ball, pos) => {
        if (!ball) return;
        const w = window.innerWidth, h = window.innerHeight;
        const maxTop = Math.max(FLOAT_BALL_MARGIN, h - FLOAT_BALL_SIZE - FLOAT_BALL_MARGIN);
        const top = Math.min(maxTop, Math.max(FLOAT_BALL_MARGIN, Math.round(pos.y * h - FLOAT_BALL_SIZE / 2)));
        const left = pos.side === 'left' ? FLOAT_BALL_MARGIN : Math.max(FLOAT_BALL_MARGIN, w - FLOAT_BALL_SIZE - FLOAT_BALL_MARGIN);
        ball.style.left = left + 'px';
        ball.style.top = top + 'px';
        layoutFloatMenu();
    };

    // 窗口跟随酒馆的聊天列（#sheld）左右边，底边落在输入框上沿上方；
    // 表格面板从导航栏上方弹出，最大高度不超过导航栏到屏幕顶端的距离。
    const positionFloatWindow = () => {
        const targets = document.querySelectorAll('.acu-wrapper.acu-float-mode, #acu-float-options');
        if (!targets.length) return;
        const w = window.innerWidth, h = window.innerHeight;
        let left = FLOAT_BALL_MARGIN, width = w - FLOAT_BALL_MARGIN * 2;
        const sheld = document.getElementById('sheld');
        const sr = sheld ? sheld.getBoundingClientRect() : null;
        if (sr && sr.width >= 240) {
            left = Math.max(FLOAT_BALL_MARGIN, sr.left + 6);
            width = Math.min(w - FLOAT_BALL_MARGIN * 2, sr.width - 12);
        }
        let bottom = 12;
        const form = document.getElementById('send_form') || document.getElementById('form_sheld');
        const fr = form ? form.getBoundingClientRect() : null;
        if (fr && fr.height > 0 && fr.top > 0 && fr.top < h) bottom = Math.max(FLOAT_BALL_MARGIN, Math.round(h - fr.top + 8));
        const cssBottom = toFixedBottom(bottom);
        targets.forEach((el) => {
            el.style.setProperty('--acu-float-left', Math.round(left) + 'px');
            el.style.setProperty('--acu-float-width', Math.round(width) + 'px');
            el.style.setProperty('--acu-float-bottom', cssBottom + 'px');
            const nav = el.querySelector('.acu-nav-container');
            const navH = nav ? nav.offsetHeight + 8 : 0;
            el.style.setProperty('--acu-float-panel-max', Math.max(160, h - bottom - navH - 12) + 'px');
        });
    };

    const floatSubItems = (config) => {
        const items = [];
        if (config.showDashboard !== false) items.push({ view: 'dash', icon: 'fa-tachometer-alt', label: '仪表盘' });
        items.push({ view: 'table', icon: 'fa-table-cells', label: '表格' });
        if (floatOptionsHtml) items.push({ view: 'options', icon: 'fa-list-check', label: '行动选项' });
        return items;
    };

    const renderFloatMenu = (config) => {
        let menu = document.getElementById('acu-float-menu');
        if (!menu) {
            menu = document.createElement('div');
            menu.id = 'acu-float-menu';
            document.body.appendChild(menu);
            menu.addEventListener('click', (e) => {
                e.stopPropagation();
                const item = e.target.closest ? e.target.closest('.acu-float-sub') : null;
                if (item) openFloatView(item.getAttribute('data-view'));
            });
        }
        const sideLeft = menu.classList.contains('acu-float-side-left');
        const up = menu.classList.contains('acu-float-up');
        menu.className = `acu-float-menu acu-theme-${config.theme}${floatExpanded ? ' acu-float-open' : ''}${sideLeft ? ' acu-float-side-left' : ''}${up ? ' acu-float-up' : ''}`;
        const html = floatSubItems(config).map((it) =>
            `<div class="acu-float-sub" data-view="${it.view}" role="button" title="${it.label}"><span class="acu-float-sub-label">${it.label}</span><span class="acu-float-sub-btn"><i class="fa-solid ${it.icon}"></i></span></div>`
        ).join('');
        // 内容没变就不重写：重写会让展开着的小球重放弹出动画
        if (menu.getAttribute('data-html') !== html) { menu.innerHTML = html; menu.setAttribute('data-html', html); }
        layoutFloatMenu();
    };

    // 把内存里的状态（展开/打开哪个窗口）同步到页面上
    const applyFloatState = () => {
        const { $ } = getCore();
        if (!$) return;
        const config = getConfig();
        if (floatView === 'options' && !floatOptionsHtml) floatView = null;
        const $fw = $('.acu-wrapper.acu-float-mode');
        // 从收起变成打开时恢复弹出动画（重渲染时为了不重放动画加的 acu-no-anim 要去掉）
        if (isFloatPanelView() && !$fw.hasClass('acu-float-open')) $fw.removeClass('acu-no-anim');
        $fw.toggleClass('acu-float-open', isFloatPanelView());
        $('#acu-float-options').toggleClass('acu-float-open', floatView === 'options');
        const ball = document.getElementById('acu-float-ball');
        if (ball) {
            const busy = floatExpanded || !!floatView;
            // 拖动中刷新（填表通知等）要保留 dragging，否则拖到一半恢复动画过渡、跟手变卡
            const dragging = ball.classList.contains('dragging');
            ball.className = `acu-float-ball acu-theme-${config.theme}${busy ? ' active' : ''}${floatOptionsHtml && !busy ? ' acu-float-has-dot' : ''}${dragging ? ' dragging' : ''}`;
            ball.title = busy ? '收起' : (floatOptionsHtml ? '数据库前端（有新的行动选项）' : '数据库前端');
            ball.innerHTML = `<i class="fa-solid ${busy ? 'fa-xmark' : 'fa-table-list'}"></i>`;
            // className / title 刚被重写：把漏填提醒画回主球
            applyOverdueHint();
        }
        renderFloatMenu(config);
        if (floatView) { positionFloatWindow(); requestAnimationFrame(positionFloatWindow); }
    };

    const closeFloat = () => {
        floatView = null;
        floatExpanded = false;
        applyFloatState();
    };

    // 主球：有窗口开着或小球展开着 → 全部收起；否则展开小球
    const toggleFloatMain = () => {
        if (isEditingOrder) return;
        if (floatView || floatExpanded) { closeFloat(); return; }
        floatExpanded = true;
        applyFloatState();
    };

    const openFloatView = (view) => {
        if (isEditingOrder) return;
        floatExpanded = false;
        floatView = view;
        if (isFloatPanelView()) {
            // 仪表盘小球 = 打开面板并切到仪表盘页；表格小球 = 打开面板，停在上次看的表（上次是仪表盘则只显示导航栏）
            const active = getActiveTabState();
            if (view === 'dash' && active !== TAB_DASHBOARD) { saveActiveTabState(TAB_DASHBOARD); renderInterface(false); return; }
            if (view === 'table' && active === TAB_DASHBOARD) { saveActiveTabState(null); renderInterface(false); return; }
        }
        applyFloatState();
    };

    // 行动选项窗口：按钮沿用 .acu-opt-btn，点击事件由 bindEvents 统一绑定
    const updateFloatOptions = (html, config, cssVars) => {
        floatOptionsHtml = html || '';
        let win = document.getElementById('acu-float-options');
        if (!floatOptionsHtml) { if (win) win.remove(); return; }
        if (!win) {
            win = document.createElement('div');
            win.id = 'acu-float-options';
            document.body.appendChild(win);
            win.addEventListener('click', (e) => { e.stopPropagation(); });
        }
        win.className = `acu-float-window acu-theme-${config.theme}${floatView === 'options' ? ' acu-float-open' : ''}`;
        win.setAttribute('style', cssVars);
        // 选项没变就不重写；变了也保留滚动位置（每次填表通知都会重渲染）
        if (win.getAttribute('data-html') !== floatOptionsHtml) {
            const oldPanel = win.querySelector('.acu-option-panel');
            const top = oldPanel ? oldPanel.scrollTop : 0;
            win.innerHTML = `<div class="acu-option-panel"><div class="acu-opt-header">行动选项</div>${floatOptionsHtml}</div>`;
            win.setAttribute('data-html', floatOptionsHtml);
            const panel = win.querySelector('.acu-option-panel');
            if (panel && top) panel.scrollTop = top;
        }
    };

    const clearFloatOptions = () => {
        if (!floatOptionsHtml && !document.getElementById('acu-float-options')) return;
        floatOptionsHtml = '';
        const win = document.getElementById('acu-float-options');
        if (win) win.remove();
        if (floatView === 'options') floatView = null;
        applyFloatState();
    };

    const removeFloatBall = () => {
        ['acu-float-ball', 'acu-float-menu', 'acu-float-options'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.remove();
        });
        floatExpanded = false;
        floatView = null;
        floatOptionsHtml = '';
    };

    // 拖动：按下后移动超过 5px 才算拖动（否则算点击）；松手吸附到最近的左/右边并记住位置
    const bindFloatBallDrag = (ball) => {
        let start = null, dragging = false;
        ball.addEventListener('pointerdown', (e) => {
            if (e.button != null && e.button !== 0) return;
            start = { x: e.clientX, y: e.clientY, left: parseFloat(ball.style.left) || 0, top: parseFloat(ball.style.top) || 0, id: e.pointerId };
            dragging = false;
            try { ball.setPointerCapture(e.pointerId); } catch (_) {}
        });
        ball.addEventListener('pointermove', (e) => {
            if (!start || e.pointerId !== start.id) return;
            const dx = e.clientX - start.x, dy = e.clientY - start.y;
            if (!dragging && Math.hypot(dx, dy) < 5) return;
            dragging = true;
            ball.classList.add('dragging');
            const w = window.innerWidth, h = window.innerHeight;
            ball.style.left = Math.min(w - FLOAT_BALL_SIZE, Math.max(0, start.left + dx)) + 'px';
            ball.style.top = Math.min(h - FLOAT_BALL_SIZE, Math.max(0, start.top + dy)) + 'px';
            layoutFloatMenu();
        });
        const finish = (e, cancelled) => {
            if (!start || e.pointerId !== start.id) return;
            try { ball.releasePointerCapture(e.pointerId); } catch (_) {}
            const wasDragging = dragging;
            start = null; dragging = false;
            ball.classList.remove('dragging');
            if (wasDragging) {
                const cx = (parseFloat(ball.style.left) || 0) + FLOAT_BALL_SIZE / 2;
                const cy = (parseFloat(ball.style.top) || 0) + FLOAT_BALL_SIZE / 2;
                const pos = { side: cx < window.innerWidth / 2 ? 'left' : 'right', y: Math.min(1, Math.max(0, cy / window.innerHeight)) };
                saveFloatBallPos(pos);
                placeFloatBall(ball, pos);
            } else if (!cancelled) {
                toggleFloatMain();
            }
        };
        ball.addEventListener('pointerup', (e) => finish(e, false));
        ball.addEventListener('pointercancel', (e) => finish(e, true));
        // 点击事件不要冒泡到 document：那里的「点外面收起」会把刚打开的东西又关掉
        ball.addEventListener('click', (e) => { e.stopPropagation(); });
    };

    const ensureFloatBall = () => {
        let ball = document.getElementById('acu-float-ball');
        if (!ball) {
            ball = document.createElement('div');
            ball.id = 'acu-float-ball';
            ball.setAttribute('role', 'button');
            document.body.appendChild(ball);
            bindFloatBallDrag(ball);
            placeFloatBall(ball, loadFloatBallPos());
        }
        if (!floatResizeBound) {
            floatResizeBound = true;
            window.addEventListener('resize', () => {
                if (floatResizeRaf) return;
                floatResizeRaf = true;
                requestAnimationFrame(() => {
                    floatResizeRaf = false;
                    const b = document.getElementById('acu-float-ball');
                    if (b) placeFloatBall(b, loadFloatBallPos());
                    if (floatView) positionFloatWindow();
                });
            });
        }
        return ball;
    };

    const insertHtmlToPage = (html) => {
        const { $ } = getCore();
        const $chat = $('#chat');
        const config = getConfig();
        $('.acu-wrapper').remove();
        const $newContent = $(html);
        // TT 适配（仅检测到聊天 DOM 虚拟化时生效，否则不给选择、走原 frontendPosition 逻辑）：
        // fixed：输入框上方常驻（#form_sheld/#send_form 前），彻底脱离 #chat 虚拟化；
        // scroll：参照仪表盘/选项随聊天滚动（挂末楼 mes_block，不进 #chat 直属避免 Bounded fault）。
        const isTTBounded = detectTTBounded();
        // 归一化：残留非法值一律回退 fixed，防止穿透到原生 bottom 分支直挂 #chat 触发 bounded fault
        const ttMode = isTTBounded ? (['fixed', 'scroll'].includes(config.ttPanelMode) ? config.ttPanelMode : 'fixed') : '';
        if (isFloatMode(config)) {
            // 悬浮球模式：挂 body（不进 #chat，也就不受 TT 虚拟化和切聊天清空影响），由球控制显隐
            $('body').append($newContent);
            ensureFloatBall();
            applyFloatState();
            ensureChatObservers($chat);
            return;
        }
        removeFloatBall();
        if (ttMode === 'fixed') {
            const $formAnchor = $('#form_sheld, #send_form').first();
            if ($formAnchor.length) {
                $formAnchor.before($newContent);
                alignWrapperToMessageColumn();
            } else {
                // 回退：找不到输入框时改挂 #sheld 避免进 #chat 触发 bounded fault
                const $sheld = $('#sheld');
                if ($sheld.length) $sheld.append($newContent);
                else if ($chat.length && $chat.parent().length) $chat.parent().append($newContent);
                else $('body').append($newContent);
                alignWrapperToMessageColumn();
            }
        } else if (ttMode === 'scroll') {
            // 滚动：message/bottom 都挂末楼 mes_block（不进 #chat 直属）
            const $lastMesS = $chat.children('.mes').last();
            if ($lastMesS.length) {
                const $tbS = $lastMesS.find('.mes_block').length ? $lastMesS.find('.mes_block') : $lastMesS;
                $tbS.append($newContent);
            } else {
                // bounded 下禁止直挂 #chat（unknown direct child fault，偶发根因）：
                // 无可见楼层时钉输入框上方，待首楼出现后由归位逻辑迁入末楼
                const $formAnchorS = $('#form_sheld, #send_form').first();
                if ($formAnchorS.length) $formAnchorS.before($newContent);
                else if ($chat.length && $chat.parent().length) $chat.parent().append($newContent);
                else $('body').append($newContent);
            }
            alignWrapperToMessageColumn();
        } else if (config.frontendPosition === 'message') {
             const $lastMes = $chat.children('.mes').last();
             if ($lastMes.length) {
                 const $targetBlock = $lastMes.find('.mes_block').length ? $lastMes.find('.mes_block') : $lastMes;
                 $targetBlock.append($newContent);
                 alignWrapperToMessageColumn();
             } else {
                 // 无楼层回退：原 #chat 末尾（原生语义）；进卡被 clearChat 删由 handleChatMutation 缺失重建自愈
                 if ($chat.length) $chat.append($newContent); else $('body').append($newContent);
             }
        } else {
            // 原生 bottom（无虚拟化）：恢复原 #chat 末尾随聊挂载（用户拍板：未开虚拟化保持原生位置样式，
            // 不与虚拟化 fixed 的输入框上方钉挂混淆）。进角色卡 clearChat 的 children().remove() 会连带删除
            // wrapper，由 handleChatMutation 的缺失重建（renderInterface(true)）在下一次突变批次自愈。
            if ($chat.length) { $chat.append($newContent); } else { $('body').append($newContent); }
            alignWrapperToMessageColumn();
        }
        // H-05 单例：首次创建三监听，后续仅更新目标，避免每帧 disconnect/new 开销
        ensureChatObservers($chat);
    };

    const renderTableContent = (tableData, tableName) => {
        if (!tableData || !tableData.rows.length) return `<div class="acu-panel-header"><div class="acu-panel-title">${escapeHtml(tableName)} ${(tableData && tableData._missingInfo) ? '<span style="color:#e74c3c;font-weight:bold;">缺少' + escapeHtml(tableData._missingInfo) + '</span>' : ((tableData && tableData._hasWarning) ? '<span style="color:#e74c3c;font-weight:bold;">数量异常</span>' : '<span style="color:var(--acu-text-sub);font-weight:normal;">0</span>')}</div><div class="acu-header-actions"><button class="acu-header-btn" id="acu-btn-close" title="关闭"><i class="fa-solid fa-times"></i></button></div></div><div class="acu-panel-content"><div style="text-align:center;color:var(--acu-text-sub);padding:20px;line-height:1.7;">${getEmptyReadMismatch() ? escapeHtml(EMPTY_MISMATCH_HINT) : '暂无数据'}${(tableData && tableData.key && Array.isArray(tableData.headers) && tableData.headers.length > 1 && isTableEditAllowed()) ? `<div style="margin-top:12px;"><button class="acu-btn-block" id="acu-btn-add-first-row" data-key="${escapeHtml(tableData.key)}" data-tname="${escapeHtml(tableName)}" style="display:inline-flex;width:auto;margin:0 auto;padding:8px 18px;"><i class="fa-solid fa-plus"></i> 新增一行</button></div>` : ''}</div></div>`;
        
        const headers = tableData.headers.slice(1);
        let titleColIndex = 1;const codeIdx = tableData.headers.findIndex(h => h && (String(h).includes('编码') || String(h).includes('索引')));if (codeIdx > 0) titleColIndex = codeIdx;
        
        const config = getConfig();
        const itemsPerPage = config.itemsPerPage || 20;
        
        const savedStyles = getTableStyles();
        const currentStyle = savedStyles[tableName] || 'list';
        const isListMode = currentStyle === 'list';

const checkRowChanged = (realIdx, row) => {
            if (currentDiffMap.has(`${tableName}-row-${realIdx}`)) return true;
            if (!row) return false;
            // 不设列上限:generateDiffMap 生成键无列上限,这里封顶会让第 65+ 列的高亮丢失
            // (Set.has 是 O(1),不封顶无性能意义)
            const colLimit = row.length;
            for (let c = 1; c < colLimit; c++) {
                if (currentDiffMap.has(`${tableName}-${realIdx}-${c}`)) return true;
            }
            return false;
        };

        const reverseTables = getReverseOrderTables();
        const isReversed = reverseTables.includes(tableName);
        const totalRaw = tableData.rows.length;
        // 高楼层/纪要表保护：无搜索时不做全量 map+sort，按索引窗口切片后再包一层元数据。
        // 鸡尾酒启用后用户更容易堆到高楼层，全量 map 会让纪要表打开卡死甚至像「无法显示」。
        const HEAVY_RENDER_THRESHOLD = 300;
        const useHeavyFastPath = totalRaw > HEAVY_RENDER_THRESHOLD && !currentSearchTerm;

        let slicedRows;
        let displayTotal;

        if (useHeavyFastPath) {
            displayTotal = totalRaw;
            const totalPagesFast = Math.ceil(displayTotal / itemsPerPage) || 1;
            if (currentPage > totalPagesFast) currentPage = totalPagesFast; // 删掉最后一页的行后停在新的最后一页，而不是跳回第 1 页
            if (currentPage < 1) currentPage = 1;
            const startIdx = (currentPage - 1) * itemsPerPage;
            const endIdx = Math.min(startIdx + itemsPerPage, totalRaw);
            slicedRows = [];
            if (isReversed) {
                // 倒序：第 1 页对应原数组尾部
                const revStart = totalRaw - endIdx;
                const revEnd = totalRaw - startIdx;
                for (let i = revEnd - 1; i >= revStart; i--) {
                    const row = tableData.rows[i];
                    slicedRows.push({ data: row, originalIndex: i, hasChange: checkRowChanged(i, row) });
                }
            } else {
                for (let i = startIdx; i < endIdx; i++) {
                    const row = tableData.rows[i];
                    slicedRows.push({ data: row, originalIndex: i, hasChange: checkRowChanged(i, row) });
                }
            }
        } else {
            let processedRows = tableData.rows.map((row, index) => ({
                data: row,
                originalIndex: index,
                hasChange: checkRowChanged(index, row)
            }));

            const doFilter = (items) => {
                if (!currentSearchTerm) return items;
                const term = String(currentSearchTerm).toLowerCase();
                // 逐格 toLowerCase + some() 短路(匹配列靠前即停),单次过滤比整行 join 快
                // 第 0 列是界面上不显示的 row_id，不参与搜索（否则搜「1」会命中所有行）
                return items.filter(item => item.data && item.data.some((cell, c) => c > 0 && cellText(cell).toLowerCase().includes(term)));
            };
            // 变化行置顶只在开启「新增内容高亮」时生效：看不到高亮时行序突然变化会让人困惑
            const floatChanged = config.highlightNew === true;
            const doSort = (items) => {
                items.sort((a, b) => {
                    if (floatChanged && a.hasChange && !b.hasChange) return -1;
                    if (floatChanged && !a.hasChange && b.hasChange) return 1;
                    if (isReversed) return b.originalIndex - a.originalIndex;
                    return a.originalIndex - b.originalIndex;
                });
                return items;
            };

            if (currentSearchTerm) {
                // 性能审查 P2-1:过滤+排序结果缓存——同一 (表+搜索词+数据版本+排序方向) 下
                // 翻页/重复 render 复用,不再每次全量 map+filter+sort(大表 10-30ms → 0)。
                // 失效锚用 dataVersion(只在 getTableData 产生新 clone 时递增),不用 rows 引用——
                // rows 数组每次 processJsonData content.slice(1) 重建,引用锚会永不命中(第二轮
                // 审查 explore-61 实证)。
                const cacheKey = tableName + '\u0001' + currentSearchTerm + '\u0001' + (isReversed ? 'r' : 'f') + (floatChanged ? 'h' : '') + '\u0001' + dataVersion;
                if (searchCacheKey === cacheKey && searchCacheResult) {
                    processedRows = searchCacheResult;
                } else {
                    processedRows = doSort(doFilter(processedRows));
                    searchCacheKey = cacheKey;
                    searchCacheResult = processedRows;
                }
            } else {
                searchCacheKey = '';
                searchCacheResult = null;
                processedRows = doSort(processedRows);
            }

            displayTotal = processedRows.length;
            const totalPages = Math.ceil(displayTotal / itemsPerPage) || 1;
            if (currentPage > totalPages) currentPage = totalPages; // 删掉最后一页的行后停在新的最后一页，而不是跳回第 1 页
            if (currentPage < 1) currentPage = 1;
            const startIdx = (currentPage - 1) * itemsPerPage;
            const endIdx = startIdx + itemsPerPage;
            slicedRows = processedRows.slice(startIdx, endIdx);
        }

        const totalPages = Math.ceil(displayTotal / itemsPerPage) || 1;
        const displayPages = totalPages;

        const selectedCount = Array.from(selectedRows.values()).filter(s => s.tableName === tableName).length;
        const isBatchMode = isMultiSelectMode && selectedCount > 0;

        let html = `
            <div class="acu-panel-header">
                  <div class="acu-panel-title">
                    ${escapeHtml(tableName)} ${(tableData && tableData._missingInfo) ? '<span style="color:#e74c3c;font-weight:bold;">缺少' + escapeHtml(tableData._missingInfo) + '</span>' : ((tableData && tableData._hasWarning) ? '<span style="color:#e74c3c;font-weight:bold;">数量异常</span>' : '<span style="color:var(--acu-text-sub);font-weight:normal;">' + escapeHtml(displayTotal) + '</span>')}
                    ${isBatchMode ? `<span style="margin-left:10px; font-size:12px; color:var(--acu-highlight); background:var(--acu-highlight-bg); padding:2px 8px; border-radius:4px;">已选 ${selectedCount}</span>` : ''}
                </div>
                <div class="acu-header-actions">
                    <div class="acu-header-btn-group" style="display:flex; gap:6px; align-items:center;">
                        <button class="acu-header-btn" id="acu-btn-search-toggle" title="搜索" style="${currentSearchTerm ? 'display:none' : ''}">
                            <i class="fa-solid fa-search"></i>
                        </button>
                        <input type="text" class="acu-search-input" id="acu-search-input" placeholder="搜索..." value="${escapeHtml(currentSearchTerm)}" style="${currentSearchTerm ? '' : 'display:none'}; width: 120px; margin-right: 4px; padding-left: 10px;" />
                        ${isMultiSelectMode ? `
                        <button class="acu-header-btn" id="acu-btn-exit-multiselect" title="退出多选">
                            <i class="fa-solid fa-times"></i>
                        </button>
                        ` : (isTableEditAllowed() ? `
                        <button class="acu-header-btn" id="acu-btn-multiselect" title="多选">
                            <i class="fa-solid fa-check-square"></i>
                        </button>
                        ` : '')}
                        <button class="acu-header-btn" id="acu-btn-switch-style" data-table="${escapeHtml(tableName)}" title="切换视图 (当前: ${isListMode?'单列':'双列'})">
                            <i class="fa-solid ${isListMode ? 'fa-list' : 'fa-th-large'}"></i>
                        </button>
                        <button class="acu-header-btn acu-height-drag-handle" data-table="${escapeHtml(tableName)}" title="按住拖动调整高度 (双击重置)">
                            <i class="fa-solid fa-arrows-up-down"></i>
                        </button>
                        <button class="acu-header-btn" id="acu-btn-refresh" title="刷新数据">
                            <i class="fa-solid fa-sync-alt"></i>
                        </button>
                        <button class="acu-header-btn" id="acu-btn-close" title="关闭">
                            <i class="fa-solid fa-times"></i>
                        </button>
                    </div>
                </div>
            </div>
            <div class="acu-panel-content">
                <div class="acu-card-grid">`;

        slicedRows.forEach((item) => {
            const row = item.data;
            const realIndex = item.originalIndex;
            if (!Array.isArray(row)) return; // 脏数据守卫：null/非数组行跳过，避免中断整面板渲染
             const cardTitle = row[titleColIndex] || '未命名';
            const showDefaultIndex = (titleColIndex === 1);
            const isRowNew = currentDiffMap.has(`${tableName}-row-${realIndex}`);
            // 整行新增：高亮标在卡片标题上（之前算出来了却没用上，新行只会被挪到最前、不会高亮）
            const rowClass = isRowNew && config.highlightNew ? 'acu-highlight-changed' : '';
            const rowKey = `${tableName}-${realIndex}`;
            const isSelected = selectedRows.has(rowKey);
            const isPendingDelete = pendingDeletes.has(`${tableName}-row-${realIndex}`);

            html += `<div class="acu-data-card ${isSelected ? 'acu-card-selected' : ''}" data-row-key="${escapeHtml(rowKey)}">
                        ${isPendingDelete ? '<div class="acu-badge-pending">待删除</div>' : ''}
                        <div class="acu-card-header">
                            <input type=\"checkbox\" class=\"acu-card-checkbox\" data-row-key=\"${escapeHtml(rowKey)}\" ${isSelected ? 'checked' : ''} style=\"${isMultiSelectMode ? 'visibility:visible;' : 'visibility:hidden;'}\">
                            <span class="acu-card-index">${showDefaultIndex ? '#' + (realIndex + 1) : ''}</span>
                            <span class="acu-cell acu-editable-title ${rowClass}" data-key="${escapeHtml(tableData.key)}" data-tname="${escapeHtml(tableName)}" data-row="${realIndex}" data-col="${titleColIndex}" title="点击编辑标题">${escapeHtml(cardTitle)}</span>
                        </div>
                        <div class="acu-card-body">`;
            let gridHtml = ''; let fullHtml = '';
            padRowToHeaders(row, tableData.headers.length).forEach((cell, cIdx) => {
                if (cIdx > 0 && cIdx !== titleColIndex) {
                    const headerName = headers[cIdx - 1] || `属性${cIdx}`;
                    // 保留 cellStr 绑定：下方 grid/full 视图分支用未 trim 的 cellStr.length > 50
                    // 决定长文本走整行还是走宫格。归一用 cellText，阈值语义与基线保持一致。
                    const cellStr = cellText(cell);
                    const displayCell = cellStr.trim();
                    if (displayCell === 'auto_merged') return;
                    const isCellChanged = currentDiffMap.has(`${tableName}-${realIndex}-${cIdx}`);
                    const cellHighlight = isCellChanged && config.highlightNew ? 'acu-highlight-changed' : '';
                    // 不再往属性里塞 data-val：encodeURIComponent 会把每个中文字扩成
                    // 9 个字符（中 → %E4%B8%AD），实测 25 列 × 100 字的一页从 133KB
                    // 涨到 560KB（4.2 倍），200 字时 180KB → 1029KB（5.7 倍），而这段
                    // 内容只是页面上已经显示过的文字的副本。
                    // 单元格已带 key/row/col，取值时从数据模型读回即可（见 readCellValue）。
                    const escHeader = escapeHtml(headerName);
                    const escCell = escapeHtml(displayCell);
                    const dataAttrs = `data-key="${escapeHtml(tableData.key)}" data-tname="${escapeHtml(tableName)}" data-row="${realIndex}" data-col="${cIdx}"`;
                    const contentHtml = escCell;

                    if (isListMode) {
                         fullHtml += `<div class="acu-cell acu-inline-item" ${dataAttrs}><div class="acu-inline-label">${escHeader}</div><div class="acu-inline-value ${cellHighlight}">${contentHtml}</div></div>`;
                    } else {
                         if (codeIdx > 0) {
                             fullHtml += `<div class="acu-cell acu-full-item" ${dataAttrs}><div class="acu-full-label">${escHeader}</div><div class="acu-full-value ${cellHighlight}">${escCell}</div></div>`;
                         } else {
                            if (cellStr.length > 50) {
                                fullHtml += `<div class="acu-cell acu-full-item" ${dataAttrs}><div class="acu-full-label">${escHeader}</div><div class="acu-full-value ${cellHighlight}">${escCell}</div></div>`;
                            }
                            else {
                                gridHtml += `<div class="acu-cell acu-grid-item" ${dataAttrs}><div class="acu-grid-label">${escHeader}</div><div class="acu-grid-value ${cellHighlight}">${contentHtml}</div></div>`;
                            }
                         }
                    }
                }
            });
            if (gridHtml) html += `<div class="acu-card-main-grid">${gridHtml}</div>`;
            if (fullHtml) html += `<div class="acu-card-full-area">${fullHtml}</div>`;
            html += `   </div></div>`;
        });
        html += `</div></div>`;
        if (displayPages > 1) {
             html += `<div class="acu-panel-footer"><button class="acu-page-btn" data-page="${currentPage - 1}" ${currentPage===1?'disabled':''}><i class="fa-solid fa-angle-left"></i></button>`;
             const range = [];
             if (displayPages <= 7) { for (let i = 1; i <= displayPages; i++) range.push(i); }
             else { if (currentPage <= 4) range.push(1, 2, 3, 4, 5, '...', displayPages); else if (currentPage >= displayPages - 3) range.push(1, '...', displayPages - 4, displayPages - 3, displayPages - 2, displayPages - 1, displayPages); else range.push(1, '...', currentPage - 1, currentPage, currentPage + 1, '...', displayPages); }
             range.forEach(p => { if (p === '...') html += `<span class="acu-page-info">...</span>`; else html += `<button class="acu-page-btn ${p === currentPage ? 'active' : ''}" data-page="${p}">${p}</button>`; });
             html += `<button class="acu-page-btn" data-page="${currentPage + 1}" ${currentPage===displayPages?'disabled':''}><i class="fa-solid fa-angle-right"></i></button></div>`;
        }
        return html;
    };

    const closePanel = () => {
        const { $ } = getCore();
        if (!$) return;

        const $chat = $('#chat');
        const config = getConfig();
        const currentScroll = $chat.length ? $chat.scrollTop() : 0;

        $('#acu-data-area').removeClass('visible');
        isMultiSelectMode = false;
        selectedRows.clear();
        pendingDeletes.clear();
        pendingDeleteRowIds.clear();
        if (typeof updateDynamicActionButton === 'function') updateDynamicActionButton();
        $('.acu-nav-btn').removeClass('active');
        saveActiveTabState(null);

        // TT 虚拟化下 #chat 是宿主虚拟列表的唯一滚动根：它自己会在高度变化后做锚点校正，
        // 10ms 后再写回旧值会被当成一次用户滚动，打断校正（可见跳动）并暂停卡片内小程序。
        if ($chat.length && !detectTTBounded()) {
            setTimeout(() => {
                 $chat.scrollTop(currentScroll);
            }, 10);
        }
    };

    const bindEvents = (initialTables) => {
        // 切表兜底刷新会替换数据快照；必须让后续事件闭包也看到同一份新表，
        // 否则分页/搜索/视图切换会用旧 tables 把新数据覆盖回陈旧视图。
        let tables = initialTables;
        const { $ } = getCore();
        const stopSelectors = '.acu-data-display, .acu-nav-container, .acu-wrapper, .acu-edit-overlay, .acu-quick-view-overlay, .acu-cell-menu';
        $('body').off('wheel touchstart touchmove touchend click', stopSelectors).on('wheel touchstart touchmove touchend click', stopSelectors, function(e) {
            e.stopPropagation();
        });
        
        // 点面板外自动收起：用原生监听挂在 document 的冒泡阶段，不用 jQuery 绑在 body 上。
        // 泉此方悬浮窗 7.5+ 的「原生编辑保护」会检查消息编辑按钮（小铅笔）所有上层元素上的
        // jQuery click 处理器，body 上多一个就判定「无法确认宿主处理器」并拦截编辑。
        // document 冒泡阶段的触发时机与原来 body 上一致：内部 stopPropagation 的点击同样到不了这里。
        $('body').off('click.acu_autoclose');
        const autoCloseDoc = (($('body')[0] || document.body || {}).ownerDocument) || document;
        if (autoCloseListener && autoCloseListenerDoc) autoCloseListenerDoc.removeEventListener('click', autoCloseListener);
        autoCloseListenerDoc = autoCloseDoc;
        autoCloseListener = function(e) {
            if (isEditingOrder) return;
            
            // 悬浮球形态下有窗口开着或小球展开着时，点外面整个收回球里（保留当前打开的表，下次打开原样恢复）
            const floatOpenNow = (!!floatView || floatExpanded) && isFloatMode();
            // 窗口已收回球里时，隐藏着的表格面板仍带 visible；不 return 的话下一次点外面会走到 closePanel
            // 把记住的表清掉，下次打开就只剩导航栏
            if (isFloatMode() && !floatOpenNow) return;
            if (!$('#acu-data-area').hasClass('visible') && !floatOpenNow) return;

            const $target = $(e.target);
            
            if ($target.closest('.acu-wrapper').length) return;

            if ($target.closest('.acu-cell-menu').length) return;
            if ($target.closest('.acu-menu-backdrop').length) return; // backdrop 自带关闭逻辑，勿连带 closePanel
            if ($target.closest('.acu-edit-overlay').length) return;
            if ($target.closest('.acu-popup-overlay').length) return;
            if ($target.closest('.acu-quick-view-overlay').length) return;
            
            if ($target.closest('#send_textarea, #send_but, #send_form, .bottom_bar_container').length) return;
            if ($target.is('input, textarea') || $target.prop('isContentEditable')) return;
            if ($target.closest('#acu-float-ball, #acu-float-menu, #acu-float-options').length) return;

            if (floatOpenNow) { closeFloat(); return; }
            closePanel();
        };
        autoCloseDoc.addEventListener('click', autoCloseListener);

        const switchTab = (tableName) => {
            isMultiSelectMode = false;
            selectedRows.clear();
            pendingDeletes.clear();
            pendingDeleteRowIds.clear();
            currentPage = 1;
            currentSearchTerm = '';
            globalScrollTop = 0;
            // 点击兜底：手动追平/填表通知可能漏发，点表时指纹先行读一次 DB 兜底
            // getTableData(true) 返回原始 raw（{sheet_...}），需 processJsonData 转为加工态 {name:{rows}}；仅当 lastTableDataRefreshed 为真（指纹/表集合变化）才重处理
            let effectiveTables = tables;
            try {
                if (!inEditingContext() && !catchupTimer) {
                    const freshRaw = getTableData(true);
                    if (freshRaw && lastTableDataRefreshed) {
                        // 数据在没有通知的情况下变了（工作台追平等）：按整次刷新处理——重算高亮，
                        // 并整体重绘（嵌入仪表盘/选项也换成新数据，仪表盘胶囊上的行号才和新表对得上）。
                        // 只在这里局部换表的话，高亮还标在旧行号上，下一次 renderInterface(false) 也不会再重算。
                        try {
                            currentDiffMap = generateDiffMap(freshRaw);
                            searchCacheKey = '';
                            searchCacheResult = null;
                            saveActiveTabState(tableName);
                            renderInterface(false);
                            return;
                        } catch (e) { console.warn('[ACU-UI] 切表时刷新失败，按旧数据显示:', e); }
                    }
                }
            } catch (_) {}
            
            if (tableName === TAB_DASHBOARD) {
                $('#acu-data-area').html(renderDashboard(effectiveTables)).addClass('visible');
                const h = getTableHeights()[TAB_DASHBOARD];
                $('#acu-data-area').css({height: h ? h + 'px' : '60vh', maxHeight: '95vh'});
                bindDataAreaEvents();
            } else if (effectiveTables[tableName]) {
                $('#acu-data-area').html(renderTableContent(effectiveTables[tableName], tableName)).addClass('visible');
                const h = getTableHeights()[tableName];
                $('#acu-data-area').css({height: h ? h + 'px' : '60vh', maxHeight: '95vh'});
                bindDataAreaEvents();
            }
            $('.acu-nav-btn').removeClass('active');
            $(`.acu-nav-btn[data-table="${CSS.escape(tableName)}"]`).addClass('active');
            saveActiveTabState(tableName);
            // 这里原本还有一次无条件 bindDataAreaEvents()：上面两个分支已各自绑过，
            // 等于整套选择器扫描 + 数百个单元格 off/on 白跑一遍（.off 保证不重复
            // 绑定，所以只是纯浪费不是泄漏）。删掉。
          };

        $('.acu-nav-btn').off('click').on('click', function(e) {
            e.stopPropagation(); 
            if (isEditingOrder) return;
            const tableName = $(this).attr('data-table');
            if ($(this).hasClass('active')) { closePanel(); } else { switchTab(tableName); }
        });
        
        const bindDynamicContentEvents = () => {
            // 只读模式只替换「单元格点击」这一条：改为提示如何开启，不弹编辑菜单。
            // 注意不可提前 return —— 下面的分页、仪表盘快速查看、仪表盘标签切换都是
            // 纯查看交互，必须在只读模式下照常可用，否则超过每页行数的表只能看到第 1 页。
            if (isTableEditAllowed()) {
                $('.acu-cell').off('click').on('click', function(e) { if(isMultiSelectMode) return; e.stopPropagation(); showCellMenu(e, this); });
            } else {
                $('.acu-cell').off('click').on('click', function(e) { e.stopPropagation(); notifyEditBlocked(); });
            }
            // 空表没有单元格可点，「插入新行」入口在单元格菜单里——开了手动编辑也无从下手。
            // 空表面板给一个「新增一行」按钮，插入后再点单元格编辑。
            $('#acu-btn-add-first-row').off('click').on('click', async function(e) {
                e.stopPropagation();
                const $b = $(this);
                if ($b.prop('disabled')) return;
                $b.prop('disabled', true);
                try { await insertBlankRow(String($b.data('key')), String($b.attr('data-tname'))); }
                finally { $b.prop('disabled', false); }
            });
             $('.acu-dash-interactive').off('click').on('click', function(e) {
                e.stopPropagation();
                const tableName = $(this).attr('data-tname');
                const rowIdx = $(this).data('row'); const colIdx = $(this).data('col');
                if (tableName && tables[tableName]) {
                     const table = tables[tableName];
                     const row = table.rows[rowIdx];
                     if (row) showQuickView(row, table.headers, tableName, colIdx);
                }
            });
            $('.acu-tab-btn').off('click').on('click', function(e) {
                 e.stopPropagation();
                 const $container = $(this).closest('.acu-dash-card');
                 const index = $(this).index(); 
                 $container.find('.acu-tab-btn').removeClass('active');
                 $(this).addClass('active');
                 const $panes = $container.find('.acu-tab-pane');
                 $panes.removeClass('active');
                 if ($panes.length > index) {
                     $panes.eq(index).addClass('active');
                 }
            });
            $('.acu-page-btn').off('click').on('click', function(e) {
                e.stopPropagation();
                if ($(this).hasClass('disabled') || $(this).attr('disabled') || $(this).hasClass('active')) return;
                const p = parseInt($(this).data('page'));
                if (!p) return;
                currentPage = p;
                globalScrollTop = 0;
                const tableName = $('.acu-nav-btn.active').attr('data-table');
                if (tableName && tables[tableName]) {
                    $('#acu-data-area').html(renderTableContent(tables[tableName], tableName));
                    bindDataAreaEvents();
                }
            });
        };
        
        // 多选：点卡片/勾选框。翻页、切多选、搜索后重建卡片时都要重新绑
        const bindCardSelectEvents = () => {
            $('.acu-data-card').off('click').on('click', function(e) {
                if (isMultiSelectMode) {
                    if (!$(e.target).is('.acu-card-checkbox')) {
                        const $cb = $(this).find('.acu-card-checkbox');
                        $cb.prop('checked', !$cb.prop('checked')).trigger('change');
                    }
                }
            });
            $('.acu-card-checkbox').off('change').on('change', function(e) {
                e.stopPropagation();
                const rowKey = $(this).data('row-key');
                const tableName = $('.acu-nav-btn.active').attr('data-table');
                const $card = $(this).closest('.acu-data-card');
                const rowIndex = parseInt($card.find('.acu-editable-title').data('row'));
                const key = $card.find('.acu-editable-title').data('key');
                const delKey = `${tableName}-row-${rowIndex}`;

                if ($(this).is(':checked')) {
                    selectedRows.set(rowKey, { tableName, rowIndex, key });
                    $card.addClass('acu-card-selected');
                    pendingDeletes.add(delKey);
                    pendingDeleteRowIds.set(delKey, readRowId(key, rowIndex));
                    if ($card.find('.acu-badge-pending').length === 0) {
                        $card.prepend('<div class="acu-badge-pending">待删除</div>');
                    }
                } else {
                    selectedRows.delete(rowKey);
                    $card.removeClass('acu-card-selected');
                    pendingDeletes.delete(delKey);
                    pendingDeleteRowIds.delete(delKey);
                    $card.find('.acu-badge-pending').remove();
                }

                // 只更新头部的选中计数和按钮状态，不重新渲染整个表格
                const selectedCount = Array.from(selectedRows.values()).filter(s => s.tableName === tableName).length;
                const isBatchMode = isMultiSelectMode && selectedCount > 0;

                // 更新标题中的选中计数
                const $title = $('.acu-panel-title');
                $title.find('span[style*="margin-left:10px"]').remove();
                if (isBatchMode) {
                    $title.append(`<span style="margin-left:10px; font-size:12px; color:var(--acu-highlight); background:var(--acu-highlight-bg); padding:2px 8px; border-radius:4px;">已选 ${selectedCount}</span>`);
                }

                updateDynamicActionButton();
            });
        };

        const bindDataAreaEvents = () => {
            $('#acu-btn-close').off('click').on('click', function(e) { e.stopPropagation(); closePanel(); });

            $('#acu-btn-multiselect').off('click').on('click', function(e) {
                e.stopPropagation();
                isMultiSelectMode = true;
                const tableName = $('.acu-nav-btn.active').attr('data-table');
                if (tableName && tables[tableName]) {
                    $('#acu-data-area').html(renderTableContent(tables[tableName], tableName));
                    bindDataAreaEvents();
                }
            });

            $('#acu-btn-exit-multiselect').off('click').on('click', function(e) {
                e.stopPropagation();
                isMultiSelectMode = false;
                const tableName = $('.acu-nav-btn.active').attr('data-table');

                Array.from(selectedRows.values()).forEach(item => {
                    if (item.tableName === tableName) {
                        pendingDeletes.delete(`${tableName}-row-${item.rowIndex}`);
                        pendingDeleteRowIds.delete(`${tableName}-row-${item.rowIndex}`);
                    }
                });

                selectedRows.clear();
                updateDynamicActionButton();
                if (tableName && tables[tableName]) {
                    $('#acu-data-area').html(renderTableContent(tables[tableName], tableName));
                    bindDataAreaEvents();
                }
            });

            bindCardSelectEvents();

            $('#acu-btn-search-toggle').off('click').on('click', function(e) {
                e.stopPropagation();
                $(this).hide();
                $('#acu-search-input').show().focus();
            });

            $('#acu-search-input').off('blur').on('blur', function() {
                 if (!$(this).val()) {
                     $(this).hide();
                     $('#acu-btn-search-toggle').show();
                 }
            });

            let isComposing = false;
            $('.acu-search-input').off('compositionstart').on('compositionstart', function() {
                isComposing = true;
            });
            $('.acu-search-input').off('compositionend').on('compositionend', function() {
                isComposing = false;
                $(this).trigger('input');
            });
            // 搜索必须防抖：带搜索词时 useHeavyFastPath 会被关掉（它要求 !currentSearchTerm），
            // 于是每敲一个字都对全表做 map+filter+sort，还要重建并重绑整页单元格。
            // 大表（几千行纪要）上逐字重算会明显卡输入。180ms 足够连续输入合并成一次。
            let searchDebounceTimer = null;
            const runSearchRender = () => {
                const tableName = $('.acu-nav-btn.active').attr('data-table');
                if (!tableName || !tables[tableName]) return;
                const fullHtml = renderTableContent(tables[tableName], tableName);
                const $temp = $('<div>').html(fullHtml);
                // 用 contents().appendTo 搬节点，避免 .html() 再序列化一遍又重新解析
                // （原写法等于对同一份 HTML 走三遍：build → parse → serialize+parse）
                const $dst = $('.acu-panel-content').empty();
                $temp.find('.acu-panel-content').contents().appendTo($dst);
                const $dstTitle = $('.acu-panel-title').empty();
                $temp.find('.acu-panel-title').contents().appendTo($dstTitle);
                // 页码栏在内容区外面，也要换：搜到的结果页数和原表不同，清空搜索后也要把页码栏找回来
                $('#acu-data-area .acu-panel-footer').remove();
                $temp.children('.acu-panel-footer').insertAfter($dst);
                bindDynamicContentEvents();
                bindCardSelectEvents();
                bindScrollFade($('.acu-panel-content, .acu-dash-container, .acu-dash-npc-grid'));
            };
            $('.acu-search-input').off('input').on('input', function() {
                if (isComposing) return;
                currentSearchTerm = $(this).val().toLowerCase();
                currentPage = 1;
                globalScrollTop = 0;
                if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
                searchDebounceTimer = setTimeout(runSearchRender, 180);
             });

            $('.acu-height-drag-handle').off('pointerdown').on('pointerdown', function(e) {
                if (e.button !== 0 || isEditingOrder) return; // 排序模式下不响应高度拖拽
                e.preventDefault(); e.stopPropagation();
                const handle = this;
                handle.setPointerCapture(e.pointerId);
                $(handle).addClass('active');
                const $panel = $('#acu-data-area');
                const startHeight = $panel.height();
                const startY = e.clientY;
                const tableName = $(handle).attr('data-table');
                
                const onMove = function(moveE) {
                    const dy = moveE.clientY - startY;
                    let newHeight = startHeight - dy;
                    if (newHeight < 200) newHeight = 200;
                    if (newHeight > 1500) newHeight = 1500;
                    $panel.css('height', newHeight + 'px');
                };

                const onEnd = function(upE) {
                    $(handle).removeClass('active');
                    try { handle.releasePointerCapture(upE.pointerId); } catch(err){}
                    handle.removeEventListener('pointermove', onMove);
                    handle.removeEventListener('pointerup', onEnd);
                    handle.removeEventListener('pointercancel', onEnd);
                    if (tableName) {
                         const h = parseInt($panel.css('height'));
                         const heights = getTableHeights();
                         heights[tableName] = h;
                         saveTableHeights(heights);
                    }
                };

                handle.addEventListener('pointermove', onMove);
                handle.addEventListener('pointerup', onEnd);
                handle.addEventListener('pointercancel', onEnd);
            });
            
            $('.acu-panel-header').off('dblclick').on('dblclick', function(e) {
                if (isEditingOrder) return; // 排序模式下不响应双击重置高度
                if ($(e.target).closest('button, input, .acu-height-drag-handle, .acu-search-wrapper').length) return;
                e.preventDefault(); e.stopPropagation();
                
                const activeBtn = $('.acu-nav-btn.active');
                const tableName = activeBtn.attr('data-table');
                
                if (tableName) {
                     const heights = getTableHeights();
                     delete heights[tableName];
                     saveTableHeights(heights);
                     if (window.toastr) window.toastr.info('已重置为默认高度');
                     
                     // 重置为默认高度：仪表盘与数据表共用同一套高度，无需分支
                     $('#acu-data-area').css({height: '60vh', maxHeight: '95vh'});
                }
            });
            
            $('#acu-btn-switch-style').off('click').on('click', function(e) {
                e.preventDefault(); e.stopPropagation();
                const tableName = $(this).attr('data-table');
                const styles = getTableStyles();
                const current = styles[tableName] || 'list';
                styles[tableName] = current === 'grid' ? 'list' : 'grid';
                saveTableStyles(styles);
                
                 if (tableName && tables[tableName]) {
                     const fullHtml = renderTableContent(tables[tableName], tableName);
                     const $temp = $('<div>').html(fullHtml);
                     $('.acu-panel-content').html($temp.find('.acu-panel-content').html());
                     $('.acu-panel-header').replaceWith($temp.find('.acu-panel-header'));
                     bindDataAreaEvents(); 
               }
            });

            $('#acu-btn-refresh, #acu-btn-refresh-emb').off('click').on('click', async (e) => {
                e.stopPropagation();
                // 上一批删除还没跑完时再点一次，不能再起一轮：数据库每删一行要等近 1 秒，按钮期间没有变化，
                // 用户很容易再点。两轮各按自己记下的行号删，后一轮会删到没勾选的行（V17.8.6 复现并修复）。
                // 刷新也一并挡住：循环中途重拉会拿到删到一半的数据。
                if (bulkOpActive) {
                    if (window.toastr) window.toastr.info('正在删除，请稍候…', '', { timeOut: 1500 });
                    return;
                }
                if (pendingDeletes.size > 0) {
                    // 批量删直连 DB API，需在此单独过闸门。
                    if (!isTableEditAllowed()) {
                        pendingDeletes.clear(); pendingDeleteRowIds.clear();
                        isMultiSelectMode = false; selectedRows.clear();
                        notifyEditBlocked();
                        try { renderInterface(true); } catch (_) {}
                        return;
                    }
                    const api = getCore().getDB();
                    if (!api || !api.deleteRow) return;
                    const group = {};
                    for (const k of pendingDeletes) {
                        // 表名本身可能含 "-row-"；用最后一个分隔符并校验纯数字后缀解析。
                        const sep = k.lastIndexOf('-row-');
                        if (sep > 0) {
                            const suffix = k.slice(sep + 5);
                            if (/^\d+$/.test(suffix)) {
                                const tableName = k.slice(0, sep);
                                if (!group[tableName]) group[tableName] = [];
                                group[tableName].push(Number(suffix));
                            }
                        }
                    }
                    let failedRows = 0;
                    let failedTableNames = [];
                    // 删除前按 row_id 复验：pendingDeletes 记的是「勾选时刻的行下标」，
                    // 若期间 DB 发生无通知写入（工作台「一键追平」等）导致行插入/删除，
                    // 同一行下标已指向别的行。deleteRow 不可逆，不一致就跳过该行并计入失败，
                    // 走既有提示通道，绝不按陈旧下标删错行。
                    // 勾选时记下的 row_id 先冻结一份：循环要跑好几秒，期间填表轮询、切聊天都会清空
                    // pendingDeleteRowIds，清空后「没有 row_id 可比」会被当成放行，等于没复验。
                    const expectedRowIds = new Map(pendingDeleteRowIds);
                    const epochAtStart = chatEpoch;
                    let abortedRows = 0;
                    const isRowStillSame = (t, r) => {
                        // 无 row_id 可比（老库/脏数据）时保持既有行为，不额外拦截。
                        const expected = expectedRowIds.get(`${t}-row-${r}`);
                        if (expected === undefined || expected === null || expected === '') return true;
                        try {
                            // 每删一行之前都重新读数据库现状，不用循环开始时拍的快照：循环期间数据库里的行
                            // 还可能被别的写入挪动（同表内自己是倒序删，不影响还没删的更小行号）。
                            // 取自 DB 活引用（理由见 readLiveTableData）：缓存克隆可能因「同 key 整表原地替换」
                            // 而陈旧，拿它比对 row_id 等于没比。取不到才退回缓存。
                            // 注意 getTableData() 以 sheetId 为键，而 group 以表名为键，
                            // 必须经 processJsonData 还原「表名 → sheetKey」映射后才能取到 content。
                            const verifyTables = processJsonData(readLiveTableData() || getTableData(true) || {});
                            const entry = verifyTables && verifyTables[t];
                            const content = entry && Array.isArray(entry.rows) ? entry.rows : null;
                            const row = Array.isArray(content) ? content[r] : null;
                            if (!Array.isArray(row)) return false;
                            const actual = row[0];
                            if (actual === null || actual === undefined) return false;
                            return String(actual) === expected;
                        } catch (_) { return false; }
                    };
                    // 批量删期间挂起 handleUpdate：循环中每次 deleteRow 都触发 DB 通知，
                    // 通知到达时 deleteRow 的 await 未落定，getTableData(true) 会拉到中间态，
                    // 该中间态一旦被写路径回灌就是 data_replace 冲突源（DB 作者指出的高危模式）。
                    // 循环结束统一全量重拉刷新，挂起期间到达的通知视作已覆盖。
                    const totalRows = Object.keys(group).reduce((n, t) => n + group[t].length, 0);
                    // 这句提示排在删除前面：它抛错的话后面一行都不删（V17.8.6–V17.8.8 在真酒馆里就是这样「没反应」的），所以包起来
                    try { if (totalRows > 1 && window.toastr) window.toastr.info(`正在删除 ${totalRows} 行，请稍候…`, '', { timeOut: 2500 }); } catch (toastErr) { console.warn('[ACU-UI] 提示没弹出来:', toastErr); }
                    bulkOpActive = true;
                    try { updateDynamicActionButton(); } catch (_) {}
                    try {
                        for (const t in group) {
                            const rows = group[t].sort((a,b) => b - a);
                            for (const r of rows) {
                                // 删到一半切了聊天：剩下的行号属于上一个聊天，一行都不能再删
                                if (chatEpoch !== epochAtStart) { abortedRows++; continue; }
                                if (!isRowStillSame(t, r)) {
                                    // 行已易位：拒绝按陈旧下标删除，计入失败让用户知情。
                                    failedRows++; if (!failedTableNames.includes(t)) failedTableNames.push(t);
                                    continue;
                                }
                                try {
                                    const res = await api.deleteRow(t, r + 1);
                                    // DB 8.9 deleteRow 只返回 true/false；放宽为 res !== true 防御未来返回 -1 等
                                    if (res !== true) { failedRows++; if (!failedTableNames.includes(t)) failedTableNames.push(t); }
                                } catch (e) { failedRows++; if (!failedTableNames.includes(t)) failedTableNames.push(t); console.warn('[ACU-API] deleteRow 失败:', e); }
                            }
                        }
                    } finally {
                        bulkOpActive = false;
                    }
                    pendingDeletes.clear();
                    pendingDeleteRowIds.clear();
                    isMultiSelectMode = false;
                    selectedRows.clear();
                    try { updateDynamicActionButton(); } catch (_) {}
                    // 行已经删了（不可恢复）：提示气泡万一抛错，也不能挡住后面的重拉和重绘，否则面板停在删除前的样子
                    try {
                        if (window.toastr) {
                            if (abortedRows > 0) window.toastr.warning(`删除中途切换了聊天，剩下的 ${abortedRows} 行没有删除。`);
                            else if (failedRows === 0) window.toastr.success('删除成功');
                            else window.toastr.warning(`删除部分完成：${failedRows} 行失败（${failedTableNames.join('、') || '未知表'}），请检查数据库状态。`);
                        }
                    } catch (toastErr) { console.warn('[ACU-UI] 删除结果提示没弹出来:', toastErr); }
                    cachedTableData = null;
                    lastRawTableRef = null;
                    lastTableSetFingerprint = '';
                    // 删行会让后面的行整体上移一格；以删除后的数据为新基线，避免后面的行被误标为「变化」
                    try { const _after = getTableData(true); if (_after) saveSnapshot(cloneTableData(_after)); currentDiffMap.clear(); } catch (_) {}
                    renderInterface(true);
                } else {
                    cachedTableData = null; const _d = getTableData(true); if(_d) saveSnapshot(_d); currentDiffMap.clear(); renderInterface(true); if (window.toastr) window.toastr.info('已刷新');
                }
            });

            $('#acu-btn-dash-edit, #acu-btn-dash-edit-emb').off('click').on('click', (e) => { e.stopPropagation(); if (isEditingOrder) return; isDashEditing = !isDashEditing; renderInterface(false); });
            $('.acu-slot-setting-btn').off('click').on('click', function(e) { e.stopPropagation(); showDashSlotSettings($(this).data('slot')); });

              
              bindDynamicContentEvents(); bindScrollFade($('.acu-panel-content, .acu-dash-container, .acu-dash-npc-grid'));
            updateDynamicActionButton();
        };

        const toggleUI = () => { isCollapsed = !isCollapsed; try { localStorage.setItem(STORAGE_KEY_UI_COLLAPSE, isCollapsed); } catch (_) { /* 存储满：本页仍按新状态显示 */ } renderInterface(false); };
        $('#acu-btn-toggle').off('click').on('click', (e) => { e.stopPropagation(); if (isEditingOrder) return; if (isFloatMode()) { closeFloat(); return; } toggleUI(); });
        if (isCollapsed && !isFloatMode()) { $('.acu-nav-container').off('click').on('click', (e) => { e.stopPropagation(); toggleUI(); }); }
        
        $('#acu-btn-settings').off('click').on('click', (e) => {
            e.stopPropagation();
            if (isEditingOrder) return;
            try {
                showSettingsModal();
            } catch (err) {
                console.error('设置面板打开失败:', err);
                if (window.toastr) window.toastr.error('设置面板打开失败');
            }
        });
        $('#acu-btn-cancel-mode').off('click').on('click', (e) => { e.stopPropagation(); isEditingOrder = false; renderAfterOrderMode(); });
        $('#acu-btn-save-mode').off('click').on('click', (e) => { e.stopPropagation(); toggleOrderEditMode(); });
        $('#acu-btn-open-db').off('click').on('click', async function(e) {
            e.preventDefault(); e.stopPropagation();
            if (isEditingOrder) return;
            const core = getCore();
            // 优先走 V2 新 UI（带"基础模式/高手模式"切换的工作台），
            // 通过 window.AutoCardUpdaterV2API.open() 暴露；旧版数据库无此 API 时回退到原 openSettings。
            const apiV2 = core.getDBV2();
            if (apiV2 && typeof apiV2.open === 'function') {
                try { await apiV2.open(); return; }
                catch (err) { console.warn('[ACU-API] V2 open 失败，回退旧入口:', err); }
            }
            const api = core.getDB();
            if (api && api.openSettings) {
                await api.openSettings();
            } else if (window.toastr) {
                window.toastr.error('无法调用数据库设置接口');
            }
        });
        $('#acu-btn-open-visualizer').off('click').on('click', async function(e) {
            e.preventDefault(); e.stopPropagation();
            if (isEditingOrder) return;
            const core = getCore();
            // 优先走 V2 新 UI 的表格编辑器（openVisualizerSurface_ACU），旧版数据库无 V2 API 时回退。
            const apiV2 = core.getDBV2();
            if (apiV2 && typeof apiV2.openVisualizer === 'function') {
                try { await apiV2.openVisualizer(); return; }
                catch (err) { console.warn('[ACU-API] V2 openVisualizer 失败，回退旧入口:', err); }
            }
            const api = core.getDB();
            if (api && api.openVisualizer) {
                api.openVisualizer();
            } else if (window.toastr) {
                window.toastr.error('无法调用表格编辑器接口');
            }
        });
        // 导航栏刚重建：把漏填提醒重新画到新的 ⚡ 键上
        applyOverdueHint();
        $('#acu-btn-manual-update').off('click').on('click', async function(e) {
            e.preventDefault(); e.stopPropagation();
            if (isEditingOrder) return;
            // 手机上没有悬停，看不到是哪几张表：亮着的时候点一下，先说一声
            // 同上：这句排在追平前面，提示弹不出来也要照常去追平
            try { if (overdueList.length > 0 && window.toastr) window.toastr.info(overdueSummaryText(), '', { timeOut: 4000 }); } catch (toastErr) { console.warn('[ACU-UI] 提示没弹出来:', toastErr); }
            // 点了就先停掉呼吸；过几秒重新算（没追平、或在确认框里点了取消，会再亮起来）
            resetOverdueHint(3000);
            const core = getCore();
            const w = window.parent || window;
            const doc = w.document || document;
            const apiV2 = core.getDBV2();

            // 工具：按按钮 visible text 精确等值匹配（不做 includes，避免误命中「执行手动填表」等含相似字的按钮）。
            // excludeTexts：候选中显式排除的文案，命中即跳过该按钮。
            const findButtonByExactText = (root, texts, excludeTexts = ['执行手动填表']) => {
                const root_ = root || doc;
                const buttons = root_.querySelectorAll('button');
                for (const btn of buttons) {
                    const txt = (btn.textContent || '').trim();
                    if (!txt) continue;
                    if (excludeTexts && excludeTexts.some(ex => txt === ex || txt.includes(ex))) continue;
                    for (const t of texts) {
                        if (txt === t) return btn;
                    }
                }
                return null;
            };
            // 轮询等待目标按钮出现且可点（非 disabled），找到即 click；最多 maxTries 次（每次 100ms）。
            const waitAndClick = async (findFn, maxTries = 30, requireEnabled = true) => {
                for (let i = 0; i < maxTries; i++) {
                    const root = doc.getElementById('acu-app-v2') || doc;
                    const btn = findFn(root);
                    if (btn && (!requireEnabled || !btn.disabled)) { btn.click(); return btn; }
                    await new Promise(r => setTimeout(r, 100));
                }
                return null;
            };
            // 追平按钮文案：数据库 1.3（d27f04f）起改成「一键追平还没填的内容」，旧库是「一键追平所选表未填楼层」，两个都认。
            const CATCHUP_LABELS = ['一键追平还没填的内容', '一键追平所选表未填楼层'];

            const runLegacyManualUpdate = async () => {
                const api = core.getDB();
                if (!api || typeof api.manualUpdate !== 'function') {
                    if (window.toastr) window.toastr.error('无法调用数据库更新接口');
                    return;
                }
                try {
                    const rawData = getTableData() || {};
                    const available = Object.keys(rawData).filter(k => k.startsWith('sheet_'));
                    if (typeof api.getManualSelectedTables === 'function') {
                        const sel = api.getManualSelectedTables() || {};
                        const saved = Array.isArray(sel.selectedTables) ? sel.selectedTables : [];
                        const intersect = saved.filter(k => available.includes(k));
                        if (available.length > 0 && intersect.length === 0 && sel.hasManualSelection === true) {
                            if (typeof api.clearManualSelectedTables === 'function') {
                                await api.clearManualSelectedTables();
                                if (window.toastr) window.toastr.info('已恢复为全表更新（之前的表选择已失效）。');
                            }
                        }
                    }
                } catch (probeErr) {
                    console.warn('[ACU-API] 手动更新前置探测失败，继续按原流程执行:', probeErr);
                }
                try {
                    if (typeof api.openSettings === 'function') {
                        await api.openSettings();
                        await new Promise(r => setTimeout(r, 120));
                    }
                } catch (openErr) {
                    console.warn('[ACU-API] openSettings 失败，继续尝试 manualUpdate:', openErr);
                }
                try {
                    // 显式传 { confirm: true }，保住旧版「手动填表必先弹确认框」的行为。
                    // 背景：ST 库 1.0.0（龙血玄黄·数据库）给 manualUpdate 加了可选参
                    // `options?: { confirm?: boolean }`，无参调用会被转成 skipConfirm:true
                    // → **跳过那道高风险确认框**（框内明说会先删除所选表的 checkpoint 与增量、
                    // 唯一基线被删则历史数据不可恢复）。DB 侧注释写明「外部 API 调用由调用方
                    // 负责确认」，所以前端必须自己把那一步补回来。
                    // 向后兼容：9.x 及更早的 manualUpdate() 不读实参，多传一个对象会被忽略，
                    // 旧库上仍是原来的弹框行为，故无需做能力探测
                    // （也不能用 `manualUpdate.length` 探测——可选参数不计入 length，两版都是 0）。
                    await api.manualUpdate({ confirm: true });
                } catch (err) {
                    console.error('[ACU-API] manualUpdate 调用失败:', err);
                    if (window.toastr) window.toastr.error('手动更新调用失败，请查看控制台。');
                }
            };

            // 仅当 V2 真正不可用时走旧 UI 回退；V2 路径中的任何异常都不再回退到 manualUpdate，
            // 否则会出现「新 UI 已打开 + 全选成功」之后误触发旧 UI 手动填表的串味。
            if (!apiV2 || typeof apiV2.open !== 'function') {
                await runLegacyManualUpdate();
                return;
            }

            // V2 优先路径：打开工作台 → 切到填表工作台页 → 静默点「全选」→ 点「一键追平所选表未填楼层」。
            try {
                await apiV2.open();
            } catch (openErr) {
                console.warn('[ACU-API] V2 open 失败，回退旧 UI 手动填表:', openErr);
                await runLegacyManualUpdate();
                return;
            }

            const root0 = doc.getElementById('acu-app-v2');
            if (root0 && root0.style.display === 'none') root0.style.display = '';

            // 0) 基础模式兼容：基础模式(isBasicMode)下只有 basic-config 页可见，form-fill 页/
            //    「全选」/「一键追平」按钮都不可达。优化：单轮轮询**同时**找 form-fill 与
            //    「切换到高手模式」按钮——基础模式下 form-fill 永不出现,若只先试 form-fill
            //    会白等满 30 次(3s)才去识别模式;合并轮询任一出现即处理,基础模式立即切换。
            //    注:切换会持久化用户模式为 advanced(DB persist),属预期副作用。
            let okNav = null;
            let modeBtnEl = null;
            {
                let i = 0;
                const rootEl = () => doc.getElementById('acu-app-v2') || doc;
                while (i < 30 && !okNav && !modeBtnEl) {
                    const rt = rootEl();
                    okNav = rt.querySelector('button[data-page-id="form-fill"]');
                    if (okNav) { okNav.click(); break; } // 高手模式:命中即点导航切到填表工作台页
                    modeBtnEl = findButtonByExactText(rt, ['切换到高手模式'], []);
                    if (!okNav && !modeBtnEl) { await new Promise(r => setTimeout(r, 100)); i++; }
                }
            }
            if (modeBtnEl) {
                // 基础模式：点「切换到高手模式」（toggleMode），再等 form-fill 出现
                modeBtnEl.click();
                okNav = await waitAndClick((rt) => rt.querySelector('button[data-page-id="form-fill"]'), 30, false);
            }

            // 1) 切到填表工作台页（侧边栏 button[data-page-id="form-fill"] 触发 setActivePage）
            if (!okNav) {
                if (window.toastr) window.toastr.info('已打开数据库工作台，请在「填表工作台」页点「一键追平」按钮。', '', { timeOut: 3500 });
                return;
            }
            // 给 form-fill 页 mount + 选择器渲染留时间
            await new Promise(r => setTimeout(r, 350));

            // 2) 静默全选：填表工作台手动填表面板里的「全选」按钮（精确等值匹配）
            const okSel = await waitAndClick((rt) => findButtonByExactText(rt, ['全选'], []), 25, false);
            if (!okSel) console.warn('[ACU-API] 未找到「全选」按钮，将直接尝试追平（可能被「未选择表格」拦下）。');

            // 给 Vue 响应式把 selectedManualTableKeys 传到追平按钮 disabled 绑定上留时间
            await new Promise(r => setTimeout(r, 250));

            // 3) 点「一键追平所选表未填楼层」；显式排除「执行手动填表」按钮（否则 includes 会误命中）
            //    追平按钮文案在忙时显示「追平中...」，此时 disabled，需等到非忙态可点。
            const okCatch = await waitAndClick((rt) => findButtonByExactText(rt, CATCHUP_LABELS, ['执行手动填表']), 30, true);
            if (okCatch) {
                if (window.toastr) window.toastr.info('已在数据库工作台全选表格并点了追平，请在弹出的确认框里确认。', '', { timeOut: 3000 });
                // 追平（runManualCatchUp）成功**不触发** _notifyTableUpdate / _notifyTableFillStart，
                // 前端拿不到任何刷新信号 → 选项表/表格停在旧数据。这里启动追平完成检测轮询：
                // 每 1.5s 轻量指纹比对 DB 数据，连续 3 次稳定判定追平结束，随后强制重拉+重渲染。
                // 注意：timer/状态必须是模块级单例，防止连点多个 setInterval 并存导致双 finishCatchup。
                const CATCHUP_POLL_MS = 1500;
                const CATCHUP_STABLE_N = 3;
                const CATCHUP_MAX_MS = 10 * 60 * 1000; // 10 分钟硬上限
                const apiDB = core.getDB();
                // stopCatchupPoll 为模块级定义（见 IIFE 顶层），此处直接引用
                // 追平按钮从点下去起（生成计划、等用户在确认框里点确认、真正写入）一直是 disabled，
                // 按钮还忙就不算「稳定」——否则用户读确认框超过 4.5 秒，这里就先报「追平完成」并停掉实时刷新。
                const catchupBtn = okCatch;
                const catchupBtnBusy = () => !!(catchupBtn && catchupBtn.isConnected && catchupBtn.disabled);
                let catchupSawChange = false;
                const finishCatchup = (saved) => {
                    if (!catchupTimer) return; // 已结束（幂等守卫）
                    stopCatchupPoll();
                    // 从头到尾数据没变（用户在确认框点了取消 / 所选表已是最新）：数据库自己会提示，这里不再报「追平完成」
                    if (saved && !catchupSawChange) return;
                    // 追平结束：清缓存 + 强制重拉 + 重渲染（含选项表），并把当前态存为新基线
                    cachedTableData = null;
                    lastRawTableRef = null;
                    lastTableSetFingerprint = '';
                    currentDiffMap.clear();
                    // 追平结束全量重拉：行下标已重排，清按旧下标的待删/选中态防删错行
                    pendingDeletes.clear();
                    pendingDeleteRowIds.clear();
                    selectedRows.clear();
                    try { const d = getTableData(true); if (d) saveSnapshot(d); } catch (e) { console.error('[ACU] 追平结束重拉失败:', e); }
                    try { renderInterface(true); } catch (e) { console.error('[ACU] 追平结束刷新失败:', e); }
                    if (window.toastr) window.toastr.success(saved ? '追平完成，数据已刷新。' : '追平结束，数据已刷新。', '', { timeOut: 2500 });
                };
                // 连点保护：新点击先停掉旧轮询;同时停填表轮询(双向互斥,防 1.5s+2s 叠加重建)
                stopCatchupPoll();
                stopFillPoll();
                catchupStable = 0;
                catchupStartTs = Date.now();
                // 首 tick 前先同步采样基线，避免把"追平刚开始还没写"误判为稳定
                try {
                    if (apiDB && typeof apiDB.exportTableAsJson === 'function') {
                        catchupLastFp = lightFingerprint(apiDB.exportTableAsJson());
                    }
                } catch (_) { /* 采样失败，下一 tick 补基线 */ }
                catchupTimer = setInterval(() => {
                    try {
                        if (Date.now() - catchupStartTs > CATCHUP_MAX_MS) { finishCatchup(false); return; }
                        if (inEditingContext()) return; // 用户编辑/弹窗打开中不打扰
                        if (!apiDB || typeof apiDB.exportTableAsJson !== 'function') { stopCatchupPoll(); return; }
                        const fp = lightFingerprint(apiDB.exportTableAsJson());
                        if (catchupLastFp !== null && fp !== catchupLastFp) {
                            catchupStable = 0; // 数据还在变：追平进行中
                            catchupSawChange = true;
                            // 即时刷新：追平/填表后前端不即时刷新是用户反馈的痛点——DB 追平不调
                            // _notifyTableUpdate(契约),这里数据一变就 renderInterface(true) 让用户实时看到
                            // 追平写入的楼层;性能由 P1-1 按表克隆兜底(只克隆变化的 sheet,非全表)。
                            // 与 fillPoll 的「变化即刷新」语义对齐,追平结束无需再等稳定窗口才刷新。
                            lastRawTableRef = null;
                            lastTableSetFingerprint = '';
                            lastTableDataRefreshed = true;
                            // 追平写入会增删行：按旧下标的待删/选中态失效，防止确认删除删错行
                            pendingDeletes.clear();
                            pendingDeleteRowIds.clear();
                            selectedRows.clear();
                            try { renderInterface(true); } catch (e) { console.error('[ACU] 追平即时刷新失败:', e); }
                        } else if (catchupBtnBusy()) {
                            catchupStable = 0; // 计划/确认框/写入还没结束
                        } else {
                            catchupStable++;
                            if (catchupStable >= CATCHUP_STABLE_N) { finishCatchup(true); return; }
                        }
                        catchupLastFp = fp;
                    } catch (e) { console.error('[ACU] 追平轮询 tick 异常:', e); }
                }, CATCHUP_POLL_MS);
                // 兜底：若 10 分钟没到（被 stop 或异常），确保不悬挂。
                // 单例 timer：新点击先 stop（clearTimeout），旧兜底不会误终止新轮询。
                if (catchupFallbackTimer) clearTimeout(catchupFallbackTimer);
                catchupFallbackTimer = setTimeout(() => { finishCatchup(false); }, CATCHUP_MAX_MS + 2000);
            } else {
                if (window.toastr) window.toastr.warning('未找到追平按钮，请在「填表工作台」页手动点击「一键追平」按钮。', '', { timeOut: 3500 });
            }
        });

        $('#send_but').off('click.acu_opt_hide').on('click.acu_opt_hide', function() {
             suppressOptionsForSend();
        });
        $('#send_textarea').off('keydown.acu_opt_hide').on('keydown.acu_opt_hide', function(e) {
             if (e.key !== 'Enter' || e.shiftKey) return;
             // 回车不一定是发送：手机上酒馆默认「回车换行」，输入法选字时的回车也不发送。
             // 以前只要按回车就先把选项藏起来，这两种情况下消息没发出去，选项却要等到下一次生成结束才回来。
             // 酒馆自己的判断挂在 document 上（比这里晚执行），它真要发送时会 preventDefault
             // （RossAscends-mods.js 的 processHotkeys）；所以等这次按键分发完，看默认行为有没有被取消。
             const ev = e.originalEvent || e;
             if (ev.isComposing || e.keyCode === 229) return;
             setTimeout(() => { if (ev.defaultPrevented) suppressOptionsForSend(); }, 0);
        });
        
        $('.acu-opt-btn').off('click').on('click', function(e) {
             e.preventDefault(); e.stopPropagation();
             $(this).blur();
             const val = decodeURIComponent($(this).data('val'));
             const config = getConfig();
             
             let win = window.parent || window;
             let parentDoc = win.document;
             let ta = parentDoc.getElementById('send_textarea');

             if(ta) {
                 ta.value = (ta.value || '') + val;
                 ta.dispatchEvent(new Event('input', { bubbles: true }));
                 ta.dispatchEvent(new Event('change', { bubbles: true }));
                 if (!config.clickOptionToAutoSend) ta.focus();
                 
                 if (config.clickOptionToAutoSend) {
                     suppressOptionsForSend();

                     const sendBtn = parentDoc.getElementById('send_but');
                     if(sendBtn) sendBtn.click();
                 }
             }
             // 悬浮球形态：选好选项后窗口收回球里，免得挡住输入框
             if (isFloatMode()) closeFloat();
        });

        bindDataAreaEvents();
    };
    
    const showQuickView = (row, headers, tableName, titleColIdx) => {
        const { $ } = getCore();
        const config = getConfig();
        $('.acu-quick-view-overlay').remove();
        const codeIdx = headers.findIndex(h => h && (String(h).includes('编码') || String(h).includes('索引')));
        const savedStyles = getTableStyles();
        const currentStyle = savedStyles[tableName] || 'list';

        let gridHtml = ''; let fullHtml = '';
        padRowToHeaders(row, Array.isArray(headers) ? headers.length : 0).forEach((cell, cIdx) => {
             if (cIdx > 0) {
                const headerName = headers[cIdx] || `属性${cIdx}`;
                const cellStr = cellText(cell);
                const displayCell = cellStr.trim();
                if (displayCell === 'auto_merged') return;
                const escHeader = escapeHtml(headerName);
                const escCell = escapeHtml(displayCell);
                const contentHtml = escCell;
                
                if (currentStyle === 'list' || codeIdx > 0) {
                     fullHtml += `<div class="acu-cell acu-inline-item" style="cursor:default"><div class="acu-inline-label">${escHeader}</div><div class="acu-inline-value">${contentHtml}</div></div>`;
                } else {
                     if (cellStr.length > 50) {
                        fullHtml += `<div class="acu-cell acu-full-item" style="cursor:default"><div class="acu-full-label">${escHeader}</div><div class="acu-full-value">${escCell}</div></div>`;
                     } else {
                        gridHtml += `<div class="acu-cell acu-grid-item" style="cursor:default"><div class="acu-grid-label">${escHeader}</div><div class="acu-grid-value">${contentHtml}</div></div>`;
                     }
                }
             }
        });
        
        const html = `
            <div class="acu-quick-view-overlay${overlayThemeClass(config.theme)}">
                <div class="acu-quick-view-card acu-theme-${config.theme}" style="--acu-font-size: ${config.fontSize}px; font-size: ${config.fontSize}px; --acu-text-max-height:${config.limitLongText!==false?'80px':'none'}; --acu-text-overflow:${config.limitLongText!==false?'auto':'visible'}">
                     <div class="acu-quick-view-header">
                        <span><i class="fa-solid ${getIconForTableName(tableName)}"></i> ${escapeHtml(row[(titleColIdx !== undefined && titleColIdx !== null) ? titleColIdx : 1] || '详情')}</span>
                        <button class="acu-header-btn" id="qv-close"><i class="fa-solid fa-times"></i></button>
                     </div>
                     <div class="acu-quick-view-body">
                          ${gridHtml ? `<div class="acu-card-main-grid">${gridHtml}</div>` : ''}
                          ${fullHtml ? `<div class="acu-card-full-area">${fullHtml}</div>` : ''}
                     </div>
                </div>
            </div>
        `;
        $('body').append(html); bindScrollFade($('.acu-quick-view-body'));
        
        const close = () => $('.acu-quick-view-overlay').remove();
        $('#qv-close').click(close);
        $('.acu-quick-view-overlay').click((e) => {
             if ($(e.target).hasClass('acu-quick-view-overlay')) close();
        });
    };

    // 退出排序模式后的重绘：排序期间漏掉过数据通知就按通知补刷新（重拉、推进高亮），否则照旧用缓存重绘
    const renderAfterOrderMode = () => {
        const missed = updateMissedWhileOrdering;
        updateMissedWhileOrdering = null;
        if (missed) UpdateController.handleUpdate(null, missed.meta);
        else renderInterface(false);
    };

    const toggleOrderEditMode = () => {
        if (isEditingOrder) {
            const { $ } = getCore();
            const newOrder = [];
            $('.acu-nav-tabs-area .acu-nav-btn').each(function() { const t = $(this).attr('data-table'); if(t && t!==TAB_DASHBOARD) newOrder.push(t); });
            // 这次页面上没有按钮的表（被隐藏的、别的角色卡才有的）按原来的相对顺序接在后面。
            // V17.8.9 及以前只留当前聊天里有的表：在 A 卡排好顺序，到表格不同的 B 卡再排一次，A 卡的顺序就没了。
            (getSavedTableOrder() || []).forEach(n => { if (typeof n === 'string' && !newOrder.includes(n) && newOrder.length < 500) newOrder.push(n); });
            saveTableOrder(newOrder);
            const newActionOrder = [];
            $('.acu-nav-actions-area .acu-action-btn').each(function() { if(this.id) newActionOrder.push(this.id); });
            saveActionOrder(newActionOrder);
            isEditingOrder = false;
            renderAfterOrderMode();
            return;
        } else {
            isEditingOrder = true;
            updateMissedWhileOrdering = null;
        }
        renderInterface(false);
    };

    const initSortable = () => {
        const { $ } = getCore();
        let selectedEl = null;

        const setup = (selector) => {
             const $items = $(selector);

             $items.attr('draggable', false);
             $items.css('cursor', 'pointer');

             $items.off('dragstart dragend dragover drop touchstart touchmove touchend click.swap');

             $items.on('click.swap', function(e) { 
                 e.preventDefault();
                 e.stopPropagation();

                 const $this = $(this);

                 if (selectedEl === this) {
                     $this.css({ 'border-color': '', 'box-shadow': '', 'transform': '' }); 
                     selectedEl = null;
                     return;
                 }

                 if (!selectedEl) {

                     selectedEl = this;
                     $this.css({ 'border-color': '#e74c3c', 'box-shadow': '0 0 8px rgba(231, 76, 60, 0.4)', 'transform': 'scale(1.05)' });
                 } else {

                     const $src = $(selectedEl);
                     const $dest = $this;

                     if ($src.parent()[0] === $dest.parent()[0]) {
                        const $siblings = $dest.parent().children();
                        const srcIdx = $siblings.index($src);
                        const targetIdx = $siblings.index($dest);

                        if (srcIdx < targetIdx) {
                            $dest.after($src);
                        } else {
                            $dest.before($src);
                        }
                     }

                     $src.css({ 'border-color': '', 'box-shadow': '', 'transform': '' });
                     selectedEl = null;
                 }
             });
        };

        setup('.acu-nav-tabs-area .acu-nav-btn');
        setup('.acu-nav-actions-area .acu-action-btn');
    };

    // 在表尾插入一行空行（单元格菜单「插入新行」、空表面板「新增一行」共用）。
    const insertBlankRow = async (tableKey, tableName) => {
        // insertRow 直连 DB API，不经过 saveDataToDatabaseImpl，需在此单独过闸门。
        if (!isTableEditAllowed()) { notifyEditBlocked(); return; }
        const rawData = getTableData();
        if (rawData && rawData[tableKey]?.content) {
            const sheet = rawData[tableKey];
            const headers = sheet.content[0] || [];
            const colCount = headers.length || 2;
            // 不再伪造 row_id（在 SQLite 存储模式下 row_id 是主键，伪造会触发静默写入失败）。
            // 改为构造以列名为键的数据对象交给 DB 的 insertRow，让 DB 自行处理主键与持久化。
            const newRowObj = {};
            for (let c = 0; c < colCount; c++) {
                const colName = headers[c];
                if (!colName) continue;
                // row_id 列跳过，交给 DB 自增；其余列置空。
                // 只认 row_id/首列——正则匹配「编号」会误跳「道具编号」等合法业务列。
                if (c === 0 || colName === 'row_id' || colName === 'row_id ') continue;
                newRowObj[colName] = '';
            }
            const api = getCore().getDB();
            const hasInsertApi = !!(api && typeof api.insertRow === 'function');
            if (window.toastr) window.toastr.info('正在插入新行...');
            let ok = false;
            try {
                if (hasInsertApi) {
                    const result = await api.insertRow(tableName, newRowObj);
                    ok = (result !== false && result !== -1 && result !== null && result !== undefined);
                }
            } catch (e) { console.warn('[ACU-API] insertRow 调用失败:', e); ok = false; }
            // 有 insertRow 时 DB 已拒绝本次精确写，不得降级全量 data_replace；
            // 直接报告失败，避免全量保存路径再弹一条互相矛盾的 toast。
            if (!ok && hasInsertApi) {
                if (window.toastr) window.toastr.error('插入新行失败：数据库未接受本次写入，请稍后重试。');
                return;
            }
            // 仅当旧库完全没有 insertRow 时才允许全量保存兜底；位置语义对齐 DB
            // insertRow（始终表尾 push），不伪造 row_id。
            if (!ok) {
                const newRow = headers.map(() => '');
                sheet.content.push(newRow);
                let savedOk = false;
                try { savedOk = (await saveDataToDatabase(rawData, false)) === true; } catch (e) { console.warn('[ACU-API] 兜底保存异常:', e); }
                if (!savedOk) {
                    sheet.content.pop(); // 保存失败:回滚幻影行,避免缓存残留
                    if (window.toastr) window.toastr.error('插入新行失败，已回滚。');
                    return;
                }
            } else {
                // 成功路径：让 DB 的更新回调驱动刷新，无需手动 render。
            }
        }
    };

    const showCellMenu = (e, cell) => {
        const { $ } = getCore();
        $('.acu-cell-menu, .acu-menu-backdrop').remove();
        const backdrop = $('<div class="acu-menu-backdrop"></div>');
        $('body').append(backdrop);
        const rowIdx = parseInt($(cell).data('row'));
        const colIdx = parseInt($(cell).data('col'));
        const tableKey = $(cell).data('key');
        const tableName = $(cell).attr('data-tname');
        const content = readCellValue(cell, rowIdx, colIdx, tableKey);
        const config = getConfig();
        const deleteKey = `${tableName}-row-${rowIdx}`;

        const menu = $(`
            <div class="acu-cell-menu acu-theme-${config.theme}">
                <div class="acu-cell-menu-item" id="act-edit"><i class="fa-solid fa-pen"></i> 编辑内容</div>
                <div class="acu-cell-menu-item" id="act-edit-card"><i class="fa-solid fa-edit"></i> 整体编辑</div>
                <div class="acu-cell-menu-item" id="act-insert" style="color:#2980b9"><i class="fa-solid fa-plus"></i> 插入新行</div>
                ${pendingDeletes.has(`${tableName}-row-${rowIdx}`) ? `<div class="acu-cell-menu-item" id="act-restore" style="color:#27ae60;"><i class="fa-solid fa-undo"></i> 恢复整行</div>` : `<div class="acu-cell-menu-item" id="act-delete"><i class="fa-solid fa-trash"></i> 删除整行</div>`}
                <div class="acu-cell-menu-item" id="act-close"><i class="fa-solid fa-times"></i> 关闭菜单</div>
            </div>
        `);
        $('body').append(menu);
        const mWidth = menu.outerWidth();
        const mHeight = menu.outerHeight();
        const winWidth = $(window).width();
        const winHeight = $(window).height();

        let left = e.clientX + 5;
        let top = e.clientY + 5;

        if (left + mWidth > winWidth) {
            left = e.clientX - mWidth - 5;
        }

        if (top + mHeight > winHeight) {
            top = e.clientY - mHeight - 5;
        }
        
        if (left < 0) left = 0;
        if (top < 0) top = 0;

        menu.css({ top: top + 'px', left: left + 'px' });
        const closeAll = () => { menu.remove(); backdrop.remove(); };
        backdrop.on('click', function(e) { e.stopPropagation(); closeAll(); });
        menu.find('#act-close').click(closeAll);



        menu.find('#act-delete').click(() => {
            closeAll();
            pendingDeletes.add(deleteKey);
            pendingDeleteRowIds.set(deleteKey, readRowId(tableKey, rowIdx));
            const $card = $(`.acu-data-card[data-row-key="${CSS.escape(tableName)}-${rowIdx}"]`);
            if ($card.length && $card.find('.acu-badge-pending').length === 0) {
                $card.prepend('<div class="acu-badge-pending">待删除</div>');
            }
            updateDynamicActionButton();
        });
        menu.find('#act-restore').click(() => {
            closeAll();
            pendingDeletes.delete(deleteKey);
            pendingDeleteRowIds.delete(deleteKey);
            const $card = $(`.acu-data-card[data-row-key="${CSS.escape(tableName)}-${rowIdx}"]`);
            $card.find('.acu-badge-pending').remove();
            updateDynamicActionButton();
        });

        menu.find('#act-edit').click(() => { 
            closeAll();
            // 打开弹窗时锚定身份：弹窗挂在 body 上，DB 通知重建 wrapper 不会销毁它，
            // 期间若发生行增删或列位移，弹窗里的下标就指向了别的行/列。
            const identityRowId = readRowId(tableKey, rowIdx);
            let identityHeader = null;
            try {
                const h = cachedTableData && tableKey ? cachedTableData[tableKey]?.content?.[0] : null;
                identityHeader = Array.isArray(h) ? cellText(h[colIdx]) : null;
            } catch (_) { identityHeader = null; }
            showEditDialog(content, async (newVal) => {
                const $cell = $(cell);
                // 单元格不再存 data-val，模型以 content[rowIdx+1][colIdx] 为准。
                // 缓存同步挪到下面紧邻持久化处做，这样失败回滚能一并撤回，
                // 否则 save 静默失败时缓存里会一直留着 DB 拒绝掉的值。

                // 身份闸门：确认目标行/列仍是打开弹窗时那一行/列，否则放弃本次写入。
                const ident = verifyRowIdentity(tableKey, rowIdx, identityRowId, colIdx, identityHeader);
                if (!ident.ok) {
                    cachedTableData = null; lastRawTableRef = null; lastTableSetFingerprint = '';
                    try { renderInterface(true); } catch (_) {}
                    if (window.toastr) window.toastr.warning(`${ident.reason}，已放弃本次编辑，请重新打开后修改。`);
                    return;
                }

                // 值未变则一律不写。原先无判据：空保存也会让 DB 走一次全量聊天回放 + 世界书重建
                // + 固定 await 800ms，并把 NULL 空单元格改写成 ''（DB 写侧不归一化）；
                // 更实际的危害是它必发的通知会经 handleUpdate 清掉用户已勾选的待删/选中状态。
                // 仅在**确实读到模型旧值**时才短路，读不到就照旧走写入，避免把合法写入误吞。
                let modelOldVal;
                let modelReadable = false;
                try {
                    const cur = getTableData(false) || cachedTableData;
                    const mRow = cur && tableKey ? cur[tableKey]?.content?.[rowIdx + 1] : null;
                    if (Array.isArray(mRow) && colIdx >= 0 && colIdx < mRow.length) {
                        modelOldVal = mRow[colIdx];
                        modelReadable = true;
                    }
                } catch (_) { modelReadable = false; }
                if (modelReadable && cellText(modelOldVal) === cellText(newVal)) return;

                let $displayTarget = $cell;
                if ($cell.hasClass('acu-grid-item')) $displayTarget = $cell.find('.acu-grid-value');
                else if ($cell.hasClass('acu-full-item')) $displayTarget = $cell.find('.acu-full-value');
                else if ($cell.hasClass('acu-inline-item')) $displayTarget = $cell.find('.acu-inline-value');
                else if ($cell.hasClass('acu-editable-title')) $displayTarget = $cell;

                $displayTarget.text(newVal);
                $displayTarget.addClass('acu-highlight-changed');

                const rawData = getTableData();
                if (rawData && rawData[tableKey]?.content[rowIdx + 1]) {
                      const oldVal = rawData[tableKey].content[rowIdx + 1][colIdx];
                      // 先暂存乐观写入的标记，失败时连同 cachedTableData 一起回滚
                      const cacheSheet = cachedTableData && tableKey ? cachedTableData[tableKey] : null;
                      if (cacheSheet && Array.isArray(cacheSheet.content) && cacheSheet.content[rowIdx + 1]) {
                          cacheSheet.content[rowIdx + 1][colIdx] = newVal;
                      }
                      rawData[tableKey].content[rowIdx + 1][colIdx] = newVal;
                      const ok = await saveDataToDatabase(rawData, true, {
                          type: 'cell_edit',
                          tableName: tableName,
                          rowIndex: rowIdx,
                          colIndex: colIdx,
                          newValue: newVal
                      });
                      if (ok === false) {
                          // 保存失败：回滚上游数据与乐观写入的缓存，防止显示与 DB 持久分歧
                          try { rawData[tableKey].content[rowIdx + 1][colIdx] = oldVal; } catch (_) {}
                          try { if (cacheSheet && cacheSheet.content[rowIdx + 1]) cacheSheet.content[rowIdx + 1][colIdx] = oldVal; } catch (_) {}
                          cachedTableData = null;
                          lastRawTableRef = null;
                          lastTableSetFingerprint = '';
                          renderInterface(true);
                          if (window.toastr) window.toastr.error('保存失败，已回滚并刷新。');
                      } else {
                          patchSnapshotCell(tableKey, rowIdx, colIdx, newVal);
                      }
                } 
            });
        });
        menu.find('#act-insert').click(async () => {
            closeAll();
            await insertBlankRow(tableKey, tableName);
        });

        menu.find('#act-edit-card').click(() => {
            closeAll();
            const rawData = getTableData();
            if (rawData && rawData[tableKey]) {
                const headers = rawData[tableKey].content[0];
                const row = rawData[tableKey].content[rowIdx + 1];
                if (row) {
                    showCardEditModal(row, headers, tableName, rowIdx, tableKey);
                }
            }
        });
    };

    const showCardEditModal = (row, headers, tableName, rowIndex, tableKey) => {
        const { $ } = getCore();
        const config = getConfig();
        const rawData = getTableData();
        let displayRow = row;
        if (rawData && rawData[tableKey] && rawData[tableKey].content[rowIndex + 1]) {
            displayRow = rawData[tableKey].content[rowIndex + 1];
        }
        // 打开弹窗这一刻锚定行身份。必须在打开时取：DB 若已发过通知，handleUpdate 会清缓存并
        // 重建 wrapper（弹窗挂在 body 上不受影响），到保存时再取就只会比对"刷新后 vs 刷新后"，
        // 闸门恒过。openHeaders 同样冻结打开时的表头，用于列位移比对。
        const openRowId = readRowId(tableKey, rowIndex);
        const openHeaders = Array.isArray(headers) ? headers.slice() : [];

        displayRow = padRowToHeaders(displayRow, Array.isArray(headers) ? headers.length : 0);
        const inputsHtml = displayRow.map((cell, idx) => {
            if (idx === 0) return '';
            const headerName = headers[idx] || `Column ${idx}`;
            // 用 cellText 而非 `cell || ''`：后者会把 0 / false 这类合法值当成空。
            const val = cellText(cell);
            return `
                <div class="acu-card-edit-field">
                    <label class="acu-card-edit-label">${escapeHtml(headerName)}</label>
                    <textarea class="acu-card-edit-input" data-col="${idx}" spellcheck="false">${escapeHtml(val)}</textarea>
                </div>`;
        }).join('');

        const dialog = $(`
            <div class="acu-edit-overlay${overlayThemeClass(config.theme)}">
                <div class="acu-edit-dialog acu-theme-${config.theme}">
                    <div class="acu-edit-title">整体编辑 (#${rowIndex + 1})</div>
                    <div class="acu-settings-content" style="flex:1; overflow-y:auto;">
                        ${inputsHtml}
                    </div>
                     <div class="acu-dialog-btns">
                        <button class="acu-dialog-btn" id="dlg-card-cancel"><i class="fa-solid fa-times"></i> 取消</button>
                        <button class="acu-dialog-btn acu-btn-confirm" id="dlg-card-save" style="color:var(--acu-highlight)"><i class="fa-solid fa-check"></i> 保存</button>
                    </div>
                </div>
            </div>
        `);
        $('body').append(dialog); bindScrollFade(dialog.find('.acu-card-edit-input'));

        dialog.find('textarea').each(function () {
            this.style.height = 'auto';
            this.style.height = (this.scrollHeight + 2) + 'px';
        }).on('input', function () {
            this.style.height = 'auto';
            this.style.height = (this.scrollHeight + 2) + 'px';
        });

        const closeDialog = () => dialog.remove();
        dialog.find('#dlg-card-cancel').click(closeDialog);

        dialog.find('#dlg-card-save').click(async () => {
            // 身份闸门：弹窗挂在 body 上，DB 通知重建 wrapper 不会销毁它。期间若行被增删
            // 或列被插入/删除，捕获的 rowIndex 与表头会指向别的行/列（updateRow 按列名
            // 寻址，列名错配会静默写进另一列且 DB 返回 true）。
            // 比对基准是【打开时】冻结的 openRowId / openHeaders —— 若在保存时才取 row_id，
            // DB 已发通知的场景下会比成"刷新后 vs 刷新后"，闸门恒过。
            // 复验基准同样取自 DB 活引用（理由见 readLiveTableData）：缓存克隆可能因
            // 「同 key 整表原地替换」而陈旧，拿它比对等于「刷新后 vs 刷新后」，闸门恒过。
            const freshData = readLiveTableData() || getTableData(true);
            const freshHeaders = (freshData && tableKey && Array.isArray(freshData[tableKey]?.content?.[0]))
                ? freshData[tableKey].content[0] : null;
            let identityBroken = false;
            if (openRowId) {
                const r = freshData && tableKey ? freshData[tableKey]?.content?.[rowIndex + 1] : null;
                if (!Array.isArray(r) || r[0] == null || String(r[0]) !== openRowId) identityBroken = true;
            }
            if (!identityBroken && Array.isArray(freshHeaders)) {
                // 任一输入框对应列的表头与打开时不一致即判定列已位移
                for (let i = 0; i < displayRow.length; i++) {
                    if (i === 0) continue;
                    if (cellText(freshHeaders[i]) !== cellText(openHeaders[i])) { identityBroken = true; break; }
                }
            }
            if (identityBroken) {
                closeDialog();
                cachedTableData = null; lastRawTableRef = null; lastTableSetFingerprint = '';
                try { renderInterface(true); } catch (_) {}
                if (window.toastr) window.toastr.warning('数据已更新，目标行/列已变化，已放弃本次编辑，请重新打开后修改。');
                return;
            }
            const currentData = getTableData();
            if (currentData && currentData[tableKey]) {
                const currentRow = currentData[tableKey].content[rowIndex + 1];
                if (!Array.isArray(currentRow)) { closeDialog(); return; } // 并发删行/脏数据守卫
                let hasChanges = false;
                let updateObj = {};
                const oldRow = currentRow.slice(); // 保存失败时的回滚基线
                // ── 第一段：只收集改动并校验列名，不写任何东西 ──
                // 两类必须拒提交的列名（都在 DB 侧核实过，非猜测）：
                // ① 空表头：updateRow 按列名寻址，无名列写不进去。原先 `if (openHeaders[colIdx])`
                //    直接跳过该列，但同行其它列仍会提交并返回 true → 前端弹「保存成功」，
                //    用户这一列的改动被静默还原。
                // ② 与 DB 提交选项同名的列：table-crud-api.ts 的 parseMutationOptions_ACU(options, rowData)
                //    会从**数据对象的键**里读 isImportMode → skipChatSave、skipNotify/silent → skipNotify。
                //    于是一列叫 `silent` 且格子里填了 true/1/yes，就会把这次普通编辑降级成
                //    "只改运行时不落盘"甚至"连通知都不发"，而前端照旧弹「保存成功」。
                //    updateCell 不受影响（它不传 rowData），所以只需守这条路径。
                const RESERVED_OPTION_KEYS = ['isimportmode', 'skipnotify', 'silent'];
                const pendingWrites = [];
                let rejectReason = '';
                dialog.find('textarea').each(function () {
                    const colIdx = parseInt($(this).data('col'));
                    const newVal = $(this).val();
                    // 用 cellText 归一：DB 空单元格是 null，String(null)==="null" 会让
                    // 「空单元格 + 未修改」被误判为有改动并把 "" 当新值写回。
                    if (cellText(currentRow[colIdx]) !== cellText(newVal)) {
                        const rawHeader = openHeaders[colIdx];
                        // 只用于判空/判撞名；真正提交的键仍是原始表头文本（不 trim），
                        // 保持与改动前一致的列名解析行为。
                        const header = cellText(rawHeader).trim();
                        if (!header) {
                            rejectReason = `第 ${colIdx + 1} 列没有可用列名，无法按列名定位写入`;
                            return false;
                        }
                        if (RESERVED_OPTION_KEYS.indexOf(header.toLowerCase()) >= 0) {
                            rejectReason = `列名「${header}」与数据库的提交选项同名，从面板写入会被误判为提交参数`;
                            return false;
                        }
                        hasChanges = true;
                        pendingWrites.push({ colIdx, newVal, key: rawHeader });
                    }
                });
                if (rejectReason) {
                    // 拒绝提交：不关弹窗、不写缓存、不发通知，用户可改完再存。
                    if (window.toastr) window.toastr.error(`${rejectReason}，已放弃本次保存。`);
                    return;
                }
                // ── 第二段：校验通过后统一落笔 ──
                for (const w of pendingWrites) {
                    currentRow[w.colIdx] = w.newVal;
                    // 用打开时冻结的表头，保证写入的列名与闸门校验的列名同源
                    updateObj[w.key] = w.newVal;
                }
                if (hasChanges) {
                    const ok = await saveDataToDatabase(currentData, false, {
                        type: 'row_edit',
                        tableName: tableName,
                        rowIndex: rowIndex,
                        updateObj: updateObj
                    });
                    if (ok === false) {
                        // 保存失败：回滚就地写入，并清缓存强制重拉，防止脏缓存假数据（对齐 cell_edit 回滚语义）
                        try {
                            const sheet = currentData[tableKey];
                            if (Array.isArray(sheet.content[rowIndex + 1])) {
                                for (let ci = 0; ci < oldRow.length; ci++) sheet.content[rowIndex + 1][ci] = oldRow[ci];
                            }
                        } catch (_) {}
                        cachedTableData = null;
                        lastRawTableRef = null;
                        lastTableSetFingerprint = '';
                        renderInterface(true);
                        // 弹窗留着：里面是用户刚写的字，关掉就全没了（数据库正忙时会拒绝写入，过一会儿再点一次保存就行）
                        if (window.toastr) window.toastr.error('保存失败，表格没有改动。写的内容还在弹窗里，可以稍后再点一次保存。');
                        return;
                    }
                }
            }
            closeDialog();
        });
        bindBackdropClose(dialog, closeDialog);
    };

    const showEditDialog = (content, onSave) => {
        const { $ } = getCore();
        const config = getConfig();
        const dialog = $(`
            <div class="acu-edit-overlay${overlayThemeClass(config.theme)}">
                <div class="acu-edit-dialog acu-theme-${config.theme}">
                    <div class="acu-edit-title">编辑单元格内容</div>
                    <textarea class="acu-edit-textarea">${escapeHtml(content)}</textarea>
                     <div class="acu-dialog-btns">
                        <button class="acu-dialog-btn" id="dlg-cancel"><i class="fa-solid fa-times"></i> 取消</button>
                        <button class="acu-dialog-btn acu-btn-confirm" id="dlg-save"><i class="fa-solid fa-check"></i> 保存</button>
                    </div>
                </div>
            </div>
        `);
        $('body').append(dialog); bindScrollFade(dialog.find('.acu-edit-textarea'));

        const closeDialog = () => dialog.remove();
        dialog.find('#dlg-cancel').click(closeDialog);
        dialog.find('#dlg-save').click(() => { onSave(dialog.find('textarea').val()); closeDialog(); });
        bindBackdropClose(dialog, closeDialog);
    };

    
    
    // ───────── 角色卡分表开关（V17.9.1）─────────
    // 全局只放一份完整的表格模板，每张角色卡各自决定开哪几张：关掉的表数据库不再填、也不再发给 AI。
    // 源自独立的酒馆助手脚本「数据库·角色卡分表快捷开关」（Gemini Custom Helper），沿用它的存储键，原来记住的方案直接能用。
    // 做法：拿数据库的模板拼一份给「当前聊天」用（importTemplateFromData 的 scope:'chat'），全局模板一个字不动。
    // 关掉的表由数据库隐藏保留，再打开时数据会回来。并进来时改掉的几件事（都在数据库 2.2.2 上复现过）：
    //   · 以「当前聊天的模板」为底、只增减要开关的表。原来每次都从全局模板重拼，本聊天自己加的表、改过的说明和频率全丢；
    //   · 每次改动记着是给哪张卡、哪个聊天的，轮到它时人已经切走就作废，不会落到别的卡头上；
    //   · 数据库没接受（正在填表 / 报错）时开关弹回真实状态，也不记进这张卡的方案；
    //   · 模板自带的初始行照样交给数据库当种子，新聊天不会从空表开始。
    const CARD_SHEET_AUTO_DELAY_MS = 900;
    const CARD_SHEET_AUTO_RETRY_MS = 3000;
    const CARD_SHEET_AUTO_MAX_TRIES = 40;     // 数据库在填第一轮表时会一直忙，约两分钟内补上
    // 预设按表名认。同一张表在不同模板里叫法不同（「主角信息」/「主角信息表」），比较前去掉结尾的「表」
    const CARD_SHEET_STORY = [['全局数据'], ['主角信息'], ['重要角色', '重要人物'], ['纪要']];
    const CARD_SHEET_CORE = [...CARD_SHEET_STORY, ['主角技能', '技能']];
    const CARD_SHEET_STATE_TEXT = { on: '启用', freeze: '停更，数据保留', off: '已关闭' };

    const cardSheetToast = (type, msg, timeOut = 3500) => {
        try { if (window.toastr) window.toastr[type](String(msg), '', { timeOut }); } catch (e) { console.warn('[ACU-UI] 提示没弹出来:', e); }
    };
    const cloneJson = (v) => JSON.parse(JSON.stringify(v));
    const canonSheetName = (v) => cellText(v).normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

    // 现在开着的是哪张卡的哪个聊天。没有打开聊天时返回 null；hasChat = 里面已经有消息（没有消息时数据库不接受模板）
    const getCurrentCard = () => {
        let ctx = null;
        try { ctx = getHostCtx(); } catch (_) {}
        if (!ctx || isNoChatOpen(ctx)) return null;
        const chatId = cellText(typeof ctx.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : ctx.chatId);
        if (!chatId) return null;
        const base = { chatId, hasChat: Array.isArray(ctx.chat) && ctx.chat.length > 0 };
        if (ctx.groupId) {
            const g = Array.isArray(ctx.groups) ? ctx.groups.find(x => String(x && x.id) === String(ctx.groupId)) : null;
            return { ...base, key: `group::${ctx.groupId}`, name: (g && g.name) || '群聊' };
        }
        const id = ctx.characterId;
        const ch = (id === undefined || id === null || id === '') ? null : (ctx.characters && ctx.characters[Number(id)]);
        if (!ch) return null;
        const avatar = ch.avatar || ch.name || String(id);
        return { ...base, key: `char::${avatar}`, name: ch.name || avatar };
    };

    const sheetFrequency = (raw) => (raw && raw.updateConfig ? raw.updateConfig.updateFrequency : undefined);
    // 很老的模板里 0 表示「跟随全局」，数据库认 mate.updateConfigUiSentinel 来区分；先照它的规矩换成新写法，否则「停更」会被当成「跟随全局」
    const readTemplate = (scope) => {
        const tpl = getCore().getDB().getTableTemplate({ scope });
        if (!isPlainObj(tpl)) return null;
        const mate = isPlainObj(tpl.mate) ? tpl.mate : (tpl.mate = { type: 'chatSheets', version: 1 });
        const keys = Object.keys(tpl).filter(k => k.startsWith('sheet_') && isPlainObj(tpl[k]) && Array.isArray(tpl[k].content));
        if (mate.updateConfigUiSentinel !== -1) {
            keys.forEach((k) => {
                const uc = tpl[k].updateConfig;
                if (!isPlainObj(uc)) return;
                uc.uiSentinel = -1;
                ['contextDepth', 'updateFrequency', 'batchSize', 'skipFloors'].forEach((f) => { if (uc[f] === 0) uc[f] = -1; });
            });
            mate.updateConfigUiSentinel = -1;
        }
        const sheets = keys.map((key, i) => {
            const raw = tpl[key], order = Number(raw.orderNo);
            return { key, name: cellText(raw.name || key).trim(), canon: canonSheetName(raw.name || key), order: Number.isFinite(order) ? order : 1000 + i, raw };
        }).sort((a, b) => a.order - b.order);
        return { mate, sheets };
    };
    // 全局模板里的每张表对应当前聊天里的哪一张：先按名字（新聊天里数据库会重编 key），名字对不上再按 key（用户在本聊天里改了表名）
    const matchChatSheets = (globalSheets, chatSheets) => {
        const matched = new Map(), used = new Set();
        const take = (g, c) => { if (c && !used.has(c)) { matched.set(g.key, c); used.add(c); } };
        globalSheets.forEach(g => take(g, chatSheets.find(c => c.canon === g.canon)));
        globalSheets.forEach((g) => { if (!matched.has(g.key)) take(g, chatSheets.find(c => c.key === g.key && !used.has(c))); });
        return { matched, own: chatSheets.filter(c => !used.has(c)) };
    };
    // 全局模板里本来就停更的表，默认状态就是停更
    const defaultSheetState = (g) => (sheetFrequency(g.raw) === 0 ? 'freeze' : 'on');
    const readCardSheetView = () => {
        const globalTpl = readTemplate('global');
        if (!globalTpl || !globalTpl.sheets.length) return null;
        const chatTpl = readTemplate('chat') || globalTpl;
        const { matched, own } = matchChatSheets(globalTpl.sheets, chatTpl.sheets);
        const states = {};
        globalTpl.sheets.forEach((g) => {
            const c = matched.get(g.key);
            states[g.key] = !c ? 'off' : (sheetFrequency(c.raw) === 0 ? 'freeze' : 'on');
        });
        return { globalTpl, chatTpl, matched, own, states };
    };

    // ── 每张卡记住的方案 ──
    // 只记和默认不同的表；names 用来在换了全局模板、key 变了之后按名字对回来（旧脚本存的没有 names，是全部表都记）
    const savedCardStates = (cardKey, sheets) => {
        const entry = getCardSheetPlans().cards[cardKey];
        if (!isPlainObj(entry) || !isPlainObj(entry.states)) return null;
        const out = {};
        sheets.forEach((g) => {
            const byName = entry.names ? Object.keys(entry.names).find(k => canonSheetName(entry.names[k]) === g.canon) : undefined;
            const st = entry.states[byName === undefined ? g.key : byName];
            out[g.key] = (CARD_SHEET_STATE_TEXT[st] && (entry.names || st !== 'on')) ? st : defaultSheetState(g);
        });
        return out;
    };
    const rememberCardStates = (card, sheets, states) => {
        const plans = getCardSheetPlans();
        const old = plans.cards[card.key];
        const next = { cardName: card.name, states: {}, names: {}, updatedAt: Date.now() };
        // 换过全局模板：现在这份里没有的表，原来记的留着
        if (old && old.names) {
            Object.keys(old.names).forEach((k) => {
                if (sheets.some(g => g.key === k || g.canon === canonSheetName(old.names[k]))) return;
                next.states[k] = old.states[k];
                next.names[k] = old.names[k];
            });
        }
        sheets.forEach((g) => {
            if (states[g.key] === defaultSheetState(g)) return;
            next.states[g.key] = states[g.key];
            next.names[g.key] = g.name;
        });
        const cards = { ...plans.cards };
        if (Object.keys(next.states).length) cards[card.key] = next; else delete cards[card.key];
        return saveCardSheetPlans({ ...plans, cards });
    };
    const sameSheetStates = (sheets, a, b) => sheets.every(g => a[g.key] === b[g.key]);

    // 「检定建议表」关掉后，别的表的说明里那两句引用它的话也拿掉，免得 AI 去找一张不存在的表
    const CARD_SHEET_CHECK_NAME = '检定建议表';
    const dropCheckTableHints = (note) => note
        .replace(/\n?- 检定建议表只能引用本表或重要角色表中已存在的基础属性\/特有属性。/g, '')
        .replace(/检定建议表可引用本表的基础属性\/特有属性进行普通检定或对抗检定。/g, '');

    // 拼出要交给数据库的聊天模板。fresh = 对得上的表也换成全局模板里的写法（「重新同步」用）
    const buildCardSheetTemplate = (view, states, fresh) => {
        const { globalTpl, chatTpl, matched } = view;
        const checkOff = globalTpl.sheets.some(g => g.name === CARD_SHEET_CHECK_NAME && states[g.key] === 'off');
        const globalOf = new Map([...matched].map(([gKey, c]) => [c, globalTpl.sheets.find(g => g.key === gKey)]));
        const list = chatTpl.sheets.map(c => ({ c, g: globalOf.get(c) || null })).filter(x => !x.g || states[x.g.key] !== 'off');
        // 新打开的表插到它在全局模板里的前一张后面
        globalTpl.sheets.forEach((g, i) => {
            if (states[g.key] === 'off' || matched.has(g.key)) return;
            let at = 0;
            for (let p = i - 1; p >= 0 && !at; p--) at = list.findIndex(x => x.g === globalTpl.sheets[p]) + 1;
            list.splice(at, 0, { c: null, g });
        });
        const out = { mate: cloneJson(fresh ? globalTpl.mate : chatTpl.mate) };
        const names = [];
        list.forEach(({ c, g }, i) => {
            const copy = cloneJson((c && !(fresh && g)) ? c.raw : g.raw);
            // 对得上的表沿用聊天里的 key；新打开的用全局的，和聊天里别的表撞了就换一个（数据库会按表名重新定）
            let key = c ? c.key : g.key;
            while (out[key] || (!c && chatTpl.sheets.some(s => s.key === key))) key += '_n';
            copy.uid = key;
            copy.orderNo = i;
            // 聊天模板的 content 里可能带着当时的数据行，不能当模板交回去；初始行只取全局模板里的（数据库当种子用，已有数据的表不受影响）
            const head = copy.content[0] || ['row_id'];
            const rows = g && JSON.stringify(g.raw.content[0]) === JSON.stringify(head) ? g.raw.content.slice(1) : [];
            copy.content = [head, ...cloneJson(rows)];
            if (g) {
                if (!isPlainObj(copy.updateConfig)) copy.updateConfig = { uiSentinel: -1, contextDepth: -1, updateFrequency: -1, batchSize: -1, skipFloors: -1, groupId: -1 };
                const uc = copy.updateConfig;
                if (states[g.key] === 'freeze') uc.updateFrequency = 0;
                else if (uc.updateFrequency === 0) uc.updateFrequency = sheetFrequency(g.raw) || -1;
            }
            if (isPlainObj(copy.sourceData) && typeof copy.sourceData.note === 'string') {
                const full = g && g.raw.sourceData && typeof g.raw.sourceData.note === 'string' ? g.raw.sourceData.note : null;
                if (full !== null && copy.sourceData.note === dropCheckTableHints(full)) copy.sourceData.note = full;
                if (checkOff) copy.sourceData.note = dropCheckTableHints(copy.sourceData.note);
            }
            out[key] = copy;
            names.push(copy.name);
        });
        return { template: out, names };
    };

    // ── 关掉的表有没有被别的表的动态查询用到 ──
    const CARD_SHEET_QUERY_PATTERNS = [
        /\{\[sql\s+(["'])([\s\S]*?)\1(?:\s+as\s+\w+)?\s*\]\}/gi,
        /\{\[(db)\.([\s\S]*?)\]\}/gi,
        /<if\s+(?:db|sql)\s*=\s*(["'])([\s\S]*?)\1/gi
    ];
    const isNameChar = (ch) => !!ch && /[\p{L}\p{N}_]/u.test(ch);
    // 整个词才算：「技能表」不能在「主角技能表」里被认出来。中文没有 \b 可用，自己看两边的字
    const mentionsName = (text, name) => {
        const t = text.toLowerCase(), n = name.toLowerCase();
        for (let i = t.indexOf(n); i > -1; i = t.indexOf(n, i + 1)) {
            if (!isNameChar(t[i - 1]) && !isNameChar(t[i + n.length])) return true;
        }
        return false;
    };
    const sheetQueryText = (raw) => {
        const sd = raw.sourceData || {};
        const text = [sd.note, sd.initNode, sd.insertNode, sd.updateNode, sd.deleteNode, raw.updateConfig && raw.updateConfig.sendRowsSqlTemplate].filter(v => typeof v === 'string').join('\n');
        return CARD_SHEET_QUERY_PATTERNS.map(re => [...text.matchAll(re)].map(m => m[2]).join('\n')).join('\n');
    };
    const sheetQueryNames = (g) => {
        const sd = g.raw.sourceData || {};
        const ddl = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([^\s"`\](]+)/i.exec(cellText(sd.ddl));
        return [g.name, g.key, ddl && ddl[1], ...(Array.isArray(sd.tableAliases) ? sd.tableAliases : [])].map(v => cellText(v).trim()).filter(Boolean);
    };
    const findBrokenSheetQueries = (view, states) => {
        const off = view.globalTpl.sheets.filter(g => states[g.key] === 'off').map(g => ({ g, names: sheetQueryNames(g) }));
        const out = [];
        if (!off.length) return out;
        view.globalTpl.sheets.filter(g => states[g.key] !== 'off').forEach((g) => {
            const text = sheetQueryText((view.matched.get(g.key) || g).raw);
            if (!text.trim()) return;
            off.forEach((o) => { if (o.names.some(n => mentionsName(text, n))) out.push(`「${g.name}」会查询「${o.g.name}」`); });
        });
        return out;
    };

    // ── 交给数据库 ──
    // 返回 { ok } / { ok:false, switched } / { ok:false, error }
    const applyCardSheets = async (job) => {
        const api = getCore().getDB();
        if (!api || typeof api.getTableTemplate !== 'function' || typeof api.importTemplateFromData !== 'function') return { ok: false, error: '数据库还没加载好，或者版本太旧' };
        const stillHere = () => { const c = getCurrentCard(); return !!c && c.key === job.card.key && c.chatId === job.card.chatId; };
        if (!stillHere()) return { ok: false, switched: true };
        if (typeof api.isTableFillInProgress === 'function' && api.isTableFillInProgress()) return { ok: false, error: '数据库正在填表，等这一轮填完再切换' };
        const view = readCardSheetView();
        if (!view) return { ok: false, error: '读不到全局表格模板' };
        const { template, names } = buildCardSheetTemplate(view, job.states, job.fresh);
        if (!names.length) return { ok: false, error: '至少要留一张表' };
        let res;
        try {
            // dataMode:'seed' = 数据库自己「切换本聊天模板」用的方式：模板里的行只当初始数据，不碰已有数据
            res = await api.importTemplateFromData(template, { scope: 'chat', presetName: `${job.card.name}-分表`, dataMode: 'seed' });
        } catch (e) { return { ok: false, error: (e && e.message) || String(e) }; }
        if (!res || !res.success) return { ok: false, switched: !stillHere(), error: (res && (res.error || res.message)) || '数据库没有说明原因' };
        if (stillHere() && typeof api.syncWorldbookEntries === 'function') {
            try { await api.syncWorldbookEntries({ createIfNeeded: true }); } catch (_) {}
        }
        return { ok: true, count: names.length, warning: res.warning || '', remembered: job.remember === false || rememberCardStates(job.card, view.globalTpl.sheets, job.states) };
    };
    // 一次只跑一个；连点时中间的几下合并，只提交最后的样子
    let cardSheetRunning = false;
    let cardSheetNext = null;
    const submitCardSheets = (job) => {
        cardSheetNext = job;
        if (cardSheetRunning) return;
        cardSheetRunning = true;
        (async () => {
            try {
                while (cardSheetNext) {
                    const cur = cardSheetNext;
                    cardSheetNext = null;
                    let r;
                    try { r = await applyCardSheets(cur); } catch (e) { console.error('[ACU-UI] 分表开关应用失败:', e); r = { ok: false, error: (e && e.message) || String(e) }; }
                    if (!cardSheetNext) cur.done(r);
                }
            } finally { cardSheetRunning = false; }
        })();
    };

    // ── 同一张卡开新聊天时自动套用 ──
    let cardSheetAutoTimer = null;
    let cardSheetAutoDone = '';   // 已经套过（或用户手动动过）的聊天，不再替他改
    const cardChatKey = (card) => `${card.key}\n${card.chatId}`;
    const scheduleCardSheetAuto = (delay = CARD_SHEET_AUTO_DELAY_MS, tries = 0) => {
        if (cardSheetAutoTimer) clearTimeout(cardSheetAutoTimer);
        cardSheetAutoTimer = setTimeout(() => { cardSheetAutoTimer = null; runCardSheetAuto(tries); }, delay);
    };
    const runCardSheetAuto = (tries) => {
        const again = (why) => {
            if (tries + 1 < CARD_SHEET_AUTO_MAX_TRIES) scheduleCardSheetAuto(CARD_SHEET_AUTO_RETRY_MS, tries + 1);
            else if (why) cardSheetToast('warning', `这张卡的分表方案没能自动套用：${why}。可以在「全能设置 → 表格管理 → 角色卡分表开关」里手动点一次。`, 6000);
        };
        try {
            const plans = getCardSheetPlans();
            const card = getCurrentCard();
            // 没有开场白的卡：聊天里还没有消息，数据库不接受模板，等第一条消息的事件再来
            if (!plans.autoApplyOnNewChat || !card || !card.hasChat || !plans.cards[card.key] || cardSheetAutoDone === cardChatKey(card)) return;
            // 只管新聊天：已经聊起来的，表是什么样由用户自己定
            const aiFloors = (getHostChat() || []).filter(m => m && !m.is_user && !m.is_system).length;
            if (aiFloors > 1) return;
            const api = getCore().getDB();
            if (!api || typeof api.getTableTemplate !== 'function') { again('数据库没有加载'); return; }
            if (cardSheetRunning) { again(''); return; }
            const view = readCardSheetView();
            const want = view && savedCardStates(card.key, view.globalTpl.sheets);
            if (!want) { if (!view) again('读不到全局表格模板'); return; }
            if (sameSheetStates(view.globalTpl.sheets, want, view.states)) { cardSheetAutoDone = cardChatKey(card); return; }
            submitCardSheets({
                card, states: want, remember: false,
                done: (r) => {
                    if (r.switched) return;
                    if (!r.ok) { again(r.error); return; }
                    cardSheetAutoDone = cardChatKey(card);
                    cardSheetToast('success', `新聊天已套用「${card.name}」的分表方案，启用 ${r.count} 张表`, 3000);
                }
            });
        } catch (e) { console.warn('[ACU-UI] 新聊天套用分表方案失败:', e); again(''); }
    };

    // 原来的独立脚本还开着：替它收掉扩展菜单里的入口和切聊天的监听，免得两边各套一次。它在酒馆助手里的按钮收不掉，提醒用户关脚本
    const retireStandaloneSheetToggler = () => {
        const w = window.parent || window;
        const cleanup = w.__ACU_SHEET_TOGGLER_CLEANUP__;
        if (typeof cleanup !== 'function') return;
        try { cleanup(); } catch (e) { console.warn('[ACU-UI] 收起旧的分表开关脚本时出错:', e); }
        try { delete w.__ACU_SHEET_TOGGLER_CLEANUP__; delete w.ACUCardSheetToggler; } catch (_) {}
        cardSheetToast('info', '「角色卡分表开关」已经并进可视化前端（全能设置 → 表格管理），原来的方案都在。请在酒馆助手里把那个旧脚本关掉或删掉。', 8000);
    };

    let closeCardSheetPanel = () => {};
    // 切聊天：面板是上一张卡的，关掉；再看新聊天要不要套方案
    const onCardSheetChatChanged = () => {
        closeCardSheetPanel();
        retireStandaloneSheetToggler();
        scheduleCardSheetAuto();
    };

    const openCardSheetPanel = () => {
        const { $ } = getCore();
        retireStandaloneSheetToggler();
        const api = getCore().getDB();
        if (!api || typeof api.getTableTemplate !== 'function' || typeof api.importTemplateFromData !== 'function') { cardSheetToast('error', '数据库还没加载好，或者版本太旧，用不了分表开关。'); return; }
        const card = getCurrentCard();
        if (!card || !card.hasChat) { cardSheetToast('warning', card ? '这个聊天里还没有消息，发出第一条之后再来设置。' : '先打开一张角色卡的聊天，再来设置分表。'); return; }
        let view = readCardSheetView();
        if (!view) { cardSheetToast('error', '读不到全局表格模板，请先在数据库里导入一份。'); return; }
        const sheets = view.globalTpl.sheets;
        let states = { ...view.states };
        const saved = savedCardStates(card.key, sheets);
        const config = getConfig();
        const ownNames = view.own.map(s => `「${s.name}」`).join('');
        const chip = (act, text) => `<button type="button" class="acu-st-chip" data-act="${act}">${text}</button>`;

        $('.acu-edit-overlay').remove();
        const dialog = $(`
            <div class="acu-edit-overlay${overlayThemeClass(config.theme)}">
                <div class="acu-edit-dialog acu-theme-${config.theme} acu-st-dialog">
                    <div class="acu-st-head">
                        <div>
                            <div class="acu-st-title">分表开关 · ${escapeHtml(card.name)}</div>
                            <div class="acu-st-sub">点一行开或关。当前聊天马上生效，全局模板不变；关掉的表数据会留着，再打开就回来。${ownNames ? `这个聊天自己的${escapeHtml(ownNames)}不受影响。` : ''}</div>
                        </div>
                        <button type="button" class="acu-st-close" title="关闭" aria-label="关闭"><i class="fa-solid fa-times"></i></button>
                    </div>
                    <div class="acu-st-chips">
                        ${chip('all', '全部开启')}${chip('core', '核心表（含技能）')}${chip('story', '纯剧情表')}${saved && !sameSheetStates(sheets, saved, states) ? chip('saved', '套用这张卡上次的') : ''}
                    </div>
                    <div class="acu-st-body"><div class="acu-st-warn" style="display:none"></div><div class="acu-st-list"></div></div>
                    <div class="acu-st-foot">
                        <label class="acu-st-auto"><input type="checkbox" ${getCardSheetPlans().autoApplyOnNewChat ? 'checked' : ''}><span>这张卡开新聊天时自动套用</span></label>
                        <button type="button" class="acu-st-chip" data-act="resync">按全局模板重新同步</button>
                        <div class="acu-st-status" role="status"></div>
                    </div>
                </div>
            </div>
        `);
        const alive = () => dialog[0].isConnected;
        const close = () => { closeCardSheetPanel = () => {}; if (alive()) { dialog.remove(); renderInterface(false); } };
        closeCardSheetPanel = close;
        const setStatus = (text, tone = '') => dialog.find('.acu-st-status').text(text).attr('data-tone', tone);
        const countText = () => `已启用 ${sheets.filter(g => states[g.key] !== 'off').length} / ${sheets.length} 张表`;

        const render = () => {
            const broken = findBrokenSheetQueries(view, states);
            dialog.find('.acu-st-warn').toggle(broken.length > 0).text(broken.length ? `${broken.join('，')}，关掉后查不到内容，建议两张一起开或一起关。` : '');
            dialog.find('.acu-st-list').html(sheets.map((g, i) => {
                const st = states[g.key];
                const cols = (g.raw.content[0] || []).filter(h => h && h !== 'row_id').map(cellText);
                return `<div class="acu-st-row is-${st}" data-i="${i}">
                    <div class="acu-st-info"><div class="acu-st-row-name"><span>${escapeHtml(g.name)}</span><small>${CARD_SHEET_STATE_TEXT[st]}</small></div><div class="acu-st-cols">${escapeHtml(cols.join(' / '))}</div></div>
                    <button type="button" class="acu-st-freeze-btn${st === 'freeze' ? ' active' : ''}" title="保留这张表的数据给 AI 看，但不再自动填写">${st === 'freeze' ? '恢复填表' : '只停更'}</button>
                    <button type="button" class="acu-st-switch" role="switch" aria-checked="${st !== 'off'}" aria-label="${escapeHtml(g.name)}"></button>
                </div>`;
            }).join(''));
        };
        const commit = (fresh = false) => {
            cardSheetAutoDone = cardChatKey(card);
            setStatus('正在同步到当前聊天…', 'busy');
            submitCardSheets({
                card, states: { ...states }, fresh,
                done: (r) => {
                    if (!r.ok && !r.switched) cardSheetToast('warning', `分表开关没有生效：${r.error}`, 4500);
                    if (r.ok && !r.remembered) cardSheetToast('warning', '浏览器存储满了，这张卡的分表方案没能记住：当前聊天已经生效，但刷新后新聊天不会自动套用。', 6000);
                    if (!alive()) return;
                    // 不管成没成，都以数据库里现在的样子为准重画
                    try { const v = readCardSheetView(); if (v) { view = v; sheets.forEach((g) => { if (v.states[g.key]) states[g.key] = v.states[g.key]; }); } } catch (_) {}
                    render();
                    if (r.ok) setStatus(r.warning || (r.remembered ? `已生效，${countText()}` : '已生效，但浏览器存储满了，没能记住'), r.warning || !r.remembered ? 'warn' : 'ok');
                    else setStatus(r.switched ? '聊天已经切换，没有改动' : `没有生效：${r.error}`, 'warn');
                }
            });
        };
        // 改完画出来并提交；全关掉是不允许的
        const change = (next) => {
            if (!view.own.length && sheets.every(g => next[g.key] === 'off')) { cardSheetToast('warning', '至少要留一张表。'); return; }
            states = next;
            render();
            commit();
        };
        const usePreset = (groups) => {
            const base = (g) => g.canon.replace(/表$/, '');
            const missing = groups.filter(names => !sheets.some(g => names.includes(base(g))));
            if (missing.length === groups.length) { cardSheetToast('warning', '这份模板里没有认得出来的表，请手动勾选。'); return; }
            const next = {};
            sheets.forEach((g) => {
                const keep = groups.some(names => names.includes(base(g)));
                next[g.key] = !keep ? 'off' : (states[g.key] === 'off' ? defaultSheetState(g) : states[g.key]);
            });
            if (missing.length) cardSheetToast('info', `这份模板里没找到：${missing.map(n => n[0]).join('、')}。其余的已经开好。`, 4500);
            change(next);
        };

        dialog.find('.acu-st-chips').on('click', '[data-act]', function() {
            const act = this.getAttribute('data-act');
            if (act === 'core') usePreset(CARD_SHEET_CORE);
            else if (act === 'story') usePreset(CARD_SHEET_STORY);
            else if (act === 'saved') change({ ...saved });
            else change(Object.fromEntries(sheets.map(g => [g.key, defaultSheetState(g)])));
        });
        dialog.find('.acu-st-list').on('click', '.acu-st-row', function(e) {
            const g = sheets[Number(this.getAttribute('data-i'))], st = states[g.key];
            const next = $(e.target).closest('.acu-st-freeze-btn').length ? (st === 'freeze' ? 'on' : 'freeze') : (st === 'off' ? defaultSheetState(g) : 'off');
            change({ ...states, [g.key]: next });
        });
        dialog.find('.acu-st-auto input').on('change', function() { saveCardSheetPlans({ ...getCardSheetPlans(), autoApplyOnNewChat: this.checked }); });
        // 会盖掉本聊天里对这些表的改动，点两下才算
        let resyncArmed = null;
        dialog.find('[data-act="resync"]').on('click', function() {
            const $b = $(this);
            if (!resyncArmed) {
                $b.text('会盖掉本聊天对这些表的改动，再点一次');
                resyncArmed = setTimeout(() => { resyncArmed = null; $b.text('按全局模板重新同步'); }, 4000);
                return;
            }
            clearTimeout(resyncArmed);
            resyncArmed = null;
            $b.text('按全局模板重新同步');
            commit(true);
        });
        dialog.find('.acu-st-close').on('click', close);
        bindBackdropClose(dialog, close);
        $('body').append(dialog);
        render();
        setStatus(countText());
    };

    const showDashSlotSettings = (slotId) => {
        const { $ } = getCore();
        const config = getConfig();
        const currentDashCfg = getDashConfig() || {};

        const defaults = {
            'slot_1_1': {isEmpty:true}, 'slot_1_2': {isEmpty:true}, 
            'slot_2_1': {isEmpty:true}, 'slot_2_2': {isEmpty:true}, 
            'slot_3_1': {isEmpty:true}, 'slot_3_2': {isEmpty:true}, 
            'slot_4_1': {isEmpty:true}, 'slot_4_2': {isEmpty:true}, 
            'slot_5_1': {isEmpty:true}, 'slot_5_2': {isEmpty:true}, 
            'slot_6_1': {isEmpty:true}, 'slot_6_2': {isEmpty:true}
        };
        const currentSlotCfg = { ...defaults[slotId], ...(currentDashCfg[slotId] || {}) };

        const rawData = getTableData();
        const processedTables = rawData ? processJsonData(rawData) : {};
        // 选项表不在仪表盘能用的表里（renderInterface 把它分出去了），列出来选了只会显示「未找到表格」
        const tableNames = Object.keys(processedTables).filter(n => !isOptionSheetEntry(n, processedTables[n]));

        let activeTableName = currentSlotCfg.text;
        if (!tableNames.includes(activeTableName)) {
            const fuzzyMatch = tableNames.find(k => k.includes(activeTableName));
            if (fuzzyMatch) activeTableName = fuzzyMatch;
            else activeTableName = '';
        }

        const dialog = $(`
            <div class="acu-edit-overlay${overlayThemeClass(config.theme)}">
                <div class="acu-edit-dialog acu-theme-${config.theme}" style="max-width: 400px; height: auto; max-height: 90vh; overflow: hidden;">
                    <div class="acu-edit-title" style="display:flex; justify-content:space-between; align-items:center; padding:15px;">
                        <button id="dlg-slot-reset" style="background:transparent; border:none; color:var(--acu-text-sub); cursor:pointer; font-size:12px; display:flex; align-items:center; gap:4px; padding:5px; border-radius:4px; transition:background 0.2s;">
                            <i class="fa-solid fa-undo"></i> 重置
                        </button>
                        <span style="font-weight:bold;">配置</span>
                        <div style="width:40px;"></div>
                    </div>
                    <div class="acu-settings-content" style="padding: 20px; display: flex; flex-direction: column; gap: 15px; overflow-y:auto;">

                        <div>
                            <label style="font-weight:bold; display:block; margin-bottom:5px;">显示标题</label>
                            <input type="text" id="slot-title" value="${escapeHtml(currentSlotCfg.title || '')}" class="acu-card-edit-input">
                        </div>

                        <div>
                            <label style="font-weight:bold; display:block; margin-bottom:5px;">绑定表格</label>
                            <select id="slot-table" class="acu-nice-select" style="width:100%">
                                <option value="" ${!activeTableName ? "selected" : ""}>-- 请选择 --</option>
                                ${tableNames.map(n => `<option value="${escapeHtml(n)}" ${n === activeTableName ? 'selected' : ''}>${escapeHtml(n)}</option>`).join('')}
                            </select>
                        </div>

                        <div>
                            <label style="font-weight:bold; display:block; margin-bottom:5px;">展示规则</label>
                            <select id="slot-rule" class="acu-nice-select" style="width:100%">
                                <!-- 2. 重命名列表模式为卡片展示，胶囊模式为表格总览 -->
                                <option value="kv" ${currentSlotCfg.rule === 'kv' ? 'selected' : ''}>卡片展示</option>
                                <option value="capsule" ${currentSlotCfg.rule === 'capsule' ? 'selected' : ''}>表格总览</option>
                            </select>
                        </div>

                        <!-- 3. 卡片展示自定义设置 -->
                        <div id="set-kv-area" style="display:none; flex-direction:column; gap:15px;">
                            <div>
                                <label style="font-weight:bold; display:block; margin-bottom:5px;">选择卡片</label>
                                <select id="slot-kv-card" class="acu-nice-select" style="width:100%"></select>
                            </div>
                            <div>
                                <label style="font-weight:bold; display:block; margin-bottom:5px;">选择展示列 (多选)</label>
                                <div id="slot-kv-cols" style="display:flex; flex-direction:column; gap:5px; max-height:150px; overflow-y:auto; background:var(--acu-input-bg); padding:5px; border-radius:4px; border:1px solid var(--acu-border);"></div>
                            </div>
                        </div>

                        <!-- 4. 表格总览自定义设置 -->
                        <div id="set-cap-area" style="display:none; flex-direction:column; gap:15px;">
                            <div>
                                <label style="font-weight:bold; display:block; margin-bottom:5px;">选择展示列</label>
                                <select id="slot-cap-col" class="acu-nice-select" style="width:100%"></select>
                            </div>
                            <div>
                                <label style="font-weight:bold; display:block; margin-bottom:5px;">卡槽列数</label>
                                <select id="slot-cap-cols-count" class="acu-nice-select" style="width:100%">
                                    <option value="0">自动</option>
                                    <option value="2">2列 (带图标)</option>
                                    <option value="3">3列</option>
                                    <option value="4">4列</option>
                                </select>
                            </div>
                        </div>

                    </div>
                    <div class="acu-dialog-btns">
                        <button class="acu-dialog-btn" id="dlg-slot-cancel"><i class="fa-solid fa-times"></i> 取消</button>
                        <button class="acu-dialog-btn acu-btn-confirm" id="dlg-slot-save"><i class="fa-solid fa-check"></i> 保存</button>
                    </div>
                </div>
            </div>
        `);
        $('body').append(dialog);

        const refreshOptions = () => {
            const tableName = dialog.find('#slot-table').val();
            const rule = dialog.find('#slot-rule').val();

            if (!tableName) {
                dialog.find('#slot-kv-card').empty();
                dialog.find('#slot-kv-cols').empty();
                dialog.find('#slot-cap-col').empty();
                dialog.find('#set-kv-area').hide();
                dialog.find('#set-cap-area').hide();
                return;
            }

            

            const table = processedTables[tableName];
            if (!table) return;

            const $cardSel = dialog.find('#slot-kv-card');
            const $colsDiv = dialog.find('#slot-kv-cols');
            $cardSel.empty();
            $colsDiv.empty();

            
            if (table.rows) {
                table.rows.forEach(r => {
                    const txt = r[1] || '未命名';
                    const sel = (currentSlotCfg.card === txt) ? 'selected' : '';
                    $cardSel.append(`<option value="${escapeHtml(txt)}" ${sel}>${escapeHtml(txt)}</option>`);
                });
            }

            if (table.headers) {
                table.headers.forEach((h, idx) => {
                    if (idx === 0) return;

                    const finalChecked = (currentSlotCfg.showCols === undefined || (currentSlotCfg.showCols && currentSlotCfg.showCols.includes(idx))) ? 'checked' : '';
                    $colsDiv.append(`
                        <label style="display:flex; align-items:center; gap:8px; font-size:12px;">
                            <input type="checkbox" class="acu-kv-col-check" value="${idx}" ${finalChecked}>
                            <span>${escapeHtml(h)}</span>
                        </label>
                    `);
                });
            }

            const $capColSel = dialog.find('#slot-cap-col');
            $capColSel.empty();
            dialog.find('#slot-cap-cols-count').val(currentSlotCfg.capCols || 0);
            if (table.headers) {
                table.headers.forEach((h, idx) => {
                    if (idx === 0) return;
                    const isSel = (currentSlotCfg.capCol == idx) ? 'selected' : (idx === 1 && currentSlotCfg.capCol === undefined ? 'selected' : '');
                    $capColSel.append(`<option value="${idx}" ${isSel}>${escapeHtml(h)}</option>`);
                });
            }

            if (rule === 'kv') {
                dialog.find('#set-kv-area').show();
                dialog.find('#set-cap-area').hide();
            } else {
                dialog.find('#set-kv-area').hide();
                dialog.find('#set-cap-area').show();
            }
        };

        dialog.find('#slot-table').on('change', function() { 
            refreshOptions();
            const val = $(this).val();
            if (val) {
                let t = val;
                if (t.endsWith('表')) t = t.slice(0, -1);
                dialog.find('#slot-title').val(t);
            }
        });
        dialog.find('#slot-rule').on('change', refreshOptions);
        refreshOptions();

        const close = () => dialog.remove();
        dialog.find('#dlg-slot-reset').click(() => {
            if(confirm('确定要重置此卡槽吗？')) {
                currentDashCfg[slotId] = { isEmpty: true };
                saveDashConfig(currentDashCfg);
                renderInterface(false);
                close();
            }
        }).hover(function(){$(this).css('background','var(--acu-btn-hover)')}, function(){$(this).css('background','transparent')});

        dialog.find('#dlg-slot-cancel').click(close);

        dialog.find('#dlg-slot-save').click(() => {
            const newTitle = dialog.find('#slot-title').val();
            const newText = dialog.find('#slot-table').val();
            const newRule = dialog.find('#slot-rule').val();

            if (!currentDashCfg[slotId]) currentDashCfg[slotId] = {};
            currentDashCfg[slotId].isEmpty = false;
            currentDashCfg[slotId].title = newTitle;
            currentDashCfg[slotId].text = newText;
            currentDashCfg[slotId].rule = newRule;

            if (newRule === 'kv') {
                currentDashCfg[slotId].card = dialog.find('#slot-kv-card').val();
                const selectedCols = [];
                dialog.find('.acu-kv-col-check:checked').each(function() {
                    selectedCols.push(parseInt($(this).val()));
                });
                currentDashCfg[slotId].showCols = selectedCols;
                delete currentDashCfg[slotId].capCol;
            } else {
                currentDashCfg[slotId].capCol = parseInt(dialog.find('#slot-cap-col').val());
                currentDashCfg[slotId].capCols = parseInt(dialog.find('#slot-cap-cols-count').val());
                 delete currentDashCfg[slotId].card;
                 delete currentDashCfg[slotId].showCols;
            }

            saveDashConfig(currentDashCfg);

            renderInterface(false);
            close();
        });
        bindBackdropClose(dialog, close);
    };

    const init = () => {
        if (isInitialized) return;
        // 要赶在第一次读设置、第一次渲染之前：换了设备打开时，直接用酒馆里那一份画出来
        try { syncSettingsOnLoad(); } catch (e) { console.warn('[ACU-UI] 随酒馆保存的设置没读成，先用本机的:', e); }
        addStyles();
        applyConfigStyles(getConfig());

        // 填表结束后前端"及时刷新"兜底：以"填表开始"信号驱动稳定轮询。
        // DB 在填表开始时调 _notifyTableFillStart；轮询每 ~2s 比较 exportTableAsJson 指纹，
        // 变化则刷新并重置稳定计数，连续 N 次无变化判定填表结束停止轮询。
        // 不依赖固定延迟——填表 3 秒或 30 秒都能捕捉最终态；DB 主动 _notifyTableUpdate 仍即时刷新。
        const POLL_INTERVAL_MS = 2000;
        const POLL_STABLE_THRESHOLD = 3;   // 连续 3 次无变化 = 结束
        const POLL_MAX_MS = 5 * 60 * 1000; // 5 分钟硬上限
        let fillPollStable = 0;
        let fillPollStartedAt = 0;
        let fillPollLastFingerprint = null;
        // fillPollTimer/stopFillPoll 已提升 IIFE 顶层(与 catchupPoll 双向互斥)

        const startFillPoll = () => {
            // 追平轮询在跑时不要再起填表轮询：两者各自 1.5s / 2s 独立触发
            // renderInterface(true)，叠起来接近每秒 1.2 次全量重建，正好砸在
            // 系统最忙的时候。追平结束本身就会强制刷新一次，不会漏数据。
            if (catchupTimer) return;
            stopFillPoll();
            fillPollStable = 0;
            fillPollStartedAt = Date.now();
            fillPollLastFingerprint = null;
            const api = getCore().getDB();
            // 首 tick 前先同步采样基线，避免把"填表刚开始还没写"误判为稳定而提前结束
            try {
                if (api && typeof api.exportTableAsJson === 'function') {
                    fillPollLastFingerprint = lightFingerprint(api.exportTableAsJson());
                }
            } catch (_) { /* 采样失败，下一 tick 补基线 */ }
            fillPollTimer = setInterval(() => {
                // 硬上限必须排在编辑态之前判：反过来的话，用户开着单元格菜单/详情弹窗
                // 走开，inEditingContext 会一直 return，POLL_MAX_MS 永远评估不到，
                // 这个 interval 就每 2s 空转到天荒地老（追平轮询那边顺序是对的）。
                if (Date.now() - fillPollStartedAt > POLL_MAX_MS) { stopFillPoll(); return; }
                if (inEditingContext()) return; // 用户编辑中不打扰
                if (!api || typeof api.exportTableAsJson !== 'function') { stopFillPoll(); return; }
                // 先取轻量指纹判断是否变化；只有变化才 clone 全表（避免每次都深拷贝）。
                // N-02 已统一全列采样：lightFingerprint 与 sheetFingerprints 一致消除宽表盲区。
                let rawRef = null;
                try { rawRef = api.exportTableAsJson(); } catch (_) { rawRef = null; }
                const fp = lightFingerprint(rawRef);
                if (fillPollLastFingerprint !== null && fp !== fillPollLastFingerprint) {
                    // 数据变了：填表仍在进行或有新写入 → 失效引用缓存并强制刷新。
                    // 不在此 clone：renderInterface(true) 内部 getTableData(true) 会统一 clone 一次，
                    // 避免轮询 clone + 渲染 clone 双份全表深拷贝。
                    fillPollStable = 0;
                    // 保留 cachedTableData:getTableData(true) 内 cloneTableDataPartial 按表克隆,
                    // 只深拷贝变化的 sheet(性能审查 P1-1),填表期免全表 8.3MB 深拷贝。
                    lastRawTableRef = null;
                    lastTableSetFingerprint = '';
                    lastTableDataRefreshed = true;
                    // 填表写入会增删行：按旧下标的待删/选中态失效，防止确认删除删错行
                    pendingDeletes.clear();
                    pendingDeleteRowIds.clear();
                    selectedRows.clear();
                    renderInterface(true);
                } else {
                    fillPollStable++;
                    if (fillPollStable >= POLL_STABLE_THRESHOLD) {
                        // 填表结束：把当前态存为新基线快照，让 diffMap 在下次刷新时不再把
                        // 已追平的行标记为"变化"高亮（否则会一直亮到下次填表或手动刷新）。
                        try { if (rawRef) saveSnapshot(cloneTableData(rawRef)); } catch (_) {}
                        stopFillPoll();
                        return;
                    }
                }
                fillPollLastFingerprint = fp;
            }, POLL_INTERVAL_MS);
        };

        const loop = () => {
             // 已经初始化过就不再跑：TT 下「宿主就绪」和 1 秒重试两条路都会调到这里，
             // 跑两遍会把数据库通知和宿主事件各订阅两次
             if (isInitialized) return;
             const { $ } = getCore();
             if (getCore().getDB()?.exportTableAsJson && $) {
                  if (!syncCheckedOnLoad) {
                      try { syncSettingsOnLoad(); applyConfigStyles(getConfig()); } catch (e) { console.warn('[ACU-UI] 随酒馆保存的设置没读成，先用本机的:', e); }
                  }
                  renderInterface(true);
                 const api = getCore().getDB();
                 if (api.registerTableUpdateCallback) {
                     api.registerTableUpdateCallback(UpdateController.handleUpdate);
                     if (api.registerTableFillStartCallback) {
                         // 填表开始：存一份快照 + 启动稳定轮询（填表跑完自动兜底刷新）
                         api.registerTableFillStartCallback(() => {
                             // 自动填表在 GENERATION_ENDED 之后才开始：走到这里说明前台生成已结束，
                             // 兜住宿主漏发 ENDED 时 hostGenerating 卡死（选项将永远认领不到楼层）
                             hostGenerating = false;
                             // exportTableAsJson 返回 DB 活引用，快照必须克隆（与 :5416 语义对齐），
                             // 否则填表期 DB 原地更新会使高亮基线漂移
                             try { const c = api.exportTableAsJson(); if (c) { saveSnapshot(cloneTableData(c)); fillStartedSinceUpdate = true; } } catch (_) {}
                             startFillPoll();
                             // 开始填表了：漏填提醒先停，填完（或没填上）再重新算
                             resetOverdueHint(OVERDUE_BUSY_RECHECK_MS);
                         });
                     }
                 }
                 isInitialized = true;
                 scheduleOverdueCheck(2500);
                 // 独立脚本可能比前端晚加载，隔一会儿再看两次
                 [0, 5000, 20000].forEach(ms => setTimeout(retireStandaloneSheetToggler, ms));
                 scheduleCardSheetAuto(1500);
                 // 修复串表：cachedTableData 是前端侧的深拷贝缓存，DB 内部 currentJsonTableData_ACU
                 // 在切换聊天时会被替换为新聊天的数据，但前端缓存不会自动失效；renderInterface(false)
                 // 走缓存路径，会把旧聊天的表显示到新聊天里。
                 // 订阅 ST 的 CHAT_CHANGED 事件，命中时清缓存 + 丢快照 + 强制刷新，杜绝跨聊天串表。
                 // 宿主事件总线：SillyTavern 全局只有 {libs,getContext}，eventSource/eventTypes
                 // 必须走 getContext() 快照拿（直读 ST.eventSource 恒为 undefined，订阅静默装不上）。
                 const getHostEventBus = () => {
                     try {
                         const w = window.parent || window;
                         const ST = w.SillyTavern || window.SillyTavern;
                         if (!ST) return {};
                         let ctx = null;
                         try { ctx = typeof ST.getContext === 'function' ? ST.getContext() : null; } catch (_) {}
                         return {
                             evSrc: (ctx && ctx.eventSource) || ST.eventSource,
                             evTypes: (ctx && ctx.eventTypes) || ST.eventTypes,
                         };
                     } catch (_) { return {}; }
                 };
                 const trySubscribeChatChanged = () => {
                     try {
                         const { evSrc, evTypes } = getHostEventBus();
                         if (evSrc && typeof evSrc.on === 'function' && evTypes && evTypes.CHAT_CHANGED) {
                             evSrc.on(evTypes.CHAT_CHANGED, () => {
                                 chatEpoch++;
                                 onCardSheetChatChanged();
                                 stopFillPoll();
                                 stopCatchupPoll(); // 切聊天停掉旧追平轮询，防跨聊天误刷新/误 toast
                                 cachedTableData = null;
                                 lastRawTableRef = null;
                                 lastTableSetFingerprint = '';
                                 memorySnapshot_ACU = null;
                                 try { localStorage.removeItem(STORAGE_KEY_LAST_SNAPSHOT); } catch (_) {}
                                 fillStartedSinceUpdate = false;
                                 currentDiffMap.clear();
                                 currentPage = 1;
                                 // 多选/待删状态跨聊天必须清空：rowKey 不含 chatId，新聊天同名表同索引会碰撞，
                                 // 残留会让「刷新」按钮对新聊天按索引误删行（对齐 closePanel 的清理语义）。
                                 isMultiSelectMode = false;
                                 selectedRows.clear();
                                 pendingDeletes.clear();
                                 pendingDeleteRowIds.clear();
                                 // 选项归属跨聊天作废：下一次渲染把新聊天的选项归给其最新楼层
                                 lastOptionDataCheck = '';
                                 optionsOwnerFloorKey = null;
                                 optionsSendSuppressedKey = null;
                                 hostGenerating = false;
                                 // 漏填提醒是上一个聊天的：先停掉，等新聊天的表读进来再算
                                 resetOverdueHint(OVERDUE_EVENT_DELAY_MS);
                                 if (!isEditingOrder) renderInterface(true);
                             });
                         }
                     } catch (e) { console.warn('[ACU-UI] 订阅 CHAT_CHANGED 失败，串表保护未启用:', e); }
                 };
                 // 正文替换写回会 emit MESSAGE_UPDATED 但不一定触发表格回调；
                 // 订阅它做防抖轻量重检，保证「被替换正文」框在纯替换(无填表)场景也能即时出现。
                 const trySubscribeMessageUpdated = () => {
                     try {
                         const { evSrc, evTypes } = getHostEventBus();
                         if (evSrc && typeof evSrc.on === 'function' && evTypes && evTypes.MESSAGE_UPDATED) {
                             evSrc.on(evTypes.MESSAGE_UPDATED, () => {
                                 if (repBoxDebounce) clearTimeout(repBoxDebounce);
                                 repBoxDebounce = setTimeout(() => {
                                     repBoxDebounce = null;
                                     try { injectReplacedContentBox(); } catch (_) {}
                                 }, 120);
                             });
                         }
                     } catch (e) { console.warn('[ACU-UI] 订阅 MESSAGE_UPDATED 失败，被替换正文即时刷新未启用:', e); }
                 };
                 // 选项只跟随最新楼层：楼层增删/滑动/生成起止都可能让「最新楼是不是选项的归属楼」翻转，
                 // 而这些时刻 DB 未必发表格通知，所以直接听宿主事件重判一次显隐。
                 const trySubscribeFloorEvents = () => {
                     try {
                         const { evSrc, evTypes } = getHostEventBus();
                         if (!evSrc || typeof evSrc.on !== 'function' || !evTypes) return;
                         let syncTimer = null;
                         const scheduleSync = () => {
                             if (syncTimer) return;
                             syncTimer = setTimeout(() => { syncTimer = null; syncOptionsVisibility(); }, 0);
                         };
                         const on = (name, fn) => { if (evTypes[name]) evSrc.on(evTypes[name], fn); };
                         on('GENERATION_STARTED', (type, params, dryRun) => {
                             // quiet/dryRun 是后台生成（不产生新楼层），不影响选项归属
                             if (dryRun || type === 'quiet' || (params && params.quiet_prompt)) return;
                             hostGenerating = true;
                             scheduleSync();
                             // 开始生成：漏填提醒先停（生成完、数据库填完再重新算）。稍等一下，让酒馆先把停止按钮亮出来
                             scheduleOverdueCheck(300);
                         });
                         const onGenerationSettled = () => {
                             hostGenerating = false;
                             optionsSendSuppressedKey = null;
                             scheduleSync();
                             scheduleOverdueCheck();
                         };
                         on('GENERATION_ENDED', onGenerationSettled);
                         on('GENERATION_STOPPED', onGenerationSettled);
                         // 楼层多了/少了/换了，待填层数也跟着变：顺带重新算漏填提醒（用户楼不影响，MESSAGE_SENT 不算）
                         ['MESSAGE_SENT', 'MESSAGE_RECEIVED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED']
                             .forEach((name) => on(name, () => {
                                 scheduleSync();
                                 if (name !== 'MESSAGE_SENT') scheduleOverdueCheck();
                                 // 没有开场白的卡：第一条消息出现后才能套用分表方案
                                 if (name !== 'MESSAGE_SWIPED' && !cardSheetAutoTimer) scheduleCardSheetAuto();
                             }));
                     } catch (e) { console.warn('[ACU-UI] 订阅楼层事件失败，选项显隐只随表格刷新更新:', e); }
                 };
                 // TT 增量：若存在 __TAURITAVERN__.ready，待宿主就绪后再订阅，避免 importWithRetry 竞态漏接；ST 无该符号时短路走原路径
                 const subscribeHostEvents = () => { trySubscribeChatChanged(); trySubscribeMessageUpdated(); trySubscribeFloorEvents(); };
                 try {
                     const ttReady = (typeof window !== 'undefined' && (window.__TAURITAVERN__?.ready || window.__TAURITAVERN_MAIN_READY__));
                     if (ttReady && typeof ttReady.then === 'function') ttReady.then(subscribeHostEvents).catch(subscribeHostEvents);
                     else subscribeHostEvents();
                 } catch (_) { subscribeHostEvents(); }
             } else setTimeout(loop, 1000);
        };
        // TT 增量：ready 就绪后立即重试，缩短 importWithRetry 空转；ST 无该符号时无影响
        try {
            const ttReadyInit = (typeof window !== 'undefined' && (window.__TAURITAVERN__?.ready || window.__TAURITAVERN_MAIN_READY__));
            if (ttReadyInit && typeof ttReadyInit.then === 'function') ttReadyInit.then(() => { if (!isInitialized) loop(); }).catch(() => {});
        } catch (_) {}
        loop();
    };
    const { $ } = getCore();
    if ($) $(document).ready(init); else window.addEventListener('load', init);
})();
