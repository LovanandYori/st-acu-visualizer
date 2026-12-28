#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""注入矩阵：每个注入都是一处**真实的代码缺陷**，记录各套件是否能发现。

「全绿」本身不能证明测试有效——桩掉的实现、被复制到测试里的副本、
只 grep 源码字符串的断言，都能在生产代码被改坏时依然全绿。
这个脚本是本仓测试有没有牙齿的唯一客观证据：把缺陷注入进去，看谁报警。

用法:  python tests/sabotage-matrix.py [repoRoot] [workdir]
退出码: 有注入无人发现 → 1（CI 应据此失败）
"""
import io, os, subprocess, sys, json
try:
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:
    pass

REPO = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WORK = os.path.abspath(sys.argv[2]) if len(sys.argv) > 2 else os.path.join(os.environ.get('TEMP', '/tmp'), 'acu-sabotage')
SRC = os.path.join(REPO, 'index.js')
RUNNER = os.path.join(REPO, 'tests', 'run-all.js')

# (标签, needle, replacement, occurrence)
INJECTIONS = [
    ('采样步长改坏（只采首行+末行）',
     'const step = Math.max(1, Math.ceil(n / 40));', 'const step = Math.max(1, n);', 2),
    ('第三信号从早退条件摘掉（= V17.6.10 之前）',
     'raw === lastRawTableRef && !setChanged && !contentChanged',
     'raw === lastRawTableRef && !setChanged', 1),
    ('第三信号基准提前到早退判定之前',
     '            const sheetFp = sheetFingerprints(raw);',
     '            const sheetFp = sheetFingerprints(raw);\n            lastSheetFingerprints = sheetFp;', 1),
    ('删掉第三信号的状态声明（= 我本轮犯过的错）',
     '    let lastSheetFingerprints = null;', '', 1),
    ('身份复验改回读缓存克隆（= 静默覆盖回归）',
     'const data = (live && live[tableKey]) ? live : getTableData(true);',
     'const data = getTableData(true);', 1),
    ('身份复验改回读缓存克隆（批量删快照）',
     'processJsonData(readLiveTableData() || getTableData(true) || {})',
     'processJsonData(getTableData(true) || {})', 1),
    ('删掉单元格等值判据（= V17.6.10 之前：无条件写）',
     'if (modelReadable && cellText(modelOldVal) === cellText(newVal)) return;', '', 1),
    ('modelReadable 无条件为真（读不到也当未变 → 吞写入）',
     'if (Array.isArray(mRow) && colIdx >= 0 && colIdx < mRow.length) {', 'if (true) {', 1),
    ('整行编辑：去掉空表头拒提交（= 两段式之前：静默跳过）',
     '                        if (!header) {', '                        if (false) {', 1),
    ('整行编辑：去掉保留名列拒提交',
     '                        if (RESERVED_OPTION_KEYS.indexOf(header.toLowerCase()) >= 0) {',
     '                        if (false) {', 1),
    ('整行编辑：提交键改用 trim 后的表头',
     'pendingWrites.push({ colIdx, newVal, key: rawHeader });',
     'pendingWrites.push({ colIdx, newVal, key: header });', 1),
    ('整行编辑：身份闸门基准改回缓存克隆',
     'const freshData = readLiveTableData() || getTableData(true);',
     'const freshData = getTableData(true);', 1),
    ('渲染退回 String(cell)（null 渲染成字面量）',
     'const cellStr = cellText(cell);', 'const cellStr = String(cell);', 1),
    ('删掉 cellStr 声明（= 悬空引用，node --check 查不出）',
     'const cellStr = cellText(cell);', '', 1),
    ('删掉只读闸门（insertRow 直连路径，V17.8.2 起在 insertBlankRow 里）',
     '        if (!isTableEditAllowed()) { notifyEditBlocked(); return; }', '', 1),
    ('设置写入失败时不留内存值（= V17.8.1：开关点了没生效）',
     '        configCache = persisted ? null : merged;', '        configCache = null;', 1),
    ('空表「新增一行」按钮不再绑定',
     "            $('#acu-btn-add-first-row').off('click').on('click', async function(e) {", "            $('#acu-btn-add-first-row-x').off('click').on('click', async function(e) {", 1),
    ('hasPreciseApi 探测失效 → 被拒时降级全量 import（整库回退）',
     'const hasPreciseApi = !!(api && (api.updateCell || api.updateRow || api.deleteRow || api.insertRow));',
     'const hasPreciseApi = false;', 1),
    ('保存不再串行化（并发覆盖）',
     '        const queued = saveQueue.then(run, run);',
     '        const queued = run();', 1),
    # ── 第二批：来自独立复核指出的盲区（原先 17 条全落在作者自己的心智模型里）──
    ('readRowId 也改读活引用（锚点塌缩：改所见却写另一行）',
     '            const data = getTableData(false) || cachedTableData;',
     '            const lv = readLiveTableData(); const data = (lv && lv[tableKey]) ? lv : (getTableData(false) || cachedTableData);', 1),
    ('身份复验去掉活引用回退（老库直接取不到数据）',
     'const data = (live && live[tableKey]) ? live : getTableData(true);',
     'const data = live;', 1),
    ('verifyRowIdentity 的 catch 改成 fail-open（异常即放行）',
     "        } catch (_) { return { ok: false, reason: '数据校验失败' }; }",
     '        } catch (_) { return { ok: true }; }', 1),
    ('expectedHeader 改成真值判断（空串表头的列位移漏拦）',
     '            if (expectedHeader != null) {',
     '            if (expectedHeader) {', 1),
    ('processJsonData 键换成 sheetId（表名索引全部取不到）',
     '                tables[sheet.name] = { key: sheetId, headers, rows };',
     '                tables[sheetId] = { key: sheetId, headers, rows };', 1),
    ('lightFingerprint 恒返回空串（轮询再也发现不了变化）',
     'const lightFingerprint = (data) => {',
     'const lightFingerprint = (data) => { if (data) return "";', 1),
    ('表头下标错位：headers[cIdx-1] → headers[cIdx]',
     'const headerName = headers[cIdx - 1] || `属性${cIdx}`;',
     'const headerName = headers[cIdx] || `属性${cIdx}`;', 1),
    ('不再跳过标题格（标题被重复渲染）',
     'if (cIdx > 0 && cIdx !== titleColIndex) {',
     'if (cIdx > 0) {', 1),
    ('escapeHtml 去掉单引号转义（可逃逸属性）',
     ".replace(/'/g, '&#39;');",
     ".replace(/x/g, 'y');", 1),
    ('批量删期间不再挂起通知（data_replace 冲突源）',
     '                    bulkOpActive = true;',
     '                    bulkOpActive = false;', 1),
    # ── 第三批：V17.7.2（ST 1.0.0）引入的回归 ──
    ('manualUpdate 退回无参调用（跳过高风险确认框）',
     'await api.manualUpdate({ confirm: true });',
     'await api.manualUpdate();', 1),
    # ── 第五批：TT 宿主耦合（选择器边界 / bounded 检测）──
    ('消息选择器退回后代语义（与宿主 directMessages 边界不一致）',
     "$('#chat > .mes')", "$('#chat .mes')", 1),
    ('归位逻辑退回 $chat.find 语义（后代选择器）',
     "$chat.children('.mes')", "$chat.find('.mes')", 1),
    ('删掉 detectTTBounded 的 localStorage 老宿主兜底（老宿主会直挂 #chat 而 fault）',
     "            if (typeof localStorage !== 'undefined' && localStorage.getItem('chat_virtualization_enabled') === 'true') return true;",
     '', 1),
    ('detectTTBounded 的 catch 不再 fail-safe 到 bounded（未初始化时误走直挂 #chat）',
     '                return true;', '                return false;', 1),
    ('前端自造 class 混入宿主选择器类名 mes_text',
     'class="acu-cell acu-grid-item"', 'class="acu-cell mes_text acu-grid-item"', 1),
    # ── 第六批：TT 虚拟化下的嵌入块生命周期（V17.7.4）──
    ('最新 AI 楼退回 DOM 倒序法（往上翻时挂到视口里的历史楼）',
     '        if (detectTTBounded()) {\n            const mesid = getLatestAiMesidFromChat();',
     '        if (false) {\n            const mesid = getLatestAiMesidFromChat();', 1),
    ('spacer-only 变动不再跳过（每次投影提交多一次强制重排）',
     '            if (isTTBoundedM && !touchedMes) return;\n', '', 1),
    ('楼层判定把 spacer 也算成楼层变动',
     "[...r.addedNodes, ...r.removedNodes].some((n) => n.nodeType === 1 && n.classList.contains('mes'))",
     '[...r.addedNodes, ...r.removedNodes].some((n) => n.nodeType === 1)', 1),
    ('补挂重渲染后仍拿旧 wrapper 归位（插回一份脱离的旧面板）',
     'if (isTTBoundedM && addedMes && reattachEmbedsAfterRemount()) return;',
     'if (isTTBoundedM && addedMes) reattachEmbedsAfterRemount();', 1),
    ('补挂去掉同目标只补一次的护栏（注入失败时反复重渲染）',
     '$target[0] === lastEmbedReattachTarget) return false;', 'false) return false;', 1),
    ('嵌入块退回直接 append 到主面板之后（下一次变动面板跳动）',
     'if ($wrapper.length) $wrapper.first().before($el); else $block.append($el);', '$block.append($el);', 1),
    ('closePanel 虚拟化下仍写回 scrollTop',
     'if ($chat.length && !detectTTBounded()) {', 'if ($chat.length) {', 1),
    ('归位逻辑退回 $chatNode.find 语义（后代选择器）',
     "$chatNode.children('.mes').last();", "$chatNode.find('.mes').last();", 1),
    ('补挂选项不看归属规则（把不该显示的旧选项挂回来）',
     "missing(!isFloatMode() && shouldShowOptions() && lastOptionDataCheck !== ''", "missing(!isFloatMode() && lastOptionDataCheck !== ''", 1),
    # ── 第七批：选项归属（V17.7.5，用户实报：新 AI 楼生成中显示上一楼选项）──
    ('选项显隐不看归属楼（= 修复前：最新楼是 AI 楼就显示）',
     'return latest !== null && latest === optionsOwnerFloorKey && latest !== optionsSendSuppressedKey;',
     'return latest !== null && latest !== optionsSendSuppressedKey;', 1),
    ('生成中的数据变化也认领归属（DB 回退的上一楼选项挂到新楼）',
     'if (!hostGenerating) optionsOwnerFloorKey = getLatestFloorKey();',
     'optionsOwnerFloorKey = getLatestFloorKey();', 1),
    ('楼层身份不含 send_date（删楼后同楼号重生成仍显示旧选项）',
     "return `${i}|${m.swipe_id ?? 0}|${m.send_date ?? ''}`;", 'return `${i}|${m.swipe_id ?? 0}|`;', 1),
    ('楼层身份不含 swipe_id（滑到新回复仍显示旧选项）',
     "return `${i}|${m.swipe_id ?? 0}|${m.send_date ?? ''}`;", "return `${i}|0|${m.send_date ?? ''}`;", 1),
    ('隐藏/系统楼不再跳过', '            if (!m || m.is_system) continue;', '            if (!m) continue;', 1),
    ('quiet 后台生成也算前台生成',
     "if (dryRun || type === 'quiet' || (params && params.quiet_prompt)) return;", 'if (dryRun) return;', 1),
    ('停止生成不撤销「发送时先藏」',
     "on('GENERATION_STOPPED', onGenerationSettled);", "on('GENERATION_STOPPED', () => { hostGenerating = false; });", 1),
    ('该藏时不移除已挂的选项', '            if ($opts.length) $opts.remove();\n', '', 1),
    ('渲染不经归属门控（= 修复前的按钮生成条件）',
     'optionTables.length > 0 && shouldShowOptions()', 'optionTables.length > 0', 1),
    # ── 第八批：首页（关掉聊天后）助手欢迎语被当成 AI 楼（本 fork V17.8.4，移植自 Crino 上游 V17.7.7 的用户实报）──
    ('首页仍返回欢迎页的 chat[]（选项归属到欢迎语）',
     'return isNoChatOpen(ctx) ? [] : ctx.chat;', 'return ctx.chat;', 1),
    ('嵌入目标不判首页（仪表盘/选项挂到欢迎语上）',
     '        if (hostHasNoChatOpen()) return null; // 首页的助手欢迎语不是楼层（见 isNoChatOpen）\n', '', 1),
    ('「全部 AI 楼」范围不判首页', '        if (hostHasNoChatOpen()) return [];\n', '', 1),
    ('没有聊天 ID 不再视为首页', "return id === undefined || id === null || id === '';", 'return false;', 1),
    # ── 第九批：老行没补齐新列（本 fork V17.8.5，代码审查发现）──
    ('行数组不按表头补齐（新列看不到）', '        if (!(headerLen > row.length)) return row;', '        return row;', 1),
    # ── 第十批：批量删除跑到一半状态被外部改动（本 fork V17.8.6，代码审查发现）──
    ('批量删复验不冻结 row_id（记录被清空后当成放行）',
     'const expectedRowIds = new Map(pendingDeleteRowIds);', 'const expectedRowIds = pendingDeleteRowIds;', 1),
    ('批量删中途切聊天仍继续删',
     'if (chatEpoch !== epochAtStart) { abortedRows++; continue; }', '', 1),
    # ── 第十一批：漏填提醒（本 fork V17.8.7，并入社区脚本「可视化DLC」）──
    ('漏填：只改了数据的记录也算填过（手改一格就盖住漏填）',
     'const eventTracksFill = (ev, key) => !!ev && (listHasKey(ev.filledSheetKeys, key) || listHasKey(ev.groupKeys, key));',
     'const eventTracksFill = (ev, key) => !!ev && (listHasKey(ev.filledSheetKeys, key) || listHasKey(ev.groupKeys, key) || listHasKey(ev.changedSheetKeys, key));', 1),
    ('漏填：开场白也计入待填楼（新聊天一打开就亮）',
     '                eligible.push(idx);\n                if (idx !== 0) pending++;', '                eligible.push(idx);\n                pending++;', 1),
    ('漏填：旁白/工具楼也算可填楼',
     '                if (isNonFillAiFloor(chat[idx])) continue;\n                eligible.push(idx);', '                eligible.push(idx);', 1),
    ('漏填：不扣「跳过最新 N 层」',
     'const due = pending - s.skip >= s.freq;', 'const due = pending >= s.freq;', 1),
    ('漏填：频率 0 的表也提醒',
     '            if (!(freq > 0)) continue;', '', 1),
    ('漏填：记录自带的楼号不看（补填时前沿算到挂记录的那一楼）',
     'floor = Math.max(floor, Number.isFinite(own) && own > 0 ? own : msgFloor);', 'floor = Math.max(floor, msgFloor);', 1),
    ('漏填：不看导入基线',
     'const done = Math.max(tracked[s.key], baseline[s.key]);', 'const done = tracked[s.key];', 1),
    ('漏填：同一张表有多条单表存档点时取第一条（过期记录挡住真记录）',
     '        for (let i = ordered.length - 1; i >= 0; i--) {\n            const r = ordered[i];\n            if (r.recordKey === key',
     '        for (let i = 0; i < ordered.length; i++) {\n            const r = ordered[i];\n            if (r.recordKey === key', 1),
    ('漏填：单表存档点不排序（按出现顺序当最新）',
     '        return records.sort((left, right) => {', '        return records; records.sort((left, right) => {', 1),
    ('漏填：读别的隔离槽', 'const slot = box ? box[isoKey] : null;', "const slot = box ? (box[isoKey] || Object.values(box)[0]) : null;", 1),
    ('漏填：数据库正在填表时照样亮',
     "        if (filling) return none('busy');", '', 1),
    ('漏填：数据库没有忙碌接口也启用（旧库填表期间会乱亮）',
     "            || typeof api.isTableFillInProgress !== 'function'\n", '', 1),
    ('漏填：零层模式（每次读到副本）不停用',
     "if (!isObjRecord(data) || data !== again) return none('ok');", "if (!isObjRecord(data)) return none('ok');", 1),
    ('漏填：开关关着照样算',
     "if (getConfig().overdueHint === false) return none('off');", '', 1),
    ('漏填：「跳过 N 层」看到一次就提高（填表中途失败会把提醒关掉）',
     '        if (overdueSkipCandidate === seen) {', '        if (true) {', 1),
    ('漏填：换聊天后拿上一个聊天的前沿来比',
     'const prev = overdueSeen.chatId === chatId ? overdueSeen.tracked : null;', 'const prev = overdueSeen.tracked;', 1),
    ('漏填：忙的时候不再回头看（填表失败后永远不亮）',
     "if (res && res.status === 'busy') scheduleOverdueCheck(OVERDUE_BUSY_RECHECK_MS);", '', 1),
    ('漏填：酒馆正在生成回复时照样算（流式输出的新楼被当成漏填）',
     'if (bulkOpActive || fillPollTimer || catchupTimer || hostStillGenerating()) return none(', 'if (bulkOpActive || fillPollTimer || catchupTimer) return none(', 1),
    ('漏填：酒馆漏发生成结束时被卡住（不看停止按钮）',
     "            if (stop && getComputedStyle(stop).display === 'none') return false;\n", '', 1),
    # ── 第十二批：V17.8.8（回复太短不算漏填、发送后没生成把选项放回来、空选项表不反复重绘、卡槽不列选项表）──
    ('漏填：回复太短的楼照样算漏填（数据库默认门槛 500，每条短回复都亮）',
     'const deferredShort = due && checkLength && !hasFillableBatch(chat, toFill, s.batch, minReplyLength);', 'const deferredShort = false;', 1),
    ('漏填：一批看的是第一楼的长度（数据库看最后一楼）',
     'replyLengthOf(chat[batch[batch.length - 1]]) >= minReplyLength', 'replyLengthOf(chat[batch[0]]) >= minReplyLength', 1),
    ('漏填：切批前没去掉「跳过最新 N 层」',
     '!hasFillableBatch(chat, toFill, s.batch, minReplyLength)', '!hasFillableBatch(chat, eligible, s.batch, minReplyLength)', 1),
    ('漏填：切批时把开场白丢掉（数据库的待填楼里有它）',
     '                eligible.push(idx);\n                if (idx !== 0) pending++;', '                if (idx !== 0) { eligible.push(idx); pending++; }', 1),
    ('漏填：每批几楼不看表自己的设置',
     'batch: rawBatch > 0 ? rawBatch : (Number(globalBatch) > 0 ? Number(globalBatch) : 3),', 'batch: (Number(globalBatch) > 0 ? Number(globalBatch) : 3),', 1),
    ('漏填：全局每批几楼读不到时按 1（数据库按 3）',
     'batch: rawBatch > 0 ? rawBatch : (Number(globalBatch) > 0 ? Number(globalBatch) : 3),', 'batch: rawBatch > 0 ? rawBatch : (Number(globalBatch) > 0 ? Number(globalBatch) : 1),', 1),
    ('漏填：正好等于门槛的回复也当成太短（数据库是「小于」才跳过）',
     ') >= minReplyLength) return true;', ') > minReplyLength) return true;', 1),
    ('漏填：门槛只读 mes 不读 message',
     "const t = m && (m.mes || m.message || '');", "const t = m && (m.mes || '');", 1),
    ('漏填：不从数据库读最小回复长度（等于没修）',
     'const minReplyLength = Math.max(0, Number(cfg && cfg.autoUpdateTokenThreshold) || 0);', 'const minReplyLength = 0;', 1),
    ('漏填：太短没填的楼也拿来认「跳过最新 N 层」',
     's.followsGlobalSkip && !s.tailShort && Object.prototype', 's.followsGlobalSkip && Object.prototype', 1),
    ('发送看门狗：点了发送不起看门狗（斜杠命令后选项一直藏着 = 修复前）',
     "        if (isFloatMode()) clearFloatOptions();\n        armSendWatch();", "        if (isFloatMode()) clearFloatOptions();", 1),
    ('发送看门狗：看到一次不忙就放（酒馆还没来得及亮停止按钮）',
     '            if (idleTicks >= 2) {', '            if (idleTicks >= 1) {', 1),
    ('发送看门狗：不管酒馆是不是在生成',
     '            idleTicks = busy ? 0 : idleTicks + 1;', '            idleTicks = idleTicks + 1;', 1),
    ('发送看门狗：认不出酒馆状态也放（没有停止按钮的页面上生成中途选项冒出来）',
     '            if (busy === null) return;\n', '', 1),
    ('发送看门狗：用户楼入楼后还接着看',
     'if (optionsSendSuppressedKey !== key || getLatestFloorKey() !== key) return;', 'if (optionsSendSuppressedKey !== key) return;', 1),
    ('发送看门狗：body 上的 data-generating 不认',
     "            if (doc.body && doc.body.dataset && doc.body.dataset.generating === 'true') return true;\n", '', 1),
    ('空选项表：楼层事件照旧每次整体重绘',
     'if (!$opts.length && !nothingToShow && !inEditingContext() && getEmbeddedTargetBlock()) {', 'if (!$opts.length && !inEditingContext() && getEmbeddedTargetBlock()) {', 1),
    ('空选项表：标记不随选项数据变化失效（新选项填进来也不重绘）',
     "&& optionsNothingToShowKey === `${lastOptionDataCheck}|${getLatestFloorKey()}`;", '&& true;', 1),
    ('选项表判断：只是某列带「选项」字样的表也被当成选项表',
     "&& headersNoId.every(h => String(h).trim().startsWith('选项'));", "&& headersNoId.some(h => String(h).includes('选项'));", 1),
    ('仪表盘卡槽：绑定表格里又列出选项表',
     'const tableNames = Object.keys(processedTables).filter(n => !isOptionSheetEntry(n, processedTables[n]));', 'const tableNames = Object.keys(processedTables);', 1),
    ('漏填：悬浮球主球展开着也加呼吸环',
     "ball.classList.toggle('acu-float-overdue', on && idle);", "ball.classList.toggle('acu-float-overdue', on);", 1),
    ('漏填：悬浮球主球熄灭后悬停文字不还原',
     '                    ball.title = overdueBallBaseTitle;', '', 1),
    ('漏填：结果不画到按钮上',
     '            $btn.toggleClass(OVERDUE_BREATH_CLASS, on);', '', 1),
    ('提示气泡：批量删的「正在删除 N 行」把选项对象写回标题位（= V17.8.6–V17.8.8：真酒馆里抛错，一行都不删）',
     "window.toastr.info(`正在删除 ${totalRows} 行，请稍候…`, '', { timeOut: 2500 })",
     "window.toastr.info(`正在删除 ${totalRows} 行，请稍候…`, { timeOut: 2500 })", 1),
    ('提示气泡：点亮着的 ⚡ 时那句话把选项对象写回标题位（= V17.8.7–V17.8.8：真酒馆里点了没反应）',
     "window.toastr.info(overdueSummaryText(), '', { timeOut: 4000 })",
     "window.toastr.info(overdueSummaryText(), { timeOut: 4000 })", 1),
    ('提示气泡：存储满的警告把选项对象写回标题位（= V17.8.2–V17.8.8：真酒馆里第一次改设置中断）',
     "再试。', '', { timeOut: 8000 })", "再试。', { timeOut: 8000 })", 1),
    # ── 第十四批：V17.8.10 设置的导出 / 导入 / 随酒馆保存 ──
    ('设置导入：颜色只看开头是不是 #（= DLC 的做法：别人的配置文件能往页面里塞代码）',
     "/^#[0-9a-f]{6}$/i.test(v)", "v.startsWith('#')", 1),
    ('设置导入：对象自带的名字也当表名收',
     'v.length <= 200 && !(v in {})', 'v.length <= 200', 1),
    ('设置导入：把「允许手动编辑表格」也跟着打开',
     '{ ...(ui || {}), allowTableEdit: editBefore }', '{ ...(ui || {}) }', 1),
    ('设置同步：不比新旧，总是用酒馆里的（旧页面盖回来的旧设置会赢）',
     'if (rec.id !== meta.id || rec.at > meta.at) {', 'if (true) {', 1),
    ('设置同步：不看账号，只比编号（会盖掉另一个酒馆账号的记录）',
     'if (rec.id !== meta.id || rec.at > meta.at) {', 'if (rec.at > meta.at) {', 1),
    ('设置同步：记录被旧页面盖没了也不补存',
     '            if (meta.on) pushSettingsToTavern();\n            return;', '            return;', 1),
    ('设置同步：没写进本机存储也说自己是最新（下次打开拿旧设置盖掉酒馆里的）',
     'at: saved ? rec.at : 0 });', 'at: rec.at });', 1),
    ('设置同步：内容没变也存（每次打开都把酒馆设置整个存一遍）',
     'if (!force && rec && rec.on === true', 'if (false && rec && rec.on === true', 1),
    ('设置同步：把面板高度、球的位置也同步过去',
     '            if (item.deviceOnly && !includeDeviceOnly) return;\n            const v = item.read();', '            const v = item.read();', 1),
    ('设置同步：别的标签页改了设置，本页也去存一遍酒馆设置',
     'storage: collectSettings(false) }, false);\n    };\n    // 直接问', 'storage: collectSettings(false) });\n    };\n    // 直接问', 1),
    ('设置同步：第一次被换掉时不留本机原来的设置',
     'if (!meta.on || meta.id !== rec.id) backedUp =', 'if (false) backedUp =', 1),
    ('分表开关：从全局模板重拼（本聊天自己的表和改动全丢）',
     'const list = chatTpl.sheets.map(c => ({ c, g: globalOf.get(c) || null }))', 'const list = globalTpl.sheets.map(g => ({ c: null, g }))', 1),
    ('分表开关：把聊天里的数据行当模板交回去',
     'copy.content = [head, ...cloneJson(rows)];', '', 1),
    ('分表开关：丢掉模板自带的初始行',
     'copy.content = [head, ...cloneJson(rows)];', 'copy.content = [head];', 1),
    ('分表开关：不核对人是不是已经切走',
     'if (!stillHere()) return { ok: false, switched: true };', '', 1),
    ('分表开关：数据库填表途中照样写',
     "if (typeof api.isTableFillInProgress === 'function' && api.isTableFillInProgress()) return { ok: false,", "if (false) return { ok: false,", 1),
    ('分表开关：数据库拒绝了也记进方案',
     'if (!res || !res.success) return { ok: false, switched', 'if (!res || !res.success) return { ok: false, x: rememberCardStates(job.card, view.globalTpl.sheets, job.states), switched', 1),
    ('分表开关：不处理老模板的 0（停更被当成跟随全局）',
     'if (mate.updateConfigUiSentinel !== -1) {', 'if (false) {', 1),
    ('分表开关：本来就停更的表恢复不了填表',
     "uc.updateFrequency = sheetFrequency(g.raw) || -1;", 'uc.updateFrequency = sheetFrequency(g.raw);', 1),
    ('分表开关：按 key 优先对表（名字不看）',
     'chatSheets.find(c => c.canon === g.canon)', 'chatSheets.find(c => c.key === g.key)', 1),
    ('分表开关：引用提醒只看包含、不看整词',
     'if (!isNameChar(t[i - 1]) && !isNameChar(t[i + n.length])) return true;', 'return true;', 1),
    ('分表开关：旧脚本记的方案读错（停更的表被打开）',
     "(entry.names || st !== 'on')", 'true', 1),
    ('分表开关：方案不进导出和同步',
     '        { key: STORAGE_KEY_CARD_SHEETS, clean: cleanCardSheetPlans,', '        // { key: STORAGE_KEY_CARD_SHEETS, clean: cleanCardSheetPlans,', 1),
]


def run_suites(repo, target):
    r = subprocess.run(['node', os.path.join(repo, 'tests', 'run-all.js'), '--', target],
                       capture_output=True, cwd=repo, encoding='utf-8', errors='replace')
    return r.returncode, (r.stdout or '') + (r.stderr or '')


def parse(out):
    per = {}
    for line in out.splitlines():
        if line.startswith(('✓', '✗')):
            name = line[1:].strip().split()[0]
            per[name] = 'FAIL' if line.startswith('✗') else 'ok'
    return per


def main():
    if not os.path.isdir(WORK):
        os.makedirs(WORK, exist_ok=True)
    base_code, base_out = run_suites(REPO, SRC)
    baseline = parse(base_out)
    total_base = base_out.count(' passed,')
    print('基线: %s' % ('OK' if base_code == 0 else 'FAIL'))
    print('套件: ' + ', '.join('%s=%s' % (k, v) for k, v in baseline.items()))
    print()

    rows = []
    for i, (label, needle, repl, occ) in enumerate(INJECTIONS):
        dst = os.path.join(WORK, 'sab%02d.js' % i)
        s = io.open(SRC, encoding='utf-8').read()
        count = s.count(needle)
        if count < occ:
            # 锚点未命中 = 矩阵自身已失效（生产代码演进了，注入打不进去）。
            # 这种情况**必须算失败**：否则矩阵会随着代码演进而静默退化，
            # 而它声称要防的恰恰就是这种退化。
            rows.append((label, ['<锚点未命中：出现 %d 次，需要第 %d 次>' % (count, occ)], count, 'stale'))
            continue
        idx = -1
        for _ in range(occ):
            idx = s.index(needle, idx + 1)
        io.open(dst, 'w', encoding='utf-8', newline='').write(s[:idx] + repl + s[idx + len(needle):])
        code, out = run_suites(REPO, dst)
        res = parse(out)
        caught = [k for k, v in res.items() if v == 'FAIL']
        rows.append((label, caught or ['<无人发现>'], count, 'ok' if caught else 'missed'))
        os.remove(dst)

    print('=' * 78)
    missed = 0
    stale = 0
    for label, caught, count, kind in rows:
        if kind == 'missed':
            mark = '✗'
            missed += 1
        elif kind == 'stale':
            mark = '!'
            stale += 1
        else:
            mark = '✓'
        print('%s %-46s → %s' % (mark, label[:46], ', '.join(caught) if caught else ''))
    print('=' * 78)
    print('注入 %d 处：无人发现 %d，锚点失效 %d' % (len(rows), missed, stale))
    if stale:
        print('⚠ 有注入的锚点已不存在——矩阵与生产代码脱节，请更新 INJECTIONS。')
    return 1 if (missed or stale) else 0


sys.exit(main())
