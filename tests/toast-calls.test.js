// 提示气泡（toastr）的调用写法
//
// 背景（V17.8.9，用户转来的反馈「一批量删就没反应，一个一个删可以」）：
//   酒馆在 public/script.js 里把 toastr 配成 escapeHtml:true。toastr 2.1.x 的签名是
//   toastr.info(消息, 标题, 选项)，开了 escapeHtml 之后会对「消息」「标题」各调一次 .replace。
//   前端有 14 处把选项对象写在了第二个参数上：toastr.info('…', { timeOut: 2500 })——
//   真酒馆里这一行抛 TypeError，它后面的代码全不执行。批量删除恰好在循环开始前弹这么一句
//   （只在多于一行时弹），所以删一行可以、删两行没反应；点亮着的 ⚡、存储满时第一次改设置也是同一个原因。
//   测试里的假 toastr 以前什么参数都收，所以一直是绿的。
//
// 守的契约：
//   T-1 每一处 toastr 调用都解析得出来（解析不出来的调用等于没检查）
//   T-2 第二个参数（标题）要么不写，要么是字符串字面量；选项对象只能放第三个
//   T-3 第一个参数（消息）不是一看就不是字符串的东西
//   T-4 解析器自己认得出错误写法（对照组：把修好的写法改回去必须被发现）
//
// 这是**源码写法检查**，如实标注：它证明不了运行时传进去的值一定是字符串（比如函数返回值），
// 那一半由浏览器场景测试里「照真酒馆脾气抛错」的假 toastr 守着（tests/browser-harness.py 开头）。
'use strict';

const { section, ok, eq, report } = require('./helpers/harness');
const { readSource } = require('./helpers/extract');
const { findToastCalls, isStringLiteral, isPlainlyNotString } = require('./helpers/toast-calls');

const src = readSource(process.argv[2]);
const calls = findToastCalls(src);
const at = (c) => '第 ' + c.line + ' 行 toastr.' + c.kind;

section('[T-1] 每一处 toastr 调用都解析得出来');
ok(calls.length >= 30, '找到了前端里的 toastr 调用（少于 30 处说明正则没对上源码）', '实际 ' + calls.length + ' 处');
{
  const bad = calls.filter(c => !c.args || c.args.length === 0);
  ok(bad.length === 0, '括号都配得上、都至少有一个实参', bad.map(at).join('；'));
}

section('[T-2] 标题位（第二个参数）不放选项对象');
{
  const parsed = calls.filter(c => c.args && c.args.length >= 2);
  const bad = parsed.filter(c => !isStringLiteral(c.args[1].text));
  ok(bad.length === 0, '第二个参数要么不写，要么是字符串字面量（酒馆的 toastr 会对它调 .replace）',
    bad.map(c => at(c) + '：' + c.args[1].text.slice(0, 40)).join('；'));
  ok(parsed.length >= 10, '带选项的调用确实走到了这条检查（一处都没有说明切实参切坏了）', '实际 ' + parsed.length + ' 处');
  const optsThird = parsed.filter(c => c.args.length === 3 && c.args[2].text.startsWith('{'));
  eq(optsThird.length, parsed.length, '带选项的调用都是三个实参、选项对象在第三个');
}

section('[T-3] 消息位（第一个参数）不是一看就不是字符串的东西');
{
  const bad = calls.filter(c => c.args && c.args[0] && isPlainlyNotString(c.args[0].text));
  ok(bad.length === 0, '没有把对象 / 数组 / 数字直接当消息传', bad.map(c => at(c) + '：' + c.args[0].text.slice(0, 40)).join('；'));
}

section('[T-4] 对照组：错误写法认得出来');
{
  const sample = [
    "if (x) window.toastr.info(`正在删除 ${n} 行，请稍候…`, { timeOut: 2500 });",
    "toastr.success(saved ? '好, 了' : fn(a, b), '', { timeOut: 2500 });",
    "toastr.warning('带括号 ) 和逗号 , 的消息', /* 注释里的 , 和 ) 不算 */ { timeOut: f({ a: 1 }, [2, 3]) });",
  ].join('\n');
  const got = findToastCalls(sample).map(c => [c.kind, c.args.length, isStringLiteral(c.args[1].text)]);
  eq(got, [['info', 2, false], ['success', 3, true], ['warning', 2, false]], '模板串、三目、嵌套括号、字符串里的括号和逗号都切得对');
}

report('toast-calls');
