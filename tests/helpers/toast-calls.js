// 找出源码里每一处 toastr.info / success / warning / error 调用，并把实参按顶层逗号切开。
// 认字符串（单引号 / 双引号 / 模板串，含 ${} 嵌套）和注释，括号在这些里面不算数。
'use strict';

const KINDS = ['info', 'success', 'warning', 'error'];

// 从 open（一个开括号的位置）起，返回配对的闭括号位置；配不上返回 -1
function matchClose(src, open) {
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const stack = [];
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { const n = src.indexOf('\n', i); i = n < 0 ? src.length : n; continue; }
    if (c === '/' && src[i + 1] === '*') { const n = src.indexOf('*/', i + 2); i = n < 0 ? src.length : n + 1; continue; }
    if (c === "'" || c === '"') { i = skipQuoted(src, i); continue; }
    if (c === '`') { i = skipTemplate(src, i); continue; }
    if (pairs[c]) { stack.push(pairs[c]); continue; }
    if (c === ')' || c === ']' || c === '}') {
      if (stack.pop() !== c) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

function skipQuoted(src, i) {
  const q = src[i];
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === '\\') { j++; continue; }
    if (src[j] === q || src[j] === '\n') return j;
  }
  return src.length;
}

function skipTemplate(src, i) {
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === '\\') { j++; continue; }
    if (src[j] === '`') return j;
    if (src[j] === '$' && src[j + 1] === '{') { const e = matchClose(src, j + 1); if (e < 0) return src.length; j = e; }
  }
  return src.length;
}

// 把「(」「)」之间的文本按顶层逗号切开，返回 [{ text, start }]（start 是相对整份源码的位置）
function splitArgs(src, open, close) {
  const out = [];
  let from = open + 1;
  for (let i = open + 1; i < close; i++) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { const n = src.indexOf('\n', i); i = n < 0 ? close : n; continue; }
    if (c === '/' && src[i + 1] === '*') { const n = src.indexOf('*/', i + 2); i = n < 0 ? close : n + 1; continue; }
    if (c === "'" || c === '"') { i = skipQuoted(src, i); continue; }
    if (c === '`') { i = skipTemplate(src, i); continue; }
    if (c === '(' || c === '[' || c === '{') { const e = matchClose(src, i); if (e < 0) break; i = e; continue; }
    if (c === ',') { out.push({ text: src.slice(from, i), start: from }); from = i + 1; }
  }
  const last = src.slice(from, close);
  if (last.trim() !== '' || out.length) out.push({ text: last, start: from });
  return out.map(a => { const lead = a.text.length - a.text.trimStart().length; return { text: a.text.trim(), start: a.start + lead }; });
}

function findToastCalls(src) {
  const re = new RegExp('toastr\\.(' + KINDS.join('|') + ')\\s*\\(', 'g');
  const calls = [];
  let m;
  while ((m = re.exec(src)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = matchClose(src, open);
    const line = src.slice(0, m.index).split('\n').length;
    if (close < 0) { calls.push({ kind: m[1], line, args: null, open, close }); continue; }
    calls.push({ kind: m[1], line, args: splitArgs(src, open, close), open, close });
  }
  return calls;
}

// 一段实参文本是不是「一看就是字符串」：字符串字面量 / 模板串
const isStringLiteral = (t) => /^(['"`])[\s\S]*\1$/.test(t);
// 一段实参文本是不是「一看就不是字符串」：对象 / 数组字面量、数字、布尔、null
const isPlainlyNotString = (t) => /^[{\[]/.test(t) || /^(?:-?\d[\d.]*|true|false|null|undefined)$/.test(t);

module.exports = { findToastCalls, isStringLiteral, isPlainlyNotString, KINDS };
