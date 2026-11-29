/**
 * 中间表示（IR）：张量、视图、算子、互斥分支、图。
 *
 * 时间单位为整数 tick（同一图内相对刻度），范围为半开字节区间 [offset, offset+bytes)。
 * 视图通过 viewOf 指向父张量；inplace 算子不产生新张量，而是把同一存储推进一代（generation）。
 */

export class Tensor {
  /**
   * @param {object} spec
   * @param {string} spec.id
   * @param {number} spec.bytes
   * @param {string} [spec.viewOf]   父张量 id（视图）
   * @param {number} [spec.offset]   相对父张量的字节偏移
   * @param {string} [spec.scope]    定义所在作用域，main / fork<id>.then / fork<id>.else
   * @param {boolean} [spec.escapes] 出逃视图：emit 到设备外，需显式 release 才回收
   * @param {boolean} [spec.relocatable] 出逃后是否仍可被搬到换出暂存区
   */
  constructor(spec) {
    this.id = spec.id;
    this.bytes = spec.bytes;
    this.viewOf = spec.viewOf ?? null;
    this.offset = spec.offset ?? 0;
    this.scope = spec.scope ?? 'main';
    this.escapes = spec.escapes ?? false;
    this.relocatable = spec.relocatable ?? false;
  }

  get isView() {
    return this.viewOf !== null;
  }
}

export class Op {
  /**
   * @param {object} spec
   * @param {string} spec.id
   * @param {string[]} spec.inputs  同步输入（算子执行期间读）
   * @param {string[]} [spec.outputs] 新存储输出（根张量）
   * @param {Array<{tensor:string, duration:number, untilEvent?:string}>} [spec.asyncConsumes]
   *        异步消费：算子结束后仍持续读，直到 read_done（或固定 duration 后自动结束）
   * @param {string[]} [spec.inplace] 原地更新的张量 id（写同一存储的下一代）
   * @param {string[]} [spec.emit]    发出结果（出逃）的张量 id
   * @param {boolean} [spec.persistent] emit 的结果是否为持久输出（需 release）
   * @param {number} [spec.duration]  算子执行 tick 数
   * @param {string} [spec.scope]
   */
  constructor(spec) {
    this.id = spec.id;
    this.inputs = [...spec.inputs];
    this.outputs = [...(spec.outputs ?? [])];
    this.asyncConsumes = spec.asyncConsumes ?? [];
    this.inplace = spec.inplace ?? [];
    this.emit = spec.emit ?? [];
    this.persistent = spec.persistent ?? false;
    this.duration = spec.duration ?? 1;
    this.scope = spec.scope ?? 'main';
  }
}

export class Branch {
  /**
   * @param {object} spec
   * @param {string} spec.id
   * @param {string} spec.condition
   * @param {string[]} spec.thenArm 该臂内按序执行的 op id
   * @param {string[]} [spec.elseArm]
   * @param {string} [spec.thenChoice] 请求级取值标签（如 preview / persistent）
   * @param {string} [spec.elseChoice]
   */
  constructor(spec) {
    this.id = spec.id;
    this.condition = spec.condition;
    this.thenArm = [...spec.thenArm];
    this.elseArm = spec.elseArm ?? [];
    this.thenChoice = spec.thenChoice ?? null;
    this.elseChoice = spec.elseChoice ?? null;
  }
}

export class Graph {
  constructor(id = 'graph') {
    this.id = id;
    /** @type {Map<string, Tensor>} */
    this.tensors = new Map();
    /** @type {Map<string, Op>} */
    this.ops = new Map();
    /** @type {Map<string, Branch>} */
    this.branches = new Map();
    /** @type {string[]} 顶层执行顺序（op id 或 {fork:id}） */
    this.order = [];
    /** @type {string[]} 输入张量 id（图外注入） */
    this.inputs = [];
  }

  tensor(spec) {
    if (this.tensors.has(spec.id)) throw new Error(`张量重复定义: ${spec.id}`);
    const t = new Tensor(spec);
    this.tensors.set(t.id, t);
    return t;
  }

  op(spec) {
    if (this.ops.has(spec.id)) throw new Error(`算子重复定义: ${spec.id}`);
    const o = new Op(spec);
    this.ops.set(o.id, o);
    for (const out of o.outputs) {
      if (!this.tensors.has(out)) {
        this.tensor({ id: out, bytes: spec.outputBytes?.[out] ?? 0, scope: o.scope });
      }
    }
    return o;
  }

  fork(spec) {
    if (this.branches.has(spec.id)) throw new Error(`分支重复定义: ${spec.id}`);
    const b = new Branch(spec);
    this.branches.set(b.id, b);
    this.order.push({ fork: b.id });
    return b;
  }

  /** 顶层顺序追加一个算子 */
  addOp(opId) {
    this.order.push(opId);
    return this;
  }

  /** 沿 viewOf 链解析到根张量及其绝对字节区间 */
  resolveRange(tensorId) {
    const seen = new Set();
    let cur = this.tensors.get(tensorId);
    if (!cur) throw new Error(`未知张量: ${tensorId}`);
    let offset = 0;
    let bytes = cur.bytes;
    while (cur.isView) {
      if (seen.has(cur.id)) throw new Error(`视图链存在环: ${cur.id}`);
      seen.add(cur.id);
      offset += cur.offset;
      cur = this.tensors.get(cur.viewOf);
      if (!cur) throw new Error(`视图父张量缺失: ${cur}`);
    }
    return { root: cur.id, start: offset, end: offset + bytes };
  }

  /** 张量的根 id */
  rootOf(tensorId) {
    return this.resolveRange(tensorId).root;
  }

  /** 同一根下两个张量的字节区间是否相交（半开区间，端点相接不算） */
  rangesOverlap(aId, bId) {
    const a = this.resolveRange(aId);
    const b = this.resolveRange(bId);
    if (a.root !== b.root) return false;
    return a.start < b.end && b.start < a.end;
  }

  /** 校验结构合法性，返回错误信息数组（空数组表示通过） */
  validate() {
    const errors = [];
    const known = id => this.tensors.has(id);
    for (const [id, t] of this.tensors) {
      if (t.isView) {
        if (!known(t.viewOf)) errors.push(`张量 ${id} 的视图父级 ${t.viewOf} 不存在`);
        else {
          const parent = this.resolveRange(t.viewOf);
          const mine = this.resolveRange(id);
          if (mine.root !== parent.root || mine.end > parent.end) {
            errors.push(`视图 ${id} 越出父级存储范围`);
          }
        }
      }
      if (t.bytes <= 0) errors.push(`张量 ${id} 字节数必须为正`);
    }
    for (const [id, o] of this.ops) {
      for (const ref of [...o.inputs, ...o.inplace, ...o.emit, ...o.asyncConsumes.map(a => a.tensor)]) {
        if (!known(ref)) errors.push(`算子 ${id} 引用了未知张量 ${ref}`);
      }
      for (const out of o.outputs) {
        if (!known(out)) errors.push(`算子 ${id} 的输出 ${out} 未定义`);
        const t = this.tensors.get(out);
        if (t.isView) errors.push(`算子输出 ${out} 不能是视图，必须是根存储`);
      }
      if (new Set(o.inputs).size !== o.inputs.length) errors.push(`算子 ${id} 输入重复`);
    }
    const declared = new Set(this.ops.keys());
    const walk = item => {
      if (typeof item === 'string') {
        if (!declared.has(item)) errors.push(`执行顺序引用了未知算子 ${item}`);
      } else if (item.fork) {
        const b = this.branches.get(item.fork);
        if (!b) {
          errors.push(`执行顺序引用了未知分支 ${item.fork}`);
          return;
        }
        for (const opId of [...b.thenArm, ...b.elseArm]) {
          if (!declared.has(opId)) errors.push(`分支 ${b.id} 引用了未知算子 ${opId}`);
        }
      }
    };
    this.order.forEach(walk);
    return [...new Set(errors)];
  }

  /** 按执行顺序返回某一具体分支选择下会实际执行的 op 序列 */
  linearize(choiceOf = {}) {
    const seq = [];
    for (const item of this.order) {
      if (typeof item === 'string') {
        seq.push(this.ops.get(item));
      } else {
        const b = this.branches.get(item.fork);
        const chosen = choiceOf[b.condition] ?? choiceOf[b.id] ?? b.thenChoice;
        const takeThen = chosen === null || chosen === undefined || chosen === b.thenChoice || chosen === 'then';
        for (const opId of takeThen ? b.thenArm : b.elseArm) seq.push(this.ops.get(opId));
      }
    }
    return seq;
  }

  toJSON() {
    return {
      id: this.id,
      tensors: [...this.tensors.values()],
      ops: [...this.ops.values()],
      branches: [...this.branches.values()],
      order: this.order,
      inputs: this.inputs,
    };
  }

  static fromJSON(obj) {
    const g = new Graph(obj.id);
    for (const t of obj.tensors) g.tensor(t);
    for (const o of obj.ops) g.ops.set(o.id, new Op(o));
    for (const b of obj.branches) g.branches.set(b.id, new Branch(b));
    g.order = obj.order.map(x => (typeof x === 'string' ? x : { ...x }));
    g.inputs = [...(obj.inputs ?? [])];
    return g;
  }
}
