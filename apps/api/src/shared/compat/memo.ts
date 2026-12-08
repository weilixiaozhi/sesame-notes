import { mergeCredentialsFields, projectCredentialsPayload } from './credentials.js';
import { supports } from './levels.js';
import { projectPrivateBookPayload } from './private-book.js';

/** 备忘录实体类型：本与内容由同一领域模块投影。 */
export type MemoEntityType = 'memo_book' | 'memo_entry';

/**
 * 普通笔记手动顺序键的引入级别：达到该级别的客户端才能读写普通笔记排序。
 * 账号密码卡片的顺序键从级别 0 起就参与排序，不适用该级别。
 */
export const MEMO_NORMAL_ORDER_KEY_LEVEL = 2;

/**
 * delta_v1 属性的引入级别：旧客户端只理解级别 0，未来新增属性必须登记到这张表。
 * image 表示图片嵌入本身，旧客户端也能读写，投影与合并都不改动图片内容。
 */
const MEMO_ATTRIBUTE_LEVELS: Readonly<Record<string, number>> = {
  bold: 0,
  header: 0,
  list: 0,
  indent: 0,
  image: 0,
  italic: 1,
  underline: 1,
  strike: 1,
  code: 1,
  link: 1,
  color: 1,
  background: 1,
  size: 1,
  align: 1,
  blockquote: 1,
  'code-block': 1,
};

/** 同一行只能出现一种段落类型；校验与合并共用这份集合。 */
export const MEMO_PARAGRAPH_TYPE_ATTRIBUTES = ['header', 'list', 'blockquote', 'code-block'] as const;

/** 字符级差异的编辑距离上限，超出后退化为整段替换，避免极大改写耗尽内存。 */
const MAX_DIFF_EDITS = 1000;
/** 单次差异比较的字符比较预算，蛇形扫描过长时同样退化为整段替换。 */
const MAX_DIFF_WORK = 8_000_000;

type MemoDeltaBody = { ops: unknown[] };
type MemoAttributes = Record<string, unknown>;
type MemoTextUnit = { kind: 'text'; text: string; attributes: MemoAttributes };
type MemoImageUnit = { kind: 'image'; value: string };
type MemoDeltaUnit = MemoTextUnit | MemoImageUnit;

type DiffEdit =
  | { type: 'equal'; storedIndex: number; incomingIndex: number }
  | { type: 'insert'; incomingIndex: number }
  | { type: 'delete'; storedIndex: number };

type RelativeEdit =
  | { type: 'equal'; stored: number; incoming: number }
  | { type: 'insert'; incoming: number }
  | { type: 'delete'; stored: number };

/**
 * 投影备忘录载荷。
 *
 * 普通笔记按属性引入级别投影 delta_v1 正文，账号卡片交给凭证模块投影字段；
 * 其他顶层字段当前对所有级别可见，原样保留。普通笔记的顺序键在旧客户端上投影为 null，
 * 保持发布前的协议形状；账号卡片的顺序键从级别 0 起可见。
 */
export function projectMemoPayload(entityType: MemoEntityType, payload: unknown, level: number): unknown {
  if (entityType === 'memo_book' && isRecord(payload)) return projectPrivateBookPayload('memo_book', payload, level);
  if (entityType !== 'memo_entry' || !isRecord(payload)) return payload;
  const projected =
    payload.book_type === 'normal' && !supports(level, MEMO_NORMAL_ORDER_KEY_LEVEL)
      ? { ...payload, order_key: null }
      : payload;
  if (isDeltaBody(projected.body)) return { ...projected, body: projectDeltaBody(projected.body, level) };
  if (isFieldsBody(projected.body)) return projectCredentialsPayload(projected, level);
  return projected;
}

/**
 * 按能力级别合并正文，返回要写回原记录的正文。
 *
 * 普通笔记先把新旧正文规范化为字符与图片单元，再按字符级差异合并：未变区间保留云端
 * 未来属性、当前属性采用客户端值；新增区间使用客户端属性；删除区间直接消失。账号卡片
 * 交给字段合并，按稳定 ID 或旧客户端的名称与位置匹配。没有云端正文时直接采用客户端内容。
 */
export function mergeMemoBody(storedBody: unknown, incomingBody: unknown, level: number, entryId: string): unknown {
  if (isDeltaBody(incomingBody))
    return mergeMemoDelta(isDeltaBody(storedBody) ? storedBody : null, incomingBody, level);
  if (isFieldsBody(incomingBody)) {
    const fields = mergeCredentialsFields(fieldsOf(storedBody), fieldsOf(incomingBody), level, entryId);
    return { ...incomingBody, fields };
  }
  return incomingBody;
}

/** 投影 delta_v1 正文：每个文字操作只保留当前级别能理解的属性，图片引用原样保留。 */
function projectDeltaBody(body: MemoDeltaBody, level: number): MemoDeltaBody {
  return { ...body, ops: body.ops.map((op) => projectDeltaOp(op, level)) };
}

/** 文字操作的属性按级别过滤；图片与其他形状维持原值。 */
function projectDeltaOp(op: unknown, level: number): unknown {
  if (!isRecord(op) || typeof op.insert !== 'string' || !isRecord(op.attributes)) return op;
  const attributes: MemoAttributes = {};
  for (const [key, value] of Object.entries(op.attributes)) {
    const introducedAt = MEMO_ATTRIBUTE_LEVELS[key];
    // 表外属性与更高级别属性对当前客户端都无法理解，投影时省略。
    if (introducedAt !== undefined && supports(level, introducedAt)) attributes[key] = value;
  }
  return Object.keys(attributes).length === 0 ? { insert: op.insert } : { ...op, attributes };
}

/** 合并 delta_v1 正文；没有云端正文时客户端正文就是唯一来源。 */
function mergeMemoDelta(storedBody: MemoDeltaBody | null, incomingBody: MemoDeltaBody, level: number): MemoDeltaBody {
  if (storedBody === null) return incomingBody;
  const merged = mergeDeltaUnits(normalizeDeltaUnits(storedBody), normalizeDeltaUnits(incomingBody), level);
  return { ops: toDeltaOps(merged) };
}

/** 把正文操作展开成逐字符与图片单元，图片作为原子单元参与差异比较。 */
function normalizeDeltaUnits(body: MemoDeltaBody): MemoDeltaUnit[] {
  const units: MemoDeltaUnit[] = [];
  for (const op of body.ops) {
    if (!isRecord(op)) throw new Error('备忘录正文存储格式无效');
    const insert = op.insert;
    if (typeof insert === 'string') {
      const attributes = isRecord(op.attributes) ? op.attributes : {};
      // 按代码点拆分，避免代理对在差异与合并边界被截断。
      for (const character of insert) units.push({ kind: 'text', text: character, attributes });
      continue;
    }
    if (!isRecord(insert) || typeof insert.memo_image !== 'string') throw new Error('备忘录正文存储格式无效');
    units.push({ kind: 'image', value: insert.memo_image });
  }
  return units;
}

/** 按差异脚本合并单元序列：未变区间合并属性，新增取客户端，删除不输出。 */
function mergeDeltaUnits(
  stored: readonly MemoDeltaUnit[],
  incoming: readonly MemoDeltaUnit[],
  level: number,
): MemoDeltaUnit[] {
  const merged: MemoDeltaUnit[] = [];
  for (const edit of diffUnits(stored, incoming)) {
    if (edit.type === 'insert') {
      const inserted = incoming[edit.incomingIndex]!;
      // 新增区间完全采用客户端属性，但仍固定键顺序，保证同一内容写出稳定结果。
      merged.push(
        inserted.kind === 'text'
          ? { kind: 'text', text: inserted.text, attributes: sortAttributes(inserted.attributes) }
          : inserted,
      );
      continue;
    }
    if (edit.type === 'delete') continue;
    const storedUnit = stored[edit.storedIndex]!;
    const incomingUnit = incoming[edit.incomingIndex]!;
    if (storedUnit.kind === 'text' && incomingUnit.kind === 'text') {
      merged.push({
        kind: 'text',
        text: incomingUnit.text,
        attributes: mergeAttributes(storedUnit.attributes, incomingUnit.attributes, level),
      });
    } else {
      // 相同位置的相同图片保留云端值，客户端不会改写已经上传的媒体标识。
      merged.push(storedUnit);
    }
  }
  return merged;
}

/**
 * 合并同一字符的属性：云端更高级别的属性保留，当前属性完全采用客户端值。
 *
 * 逐键采用 incoming 能表达客户端取消格式的语义；段落类型互斥，客户端选择了新的段落
 * 类型时云端保留的旧类型让位，保证合并结果仍能通过正文校验。
 */
function mergeAttributes(stored: MemoAttributes, incoming: MemoAttributes, level: number): MemoAttributes {
  const merged: MemoAttributes = {};
  for (const [key, value] of Object.entries(stored)) {
    const introducedAt = MEMO_ATTRIBUTE_LEVELS[key];
    // 表外属性与更高级别属性按未来内容处理：客户端不理解，也不能通过缺失删除它们。
    if (introducedAt === undefined || !supports(level, introducedAt)) merged[key] = value;
  }
  Object.assign(merged, incoming);
  if (MEMO_PARAGRAPH_TYPE_ATTRIBUTES.some((key) => key in incoming)) {
    for (const key of MEMO_PARAGRAPH_TYPE_ATTRIBUTES) {
      if (!(key in incoming)) delete merged[key];
    }
  }
  return sortAttributes(merged);
}

/** 固定属性键顺序，让相邻同格式字符能稳定合并成同一个操作。 */
function sortAttributes(attributes: MemoAttributes): MemoAttributes {
  const sorted: MemoAttributes = {};
  for (const key of Object.keys(attributes).sort()) sorted[key] = attributes[key];
  return sorted;
}

/** 把合并后的单元重新压成 delta_v1 操作；没有属性的文字操作省略 attributes。 */
function toDeltaOps(units: readonly MemoDeltaUnit[]): unknown[] {
  const ops: unknown[] = [];
  let text = '';
  let attributes: MemoAttributes = {};
  const flush = (): void => {
    if (!text) return;
    ops.push(Object.keys(attributes).length === 0 ? { insert: text } : { insert: text, attributes });
    text = '';
  };
  for (const unit of units) {
    if (unit.kind === 'image') {
      flush();
      ops.push({ insert: { memo_image: unit.value } });
      continue;
    }
    // 属性不同的相邻字符不能合并，否则同一段文字会被错误赋予单一格式。
    if (text && JSON.stringify(unit.attributes) !== JSON.stringify(attributes)) flush();
    attributes = unit.attributes;
    text += unit.text;
  }
  flush();
  return ops;
}

/** 计算字符级差异；先剥离公共前后缀，中间部分用 Myers 算法求最短编辑脚本。 */
function diffUnits(stored: readonly MemoDeltaUnit[], incoming: readonly MemoDeltaUnit[]): DiffEdit[] {
  const storedKeys = stored.map(unitKey);
  const incomingKeys = incoming.map(unitKey);
  let prefix = 0;
  while (prefix < storedKeys.length && prefix < incomingKeys.length && storedKeys[prefix] === incomingKeys[prefix])
    prefix++;
  let suffix = 0;
  while (
    suffix < storedKeys.length - prefix &&
    suffix < incomingKeys.length - prefix &&
    storedKeys[storedKeys.length - 1 - suffix] === incomingKeys[incomingKeys.length - 1 - suffix]
  )
    suffix++;
  const edits: DiffEdit[] = [];
  for (let index = 0; index < prefix; index++) edits.push({ type: 'equal', storedIndex: index, incomingIndex: index });
  const middle = diffMiddle(
    storedKeys.slice(prefix, storedKeys.length - suffix),
    incomingKeys.slice(prefix, incomingKeys.length - suffix),
  );
  for (const edit of middle) {
    if (edit.type === 'equal')
      edits.push({ type: 'equal', storedIndex: prefix + edit.stored, incomingIndex: prefix + edit.incoming });
    else if (edit.type === 'insert') edits.push({ type: 'insert', incomingIndex: prefix + edit.incoming });
    else edits.push({ type: 'delete', storedIndex: prefix + edit.stored });
  }
  for (let index = 0; index < suffix; index++)
    edits.push({
      type: 'equal',
      storedIndex: storedKeys.length - suffix + index,
      incomingIndex: incomingKeys.length - suffix + index,
    });
  return edits;
}

/** 用 Myers 算法比较中间段；编辑距离或工作量超限时整段替换，避免极大改写拖垮写入。 */
function diffMiddle(stored: readonly string[], incoming: readonly string[]): RelativeEdit[] {
  const storedLength = stored.length;
  const incomingLength = incoming.length;
  if (storedLength === 0) return incoming.map((_, index) => ({ type: 'insert', incoming: index }));
  if (incomingLength === 0) return stored.map((_, index) => ({ type: 'delete', stored: index }));
  const max = storedLength + incomingLength;
  const offset = max;
  const furthest = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];
  let work = 0;
  for (let distance = 0; distance <= Math.min(max, MAX_DIFF_EDITS); distance++) {
    // 每轮只保存上一轮涉及的斜线范围，内存随编辑距离平方增长。
    if (distance > 0) trace.push(furthest.slice(offset - (distance - 1), offset + distance));
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      const down = furthest[diagonal + 1 + offset]!;
      const right = furthest[diagonal - 1 + offset]!;
      let x: number;
      if (diagonal === -distance || (diagonal !== distance && right < down)) x = down;
      else x = right + 1;
      let y = x - diagonal;
      while (x < storedLength && y < incomingLength && stored[x] === incoming[y]) {
        x++;
        y++;
        work++;
        if (work > MAX_DIFF_WORK) return replacedMiddle(storedLength, incomingLength);
      }
      furthest[diagonal + offset] = x;
      if (x >= storedLength && y >= incomingLength) return backtrack(trace, distance, storedLength, incomingLength);
    }
  }
  return replacedMiddle(storedLength, incomingLength);
}

/** 从保存的斜线状态回溯编辑脚本，生成按原顺序输出的差异列表。 */
function backtrack(
  trace: readonly Int32Array[],
  distance: number,
  storedLength: number,
  incomingLength: number,
): RelativeEdit[] {
  const edits: RelativeEdit[] = [];
  let x = storedLength;
  let y = incomingLength;
  for (let round = distance; round > 0; round--) {
    const previous = trace[round - 1]!;
    const diagonal = x - y;
    const index = (value: number): number => value + round - 1;
    const prevDiagonal =
      diagonal === -round || (diagonal !== round && previous[index(diagonal - 1)]! < previous[index(diagonal + 1)]!)
        ? diagonal + 1
        : diagonal - 1;
    const prevX = previous[index(prevDiagonal)]!;
    const prevY = prevX - prevDiagonal;
    while (x > prevX && y > prevY) {
      edits.push({ type: 'equal', stored: x - 1, incoming: y - 1 });
      x--;
      y--;
    }
    if (x === prevX) {
      edits.push({ type: 'insert', incoming: y - 1 });
      y--;
    } else {
      edits.push({ type: 'delete', stored: x - 1 });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    edits.push({ type: 'equal', stored: x - 1, incoming: y - 1 });
    x--;
    y--;
  }
  while (x > 0) edits.push({ type: 'delete', stored: --x });
  while (y > 0) edits.push({ type: 'insert', incoming: --y });
  return edits.reverse();
}

/** 超出差异预算时把中间段视为整体改写：文本以客户端为准，属性按新增区间处理。 */
// ponytail: 极大改写不追求保留未变区间的未来属性；当单篇正文经常出现超大差异时改用线性空间 Myers。
function replacedMiddle(storedLength: number, incomingLength: number): RelativeEdit[] {
  const edits: RelativeEdit[] = [];
  for (let index = 0; index < storedLength; index++) edits.push({ type: 'delete', stored: index });
  for (let index = 0; index < incomingLength; index++) edits.push({ type: 'insert', incoming: index });
  return edits;
}

function unitKey(unit: MemoDeltaUnit): string {
  return unit.kind === 'text' ? `t${unit.text}` : `i${unit.value}`;
}

/** 账号字段列表只接受对象项，其他形状由写入校验提前拒绝。 */
function fieldsOf(body: unknown): Array<Record<string, unknown>> {
  if (!isFieldsBody(body)) return [];
  return body.fields.filter(isRecord);
}

function isDeltaBody(value: unknown): value is MemoDeltaBody {
  return isRecord(value) && Array.isArray(value.ops);
}

function isFieldsBody(value: unknown): value is { fields: unknown[] } {
  return isRecord(value) && Array.isArray(value.fields);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
