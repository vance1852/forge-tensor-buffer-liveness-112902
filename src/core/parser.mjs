/**
 * 规程 DSL 解析器。
 *
 * 语法（# 或 // 起为注释，分号/换行为语句分隔，花括号为分支臂）：
 *   buffer <id> bytes <n> [align <a>]
 *   input <id> bytes <n>
 *   view <id> = <parent>[<start>:<end>]
 *   op <id> [writes <out> bytes <n>] uses <t...> [in_place [t...]]
 *        [emits <t...> [as persistent]] [async consume <t> until read_done | for <n>]...
 *        [duration <n>]
 *   consume <t> until read_done | for <n>      # 分支臂内的独立语句，合成算子
 *   emit <t> [as persistent]                   # 分支臂内的独立语句，合成算子
 *   fork [<id>] when <cond> { 语句... } else { 语句... }
 *   choice <forkId> then=<label> else=<label>
 *   schedule maxActive <n>
 */

import { Graph } from './ir.mjs';

const KEYWORDS = new Set([
  'buffer', 'input', 'view', 'op', 'writes', 'bytes', 'align', 'uses',
  'in_place', 'emits', 'emit', 'as', 'persistent', 'async', 'consume',
  'until', 'read_done', 'for', 'duration', 'fork', 'when', 'else',
  'choice', 'schedule', 'maxActive',
]);

function tokenize(text) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const push = (type, value) => tokens.push({ type, value, line });
  while (i < text.length) {
    const c = text[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r' || c === ';') { i++; continue; }
    if (c === '#') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (text.startsWith('//', i)) { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '{' || c === '}' || c === '[' || c === ']' || c === ':' || c === '=' || c === ',') {
      push('punct', c); i++; continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < text.length && /[0-9]/.test(text[j])) j++;
      push('number', Number(text.slice(i, j)));
      i = j; continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j++;
      const word = text.slice(i, j);
      push(KEYWORDS.has(word) ? 'keyword' : 'ident', word);
      i = j; continue;
    }
    throw new Error(`词法错误（第 ${line} 行）: 意外字符 ${JSON.stringify(c)}`);
  }
  return tokens;
}

export function parseGraph(text, id = 'graph') {
  const tokens = tokenize(text);
  let p = 0;
  const peek = (k = 0) => tokens[p + k];
  const eat = (type, value) => {
    const t = tokens[p++];
    if (!t) throw new Error(`解析错误: 期望 ${value ?? type}，但已到文件末尾`);
    if (t.type !== type || (value !== undefined && t.value !== value)) {
      throw new Error(`解析错误（第 ${t.line} 行）: 期望 ${value ?? type}，实际为 ${JSON.stringify(t.value)}`);
    }
    return t;
  };
  const matchWord = word => {
    const t = peek();
    if (t && t.type === 'keyword' && t.value === word) { p++; return true; }
    return false;
  };
  const matchPunct = ch => {
    const t = peek();
    if (t && t.type === 'punct' && t.value === ch) { p++; return true; }
    return false;
  };
  const ident = () => eat('ident').value;
  const number = () => eat('number').value;
  const idList = () => {
    const out = [];
    while (peek() && peek().type === 'ident') out.push(ident());
    return out;
  };

  const graph = new Graph(id);
  const schedule = { maxActive: 1 };
  let forkSeq = 0;
  let synthSeq = 0;

  function parseRange() {
    eat('punct', '[');
    const start = number();
    eat('punct', ':');
    const end = number();
    eat('punct', ']');
    return { start, end };
  }

  /** 解析 async consume 子句，返回 {tensor, duration, untilEvent} */
  function parseAsyncClause() {
    eat('keyword', 'async');
    eat('keyword', 'consume');
    const tensor = ident();
    if (matchWord('until')) {
      eat('keyword', 'read_done');
      return { tensor, untilEvent: 'read_done' };
    }
    eat('keyword', 'for');
    return { tensor, duration: number() };
  }

  /** 解析 op 的效果子句并构造 Op 规格 */
  function parseOpClauses(name, scope, head) {
    const spec = {
      id: name, scope,
      inputs: head?.inputs ?? [], outputs: [], outputBytes: {},
      asyncConsumes: [...(head?.asyncConsumes ?? [])],
      inplace: [...(head?.inplace ?? [])],
      emit: [...(head?.emit ?? [])],
      persistent: head?.persistent ?? false,
      duration: head?.duration ?? 1,
    };
    while (peek() && !(peek().type === 'punct' && peek().value === '}') &&
           !(peek().type === 'keyword' && (peek().value === 'fork' || peek().value === 'buffer' ||
             peek().value === 'view' || peek().value === 'input' || peek().value === 'op' ||
             peek().value === 'schedule' || peek().value === 'choice' ||
             peek().value === 'else'))) {
      const word = peek().value;
      if (word === 'writes') {
        eat('keyword', 'writes');
        const out = ident();
        eat('keyword', 'bytes');
        const n = number();
        spec.outputs.push(out);
        spec.outputBytes[out] = n;
      } else if (word === 'uses') {
        eat('keyword', 'uses');
        spec.inputs.push(...idList());
      } else if (word === 'in_place') {
        eat('keyword', 'in_place');
        const ids = idList();
        spec.inplace.push(...(ids.length ? ids : spec.inputs));
      } else if (word === 'emits') {
        eat('keyword', 'emits');
        spec.emit.push(...idList());
        if (matchWord('as')) eat('keyword', 'persistent'), (spec.persistent = true);
      } else if (word === 'async') {
        spec.asyncConsumes.push(parseAsyncClause());
      } else if (word === 'duration') {
        eat('keyword', 'duration');
        spec.duration = number();
      } else {
        const t = peek();
        throw new Error(`解析错误（第 ${t.line} 行）: 无法识别的算子子句 ${JSON.stringify(t.value)}`);
      }
    }
    return spec;
  }

  function makeSynthOp(scope, kind, clauses) {
    const name = `synth_${kind}_${synthSeq++}`;
    const spec = parseOpClauses(name, scope, clauses);
    graph.op(spec);
    if (kind === 'fork') return name;
    return name;
  }

  /** 解析一个语句块，返回块内按序产生的 op id */
  function parseBlock(scope) {
    eat('punct', '{');
    const opIds = [];
    while (!(peek() && peek().type === 'punct' && peek().value === '}')) {
      // else 属于外层 fork，块解析在它前面停住
      if (peek().type === 'keyword' && peek().value === 'else') break;
      const id = parseStatement(scope);
      if (id) opIds.push(id);
    }
    eat('punct', '}');
    return opIds;
  }

  function parseStatement(scope) {
    const t = peek();
    if (t.type === 'keyword' && t.value === 'buffer') {
      eat('keyword', 'buffer');
      const name = ident();
      eat('keyword', 'bytes');
      const n = number();
      let align = 1;
      if (matchWord('align')) align = number();
      graph.tensor({ id: name, bytes: n, scope, _align: align });
      return null;
    }
    if (t.type === 'keyword' && t.value === 'input') {
      eat('keyword', 'input');
      const name = ident();
      eat('keyword', 'bytes');
      graph.tensor({ id: name, bytes: number(), scope });
      graph.inputs.push(name);
      return null;
    }
    if (t.type === 'keyword' && t.value === 'view') {
      eat('keyword', 'view');
      const name = ident();
      eat('punct', '=');
      const parent = ident();
      const { start, end } = parseRange();
      graph.tensor({ id: name, bytes: end - start, viewOf: parent, offset: start, scope });
      return null;
    }
    if (t.type === 'keyword' && t.value === 'op') {
      eat('keyword', 'op');
      const name = ident();
      const spec = parseOpClauses(name, scope, null);
      graph.op(spec);
      return name;
    }
    if (t.type === 'keyword' && (t.value === 'consume' || t.value === 'async')) {
      if (t.value === 'async') eat('keyword', 'async');
      eat('keyword', 'consume');
      const tensor = ident();
      const clause = matchWord('until')
        ? (eat('keyword', 'read_done'), { tensor, untilEvent: 'read_done' })
        : (eat('keyword', 'for'), { tensor, duration: number() });
      return makeSynthOp(scope, 'lease', { inputs: [], asyncConsumes: [clause] });
    }
    if (t.type === 'keyword' && t.value === 'emit') {
      eat('keyword', 'emit');
      const tensor = ident();
      const persistent = matchWord('as') ? (eat('keyword', 'persistent'), true) : false;
      return makeSynthOp(scope, 'emit', { inputs: [], emit: [tensor], persistent });
    }
    if (t.type === 'keyword' && t.value === 'fork') {
      eat('keyword', 'fork');
      let fid;
      if (peek() && peek().type === 'ident') fid = ident();
      else fid = `fork${forkSeq++}`;
      eat('keyword', 'when');
      const condition = ident();
      const thenScope = `${fid}.then`;
      const thenArm = parseBlock(thenScope);
      let elseArm = [];
      if (matchWord('else')) elseArm = parseBlock(`${fid}.else`);
      graph.fork({ id: fid, condition, thenArm, elseArm });
      return null;
    }    if (t.type === 'keyword' && t.value === 'choice') {
      eat('keyword', 'choice');
      const fid = ident();
      const b = graph.branches.get(fid);
      if (!b) throw new Error(`choice 引用了未知分支 ${fid}`);
      const labelName = () => {
        const tok = tokens[p++];
        if (!tok || (tok.type !== 'ident' && tok.type !== 'keyword')) {
          throw new Error(`choice 标签名非法（第 ${tok?.line} 行）`);
        }
        return tok.value;
      };
      while (peek() && (peek().type === 'ident' ||
             (peek().type === 'keyword' && (peek().value === 'then' || peek().value === 'else')))) {
        const label = labelName();
        eat('punct', '=');
        const tag = labelName();
        if (label === 'then') b.thenChoice = tag;
        else if (label === 'else') b.elseChoice = tag;
      }
      return null;
    }
    if (t.type === 'keyword' && t.value === 'schedule') {
      eat('keyword', 'schedule');
      eat('keyword', 'maxActive');
      schedule.maxActive = number();
      return null;
    }
    throw new Error(`解析错误（第 ${t.line} 行）: 意外词元 ${JSON.stringify(t.value)}`);
  }

  while (p < tokens.length) {
    const opId = parseStatement('main');
    if (opId) graph.order.push(opId);
  }

  // buffer 声明里的 align 仅作注释性元数据（设备对齐统一在规划期施加）
  for (const err of graph.validate()) throw new Error(err);
  return { graph, schedule };
}
