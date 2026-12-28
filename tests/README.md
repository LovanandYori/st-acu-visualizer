# 前端测试

零依赖（只用 Node 内置 `fs` / `vm` / `path` / `child_process`）。这是单文件前端扩展，
引入 vitest/jest 只会让「clone 下来就能 `node` 跑」这个属性失效。

```bash
node tests/run-all.js                                     # 全部（除跨仓契约）
node tests/run-all.js --db <TT库> --db <ST库>              # 附带数据库契约探针
node tests/run-all.js --only write-identity               # 只跑名字匹配的
node tests/run-all.js -- <某个 index.js>                  # 针对被改坏的副本跑（注入实验用）
python tests/sabotage-matrix.py                            # 注入矩阵：验证测试本身有没有牙齿
```

## 三条硬规矩

**1. 测真实源码，不测复制品。**
所有行为测试都用 `helpers/extract.js` 从 `index.js` 里**抽取真实代码区间**，
注入依赖后在 `vm` 里以 `'use strict'` 执行。理由是本项目踩过的两次坑：
复制实现的测试证明的是副本（生产改了它照样绿）；只 grep 源码字符串的断言
在任何行为保持的重构下都会红。`vm` 沙箱刻意用 strict —— 历史上两次
「`node --check` 通过、运行时炸」都是 strict 下的 `ReferenceError`
（丢了 `const` 声明 / 悬空标识符），非 strict 会静默建全局变量把问题盖掉。

**2. 每个契约只有一个 owner。**
保存路径拆成 `save-pipeline`（Impl=写不写/写到哪，Wrapper=并发排队），
只读开关只有 `read-only-gates` 拥有。两个套件不重复守同一契约。

**3. 测试名字不许承诺超出输入的东西。**
两个真实踩过的例子：`n ≤ 40 全采样` 其实是 `content.length ≤ 40`
（数据行 + 表头，step=ceil(n/40)）；把 `null` 放在标题位上时表卡片渲染器
整格跳过，断言会「因为什么都没渲染」而假通过。这类名字看起来在守契约，
实际什么都证明不了。

## 套件与所守契约

| 套件 | 守什么 | 关键手法 |
|---|---|---|
| `extract-self` | **抽取器自身**：花括号配平（正则字面量 / 模板串插值 / 注释里的括号）、未闭合块注释不死循环、锚点不唯一必须报错、`sliceDecl` 不吞下一条声明 | 抽取器是全套的地基：配平错一个括号就会抽错代码，而断言仍全绿 |
| `tt-host-coupling` | **宿主契约**（TT 2.4.0；fault 入口与 2.3.0 逐字一致）：消息选择器必须是 `#chat` 直属子 `.mes`（同 `directMessages()` 的 `:scope > .mes`）；`detectTTBounded` 三条路径；bounded 下不得直挂 `#chat`（那是宿主唯一真实 fault 入口 `unknown direct child`）；不复用宿主选择器类名（`mes_text` / `mesIDDisplay`） | 假 DOM 证明 `:scope > .mes` 与后代选择器会分叉；`detectTTBounded` 真跑三条路径（含抛错 fail-safe） |
| `options-ownership` | **行动选项归属**（V17.7.5 用户定的规则：当且仅当最新楼层是 AI 楼、且这一楼有自己的选项时才显示）：最新楼层身份（跳过隐藏/系统楼、用户楼为 null、含 swipe_id 与 send_date）；生成中的数据变化（DB 回退到上一楼）不认领；用户实报场景逐步回放；滑动/滑回/删楼重生成；quiet/dryRun 不算前台生成；停止生成撤销「发送时先藏」；拿不到 chat 时保持旧行为；**首页（没有打开的聊天）时宿主塞进 chat[] 的助手欢迎语不算楼层**（本 fork V17.8.4，移植自 Crino 上游 V17.7.7 的用户实报）；**点了发送酒馆却没去生成（斜杠命令 / 没连上 API）时约 4 秒后把选项放回来**，真在生成、数据库在做发送前任务、认不出酒馆状态时都不放；选项表为空时楼层事件不反复整体重绘；哪些表算选项表（导航栏与仪表盘卡槽共用）（V17.8.8） | 真实的 `trySubscribeFloorEvents` 订阅到假事件总线，按宿主事件顺序回放；假计时器异步排队（同步执行会掩盖「已排程」标记清不掉）。O-7 是源码顺序检查（`renderInterface` 体量太大无法整体进 vm），如实标注 |
| `tt-virtualization` | **虚拟化下嵌入块的生命周期**（不 fault 之后面板还对不对）：只有 `.mes` 增删算楼层变动、spacer 重插不算；「最新 AI 楼」按 `chat[]` 认定、未挂载返回 null；楼层重建后补挂（缺块才重渲染、同目标只补一次、选项按归属规则判断要不要补）；补挂重渲染后不再拿旧 wrapper 归位；嵌入块插在同楼主面板之上；`closePanel` 虚拟化下不写回 scrollTop | 自带极简假 DOM + 假 jQuery，真跑 `handleChatMutation` 等真实源码；V-2 含「DOM 倒序法会挑中历史楼」对照组 |
| `write-identity` | 身份闸门的**锚点/基准分工**（锚点=用户所见取缓存、基准=DB 现状取活引用）；row_id/表头不符→拒；空串表头参与比对；catch 必须 fail-closed；脏数据 fail-closed；活引用不可用时回退 | 活引用与缓存克隆是**两个不同对象**；含一个「锚点也读活引用则闸门恒过」的对照组，证明测试有区分力 |
| `row-edit-two-phase` | 整行编辑先校验后落笔：空表头列、与 DB 提交选项同名的列一律拒提交并说明；提交键用原始表头；身份闸门基准取活引用 | 假 `dialog` 提供 `find('textarea').each`；live/cache 分离 |
| `cell-edit-guard` | 值未变则不写库/不动 DOM；`null≡''`、`0≢''`；读不到旧值时 fail-open 不吞写入；写失败回滚 | Proxy 间谍区分「读属性」与「真正调用」 |
| `cache-freshness` | 活引用隔离；同 key 整表原地替换必须检出；未变时复用缓存；`dataVersion` 语义；采样边界如实钉住 | **不桩** `sheetFingerprints`/`cloneTableDataPartial`，注入计数版 `structuredClone` |
| `data-plumbing` | `processJsonData` 以**表名**为键、跳过表头行、**不改传入对象**（批量删会把 DB 活引用喂进来）；`lightFingerprint` 的轮询变更检测 | 函数直接吃**同一个对象实例**（不 JSON 序列化，否则 mutate 失效、身份断言测不到） |
| `read-only-gates` | 只读时三条写库路径（impl / `insertRow` / 批量 `deleteRow`）一条都碰不到；批量删期间 `bulkOpActive` 挂起通知；批量删进行中状态被外部改动（行身份记录被清空 / 行被挪动 / 切聊天）时不按旧行号删错行（V17.8.6，E-3d）；查看交互完好；DB 通知仍注册得上 | Proxy 间谍 + 循环内状态观察点；批量删分支按「`deleteRow` 之前最后一次命中」锚定 |
| `overdue-hint` | **漏填提醒**（V17.8.7；V17.8.8 加「回复太短」：数据库会跳过最后一楼不到最小回复长度的批，数据库现在去填也什么都不填的表不算漏填，切批含开场白占位、先去掉跳过的层、表自己的每批几楼优先，太短没填的楼不拿来认「跳过最新 N 层」）：待填楼 >= 该表频率才算漏填、开场白不计、频率 0 不参与；「已填到第几楼」的每种记录来源都认，只改数据没有填表标记的不算；同一张表多条单表存档点只认排在最后的；导入基线；旁白/工具楼不可填；表自己的频率与跳过层数优先于全局；开关关着 / 数据库太旧 / 正在填表 / 酒馆正在生成 / 零层模式不算；全局「跳过最新 N 层」从填表结果里认（连续两次才提高、降低立刻生效、换聊天不串）；画到按钮和悬浮球主球上、忙时 4 秒后再看 | 真跑从 `OVERDUE_BREATH_CLASS` 到 `getReplacedInfoForMesid` 之前的整段源码；假计时器手动触发。与数据库实现是否一致不在这里证明，见下面「对照测试」 |
| `config-persist` | 设置写入：正常写入清缓存；存储被高亮快照占满时腾出后重试；一直写不进时新设置留在内存、本次页面生效、只提示一次、返回 false；后续改动不丢前一次的设置 | 真跑 `getConfig`/`saveConfig` 源码，假 `localStorage` 按模式抛 Quota 错 |
| `settings-sync` | **设置的导出 / 导入 / 随酒馆保存**（V17.8.10）：外来内容逐项核对（能拼进 HTML / CSS 的字符串进不来）；导出再导入不变、认 DLC 的文件；导入不改「允许手动编辑表格」；多设备：一台打开别的自动用上、本机原来的留一份、两边一样时谁都不再存；没刷新的旧页面把酒馆里的记录盖回旧的 / 盖没了，本机更新的那份会补存回去；存储满时不会拿本机旧设置盖掉酒馆里的；同一浏览器换酒馆账号不串 | 模拟几台设备（各一份 localStorage）连同一个「服务器」，酒馆存设置照 ST 1.20.1 写成「用本页内存整个覆盖」；每条盖回去的场景先断言「确实被盖了」再断言恢复 |
| `card-sheets` | **角色卡分表开关**（V17.9.1）：以当前聊天的模板为底、本聊天自己的表和改动不丢；停更 / 恢复；方案按卡记、换模板按名字对回来、旧脚本的格式照读；动态查询的引用提醒；人切走 / 数据库忙 / 被拒时不写不记 | 假的模板接口记录提交内容；真数据库上的整套流程在 `sheet-toggler-harness.py`（要数据库仓库根目录的 `index.js`） |
| `render-cells` | DB 的 `null` 不渲染成字面量；`0`/`false` 不被吞；`cellStr` 作用域完整；>50 阈值；表头下标与标题格跳过；`<` `"` `'` `&` 四类转义 | 两处渲染语句**分档**（表卡片 vs 快速查看契约不同）；异常被捕获，不崩套件 |
| `save-pipeline` | 精确写被拒**绝不**降级全量 import；行下标 1-based；缺 `sheet_*` 键拒存；保存串行化且失败不吞后续 | 断言「间谍记录到的调用参数」而非源码字符串 |
| `manual-update-contract` | 手动填表**必须**显式传 `{confirm:true}`（ST 1.0.0 起无参调用会 `skipConfirm`，跳过那道「会删除 checkpoint」的高风险确认框）；恰好一处调用点；旧签名忽略多余实参 | 真跑调用表达式验证实参确实传到 DB |
| `toast-calls` | **提示气泡（toastr）的调用写法**（V17.8.9，用户反馈「一批量删就没反应」）：酒馆把 toastr 配成 `escapeHtml:true`，第二个参数（标题）不是字符串就抛错、后面的代码全不执行；每一处调用的标题位要么不写、要么是字符串字面量，选项对象只能在第三个；消息位不是一看就不是字符串的东西 | `helpers/toast-calls.js` 把每处调用的实参按顶层逗号切开（认字符串、模板串、注释、嵌套括号），带对照组。**这是源码写法检查，如实标注**：运行时传进去的值由浏览器场景测试里「照真酒馆脾气抛错」的假 toastr 守 |
| `db-contract` | 跨仓公开 API 契约：13 方法在位、`exportTableAsJson` 返回**活引用**、null 表示、1-based 行下标、`parseMutationOptions_ACU` 从 `rowData` 读选项、DB 侧显式跳过 `isImportMode`、撞名 fail-loud | 直接读数据库源码；**每条断言打印它匹配到的文件与片段**（存在性断言光看 PASS 无意义）；给了路径却不存在 → 硬失败；语料为空 → 硬失败 |

## 注入矩阵（`sabotage-matrix.py`）

**116 处真实缺陷注入，116 处全部被至少一个套件发现。** 这份矩阵是本仓测试有效性的唯一客观证据；
改动测试或生产代码后请重跑，退出码非 0 表示「有注入无人发现」**或**「有注入锚点已失效」。

<details>
<summary>展开（第一批：作者自己的心智模型内）</summary>

```
✓ 采样步长改坏（只采首行+末行）                      → cache-freshness
✓ 第三信号从早退条件摘掉（= V17.6.10 之前）           → cache-freshness
✓ 第三信号基准提前到早退判定之前                      → cache-freshness
✓ 删掉第三信号的状态声明（= 悬空引用）                → cache-freshness
✓ 身份复验改回读缓存克隆（= 静默覆盖回归）            → write-identity
✓ 身份复验改回读缓存克隆（批量删快照）                → read-only-gates
✓ 删掉单元格等值判据（= V17.6.10 之前：无条件写）     → cell-edit-guard
✓ modelReadable 无条件为真（吞合法写入）              → cell-edit-guard
✓ 整行编辑：去掉空表头拒提交（= 两段式之前）          → row-edit-two-phase
✓ 整行编辑：去掉保留名列拒提交                        → row-edit-two-phase
✓ 整行编辑：提交键改用 trim 后的表头                  → row-edit-two-phase
✓ 整行编辑：身份闸门基准改回缓存克隆                  → row-edit-two-phase
✓ 渲染退回 String(cell)（null 渲染成字面量）         → render-cells
✓ 删掉 cellStr 声明（node --check 查不出）            → render-cells
✓ 删掉只读闸门（insertRow 直连路径）                  → read-only-gates
✓ hasPreciseApi 探测失效 → 降级全量 import（整库回退）→ save-pipeline
✓ 保存不再串行化（并发覆盖）                          → save-pipeline
```

</details>

<details>
<summary>展开（第二批：来自独立复核，全部落在上述心智模型<b>之外</b>）</summary>

```
✓ readRowId 也改读活引用（锚点塌缩：改所见却写另一行）   → write-identity
✓ 身份复验去掉活引用回退（老库直接取不到数据）          → write-identity
✓ verifyRowIdentity 的 catch 改成 fail-open            → write-identity
✓ expectedHeader 改成真值判断（空串表头列位移漏拦）     → write-identity
✓ processJsonData 键换成 sheetId（表名索引全取不到）    → data-plumbing
✓ lightFingerprint 恒返回空串（轮询再也发现不了变化）   → data-plumbing
✓ 表头下标错位 headers[cIdx-1] → headers[cIdx]        → render-cells
✓ 不再跳过标题格（标题被重复渲染）                     → render-cells
✓ escapeHtml 去掉单引号转义（可逃逸属性）              → render-cells
✓ 批量删期间不再挂起通知（data_replace 冲突源）        → read-only-gates
```

</details>

<details>
<summary>展开（第五批：TT 宿主耦合）</summary>

```
✓ 消息选择器退回后代语义（与宿主 directMessages 边界不一致）   → tt-host-coupling
✓ 归位逻辑退回 $chat.find 语义（后代选择器）                → tt-host-coupling
✓ 删掉 detectTTBounded 的 localStorage 老宿主兜底            → tt-host-coupling
✓ detectTTBounded 的 catch 不再 fail-safe 到 bounded         → tt-host-coupling
✓ 前端自造 class 混入宿主选择器类名 mes_text                 → tt-host-coupling
```

</details>

<details>
<summary>展开（第六批：V17.7.4 TT 虚拟化下的嵌入块生命周期）</summary>

```
✓ 最新 AI 楼退回 DOM 倒序法（往上翻时挂到视口里的历史楼）       → tt-virtualization
✓ spacer-only 变动不再跳过（每次投影提交多一次强制重排）       → tt-virtualization
✓ 楼层判定把 spacer 也算成楼层变动                             → tt-virtualization
✓ 补挂重渲染后仍拿旧 wrapper 归位（插回一份脱离的旧面板）       → tt-virtualization
✓ 补挂去掉同目标只补一次的护栏（注入失败时反复重渲染）         → tt-virtualization
✓ 嵌入块退回直接 append 到主面板之后（下一次变动面板跳动）     → tt-virtualization
✓ closePanel 虚拟化下仍写回 scrollTop                          → tt-virtualization
✓ 归位逻辑退回 $chatNode.find 语义（后代选择器）               → tt-host-coupling
```

（第六批原有两条「发送后隐藏」相关注入，随 V17.7.5 改为按归属楼显隐而移除，改由第七批覆盖。）
最后一条是 V17.7.3 的漏网：当时 T-1 的正则只认 `$chat.find`，归位逻辑里两处
`$chatNode.find('.mes')` 没被拦下，本轮改为匹配任何 `$chat*` 变量名。

</details>

<details>
<summary>展开（第七批：V17.7.5 选项归属，用户实报「新 AI 楼生成中显示上一楼选项」）</summary>

```
✓ 补挂选项不看归属规则（把不该显示的旧选项挂回来）             → tt-virtualization
✓ 选项显隐不看归属楼（= 修复前：最新楼是 AI 楼就显示）         → options-ownership
✓ 生成中的数据变化也认领归属（DB 回退的上一楼选项挂到新楼）     → options-ownership
✓ 楼层身份不含 send_date（删楼后同楼号重生成仍显示旧选项）     → options-ownership
✓ 楼层身份不含 swipe_id（滑到新回复仍显示旧选项）              → options-ownership
✓ 隐藏/系统楼不再跳过                                          → options-ownership
✓ quiet 后台生成也算前台生成                                   → options-ownership
✓ 停止生成不撤销「发送时先藏」                                 → options-ownership
✓ 该藏时不移除已挂的选项                                       → options-ownership
✓ 渲染不经归属门控（= 修复前的按钮生成条件）                   → options-ownership
```

「隐藏/系统楼不再跳过」第一版**无人发现**：用例里的隐藏楼恰好是用户楼，跳不跳结果都是 null。
改成隐藏的非用户楼后才有区分力——又一次说明矩阵要跑，不能凭用例名字判断有没有牙齿。

</details>

<details>
<summary>展开（第八批：V17.8.4（移植 Crino 上游 V17.7.7）首页助手欢迎语被当成 AI 楼，用户实报「关掉聊天后首页还有选项」）</summary>

```
✓ 首页仍返回欢迎页的 chat[]（选项归属到欢迎语）                → options-ownership
✓ 嵌入目标不判首页（仪表盘/选项挂到欢迎语上）                  → options-ownership
✓ 「全部 AI 楼」范围不判首页                                   → options-ownership
✓ 没有聊天 ID 不再视为首页                                     → options-ownership
```

</details>

<details>
<summary>展开（第九、十批：V17.8.5 老行没补齐新列；V17.8.6 批量删除跑到一半状态被外部改动）</summary>

```
✓ 行数组不按表头补齐（新列看不到）                    → render-cells
✓ 批量删复验不冻结 row_id（记录被清空后当成放行）      → read-only-gates
✓ 批量删中途切聊天仍继续删                            → read-only-gates
```

「上一批没删完时再点一次不得再起一轮」这条护栏在按钮的点击处理函数最前面，vm 里抽的是分支体，
够不到它；由浏览器场景 T23 守（假数据库的 `deleteRow` 延迟 800ms，中途再点一次）。

</details>

<details>
<summary>展开（第三批：V17.7.2 因 ST 库 1.0.0 引入的回归）</summary>

```
✓ manualUpdate 退回无参调用（跳过高风险确认框）          → manual-update-contract
```

</details>

<details>
<summary>展开（第十一批：V17.8.7 漏填提醒）</summary>

```
✓ 只改了数据的记录也算填过（手改一格就盖住漏填）            → overdue-hint
✓ 开场白也计入待填楼（新聊天一打开就亮）                    → overdue-hint
✓ 旁白/工具楼也算可填楼                                    → overdue-hint
✓ 不扣「跳过最新 N 层」                                    → overdue-hint
✓ 频率 0 的表也提醒                                        → overdue-hint
✓ 记录自带的楼号不看                                       → overdue-hint
✓ 不看导入基线                                             → overdue-hint
✓ 同一张表有多条单表存档点时取第一条                        → overdue-hint
✓ 单表存档点不排序                                         → overdue-hint
✓ 读别的隔离槽                                             → overdue-hint
✓ 数据库正在填表时照样亮                                   → overdue-hint
✓ 数据库没有忙碌接口也启用                                 → overdue-hint
✓ 零层模式（每次读到副本）不停用                           → overdue-hint
✓ 开关关着照样算                                           → overdue-hint
✓ 「跳过 N 层」看到一次就提高                              → overdue-hint
✓ 换聊天后拿上一个聊天的前沿来比                           → overdue-hint
✓ 忙的时候不再回头看（填表失败后永远不亮）                  → overdue-hint
✓ 酒馆正在生成回复时照样算（流式输出的新楼被当成漏填）      → overdue-hint
✓ 酒馆漏发生成结束时被卡住（不看停止按钮）                  → overdue-hint
✓ 悬浮球主球展开着也加呼吸环                               → overdue-hint
✓ 悬浮球主球熄灭后悬停文字不还原                           → overdue-hint
✓ 结果不画到按钮上                                         → overdue-hint
```

</details>

<details>
<summary>展开（第十二批：V17.8.8 回复太短不算漏填、发送后没生成把选项放回来、空选项表、卡槽不列选项表）</summary>

```
✓ 回复太短的楼照样算漏填（数据库默认门槛 500，每条短回复都亮）  → overdue-hint
✓ 一批看的是第一楼的长度（数据库看最后一楼）                  → overdue-hint
✓ 切批前没去掉「跳过最新 N 层」                              → overdue-hint
✓ 切批时把开场白丢掉（数据库的待填楼里有它）                  → overdue-hint
✓ 每批几楼不看表自己的设置                                  → overdue-hint
✓ 全局每批几楼读不到时按 1（数据库按 3）                     → overdue-hint
✓ 正好等于门槛的回复也当成太短                              → overdue-hint
✓ 门槛只读 mes 不读 message                                → overdue-hint
✓ 不从数据库读最小回复长度（等于没修）                       → overdue-hint
✓ 太短没填的楼也拿来认「跳过最新 N 层」                      → overdue-hint
✓ 点了发送不起看门狗（斜杠命令后选项一直藏着 = 修复前）       → options-ownership
✓ 看到一次不忙就放（酒馆还没来得及亮停止按钮）               → options-ownership
✓ 不管酒馆是不是在生成                                      → options-ownership
✓ 认不出酒馆状态也放                                        → options-ownership
✓ 用户楼入楼后还接着看                                      → options-ownership
✓ body 上的 data-generating 不认                            → options-ownership
✓ 空选项表：楼层事件照旧每次整体重绘                         → options-ownership
✓ 空选项表：标记不随选项数据变化失效                         → options-ownership
✓ 只是某列带「选项」字样的表也被当成选项表                   → options-ownership
✓ 仪表盘卡槽：绑定表格里又列出选项表                         → options-ownership
```

</details>

<details>
<summary>展开（第十三批：V17.8.9 提示气泡把选项对象写在标题位上）</summary>

```
✓ 批量删的「正在删除 N 行」把选项对象写回标题位（真酒馆里抛错，一行都不删） → toast-calls
✓ 点亮着的 ⚡ 时那句话把选项对象写回标题位（真酒馆里点了没反应）           → toast-calls
✓ 存储满的警告把选项对象写回标题位（真酒馆里第一次改设置中断）             → toast-calls
```

</details>

<details>
<summary>展开（第十四批：V17.8.10 设置的导出 / 导入 / 随酒馆保存）</summary>

11 处，全部由 `settings-sync` 发现：颜色只看开头是不是 #；对象自带的名字当表名收；导入时跟着打开编辑开关；
不比新旧总用酒馆里的；不看账号只比编号；记录没了不补存；没写进本机也说自己最新；内容没变也存；
把面板高度也同步；别的标签页改了本页也去存；第一次被换掉时不留备份。

</details>

第二批的由来值得记住：**第一批 17 条全绿时，套件仍有 10 处真实盲区**，
因为它们全在作者自己的心智模型里，而注入矩阵只会覆盖「已经想到的缺陷」。
所以矩阵的通过率**不能外推**为测试有效性——它只证明「想到的那些确实测到了」。

## 已知的「测不到」的地方（如实记录，不假装覆盖）

- **采样盲区**：`content.length > 40` 时指纹按 `ceil(n/40)` 步长抽样，
  仅未采样中间行的值变化不会被检出。`cache-freshness` 的 C-6 如实钉住这条边界，
  C-6b 单独守「`content.length ≤ 40` 是全采样」。**写安全不依赖这个信号**——
  身份闸门的基准读的是 DB 活引用（见 `write-identity` 的 V-1/V-1b）。
- **`null` 与字面量 `"null"` 在采样指纹里同形**：影响仅限显示陈旧，不影响寻址。
  `data-plumbing` 的 P-8 把这条钉成断言而不是留白。
- **`modelReadable` 的 catch 分支**不可达（`getTableData` 自带 try/catch 不会抛），
  属于双重保险，没有能区分它的用例。
- **脏行导致下游写入抛 TypeError**：渲染路径的 `Array.isArray(row)` 守卫使这类行
  在 UI 上不可达，故未改生产代码，也未写成断言。
- **E-5 查看交互**仍是源码顺序检查（绑定事件的相对位置无法在 vm 里真实触发 jQuery）。
  它守的是「函数级提前 return 不得吞掉只读交互绑定」这个具体回归。
- **`patchSnapshotCell` / `saveSnapshot` / `cloneTableData` 的两条兜底分支**尚未进入任何 vm。
- **DB 隔离运行时**（`isolatedRuntime_ACU`）下 `exportTableAsJson` 恒返回全局视图，
  若该模式在 TT 生产启用，闸门复验的对象与 DB 写库解析下标的对象可能不是同一个。
  未确认该模式是否启用，暂记为待查项。
- **虚拟化的真实宿主行为**（TanStack 测量、spacer 重插时机、楼层重建）没有进 vm：
  `tt-virtualization` 用的是按宿主源码（TT 2.3.0 / 2.4.0 两版逐字一致的 `chat-dom-adapter.js` / `bounded-chat-surface.js`）
  归纳出的 MutationRecord 形状，证明的是「前端对这些输入的反应」，不是「宿主一定这样发」。
  真机行为仍需在 TT 上开虚拟化实测。
- **选项归属的三个已知边界**（`options-ownership` 按设计钉住或未覆盖）：
  ① 页面刚加载/刚切聊天时无从得知选项是哪一楼填的，按「属于当前最新楼层」认领；
  ② 数据库这一楼没填选项（隔几楼填一次、填表失败、中途停止生成）时选项就不显示，直到下次选项更新——这是用户定的规则；
  ③ 滑到新回复后若生成在 DB 回退通知（约 1.2s 防抖）之前就结束，回退数据会被当成新回复的选项短暂显示，直到填表完成。
- **「绝不写活引用」目前只有注释约束**，没有可执行守卫。
  `data-plumbing` 的 P-4 已把「`processJsonData` 不改入参」与「rows 与活引用共享行数组」
  钉成断言，将来有人往 `verifyTables` 上写会先看到它失败——但那需要有人先跑测试。

- **假酒馆比真酒馆好说话的地方**（V17.8.9 的教训）：单元套件和浏览器场景里的酒馆、数据库、toastr 都是假的，
  假的那一份如果「什么参数都收」，前端传错了参数也是绿的。toastr 的第二个参数就是这样漏了四个版本
  （14 处调用，其中批量删除、点亮着的 ⚡ 在真酒馆里直接没反应）。现在浏览器场景的假 toastr 照酒馆的配置抛错；
  其余假接口（数据库的 CRUD、事件总线、酒馆的 DOM）仍然只模拟了前端用到的那部分行为，
  给假接口加新方法时，照真实实现对错误参数的反应来写，不要写成空函数。

## 对照测试（`tools/overdue-differential.cjs`，手动跑）

漏填提醒是照着数据库的 `table-history.ts` / `message-handler.ts` 重写的一份只读实现。
单元套件证明的是「前端对这些输入的反应」，证明不了「和数据库算的一样」——第一版把
「同一张表的多条单表存档点」简化成全都看、取最大楼号，单元测试全绿，是这份对照测试
发现它会让靠后楼层上的过期记录挡住更早楼层上的真记录。

脚本用 esbuild 把数据库的 `resolveTableHistoryStatesFromChat_ACU` 打包出来，和前端实现喂同样的
随机聊天（V2 帧、各种存档点、旧字段、JSON 字符串容器、隔离槽、畸形字段），逐张表比较填表记录、
导入基线、待填楼数，以及「数据库抛错时前端也抛错」。需要 esbuild 和 pinyin-pro，所以不进 `run-all`：

```bash
mkdir /tmp/acu-diff && cd /tmp/acu-diff && npm init -y && npm i esbuild pinyin-pro
node tests/tools/overdue-differential.cjs <数据库仓库路径> /tmp/acu-diff [种子] [聊天数]
```

V17.8.7 对数据库 1.4.3 跑了多个种子共约 26 万组，全部一致。V17.8.8 起对照里加了「回复太短」（待填楼用数据库自己的函数选，切批和长度门槛照 `update-orchestrator.ts` 写），两个种子约 23 万组一致；故意把前端改成「看每批第一楼」后它能查出来。数据库改了填表历史的读法
（`db-contract` 的 D-9 变红）之后，改完前端要重跑这个。
V17.8.9 对数据库 2.1.7 重跑了两个种子约 10 万组，一致（数据库这几个文件从 1.4.3 到 2.1.7 没有改动）。

### 随机操作测试（`tools/random-actions.py`，手动跑）

浏览器场景测试回放的是想到的场景；这个脚本在六种设置组合下对前端做随机操作（随机点、填字、改下拉框、按 Esc），
中间穿插数据库通知、一轮完整对话、删楼、切聊天 / 回首页，每一步检查没有报错、各种块最多一个、嵌入块挂在最新 AI 楼上。
需要 Python + Playwright + Chromium（同 `browser-harness.py`），出问题时会打印之前的 12 步，同一个种子可重放。

```bash
python3 -I tests/tools/random-actions.py index.js [种子] [每轮步数] [轮数]
```

V17.8.8 时跑了约一万步没有发现问题。它只说明乱点不会点坏，查不出「算错了」这一类。
它沿用 `browser-harness.py` 的假酒馆，所以 V17.8.9 起假 toastr 也是会抛错的那一份。

## 数据库更新后

`db-contract` 是唯一跨仓的套件，必须带库路径重跑；`CHANGELOG.md` 里
「数据库更新必 bump」的检查点就是这一步。
