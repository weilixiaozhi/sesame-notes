import { ApiError } from '../../shared/errors.js';
import { ANY_UUID_PATTERN, parseStrictTimestamp } from '../../shared/contracts/scalars.js';
import { MEMO_PARAGRAPH_TYPE_ATTRIBUTES } from '../../shared/compat/memo.js';
import { hasVisibleText } from '../../shared/text-validation.js';
import { Value } from '@sinclair/typebox/value';
import { Type } from '@sinclair/typebox';
import { MemoEntryPayloadSchema, type MemoEntryPayload } from './memo-schemas.js';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 单篇笔记的图片数量上限，与客户端插入限制一致。 */
const MEMO_IMAGE_MAX = 20;
/** 图片引用只保存客户端生成的媒体标识与可选显示比例（正文宽度的百分比）。 */
const MEMO_IMAGE_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\|(?:[1-9]\d|100))?$/;

/** 行内颜色与高亮只接受六位十六进制值，导出时不需要再做颜色名解析。 */
const MEMO_COLOR_VALUE = /^#[0-9a-f]{6}$/i;
/** 字号是固定枚举，避免出现导出端无法用同一套字号渲染的任意值。 */
const MEMO_TEXT_SIZES = new Set(['12', '14', '16', '18', '20', '24', '28', '32']);
/** 链接只允许可安全打开的 HTTP(S) 地址，长度按 UTF-16 单元计算。 */
const MEMO_LINK_MAX = 2048;
const MEMO_LINK_PROTOCOL = /^https?:\/\//i;
/** 段落格式只附着在换行上，这些键不允许出现在带文字的操作里。 */
const MEMO_BLOCK_KEYS = ['header', 'list', 'indent', 'align', 'blockquote', 'code-block'] as const;

/** 逐字符拒绝空白与控制字符，避免控制字符进入链接注解或文件关系。 */
function hasForbiddenLinkCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (code <= 0x20 || code === 0x7f || /\s/u.test(character)) return true;
  }
  return false;
}

/** 校验 http/https 链接：必须有主机部分，不允许空白或控制字符。 */
function isMemoLink(value: string): boolean {
  if (value.length === 0 || value.length > MEMO_LINK_MAX) return false;
  if (!MEMO_LINK_PROTOCOL.test(value)) return false;
  if (hasForbiddenLinkCharacter(value)) return false;
  const host = value.slice(value.indexOf('://') + 3).split(/[/?#]/, 1)[0];
  return host !== undefined && host.length > 0;
}

/** delta_v1 只保存文字、图片引用与受支持的 Quill 格式；拒绝未知格式，不修剪或改写正文。 */
export function validateMemoDelta(value: unknown): void {
  const fail = (): never => {
    throw new ApiError(400, 'INVALID_MEMO_DELTA', '备忘录正文格式无效');
  };
  if (!isObject(value) || Object.keys(value).some((key) => key !== 'ops')) return fail();
  const ops = value.ops;
  if (!Array.isArray(ops) || ops.length === 0) return fail();
  let images = 0;
  for (const op of ops) {
    if (!isObject(op) || Object.keys(op).some((key) => key !== 'insert' && key !== 'attributes')) return fail();
    const insert = op.insert;
    if (isObject(insert)) {
      // 图片引用只接受固定的媒体标识形状：正文不承载字节或服务端地址。
      if (
        Object.keys(insert).length !== 1 ||
        !Object.hasOwn(insert, 'memo_image') ||
        typeof insert.memo_image !== 'string' ||
        !MEMO_IMAGE_VALUE.test(insert.memo_image) ||
        Object.hasOwn(op, 'attributes')
      )
        return fail();
      images++;
      if (images > MEMO_IMAGE_MAX) return fail();
      continue;
    }
    if (typeof insert !== 'string' || insert.length === 0 || !insert.isWellFormed()) return fail();
    if (!Object.hasOwn(op, 'attributes')) continue;
    const attributes = op.attributes;
    if (!isObject(attributes)) return fail();
    for (const [key, attribute] of Object.entries(attributes)) {
      if (key === 'bold' || key === 'italic' || key === 'underline' || key === 'strike' || key === 'code') {
        if (typeof attribute !== 'boolean') return fail();
      } else if (key === 'link') {
        if (typeof attribute !== 'string' || !isMemoLink(attribute)) return fail();
      } else if (key === 'color' || key === 'background') {
        if (typeof attribute !== 'string' || !MEMO_COLOR_VALUE.test(attribute)) return fail();
      } else if (key === 'size') {
        if (typeof attribute !== 'string' || !MEMO_TEXT_SIZES.has(attribute)) return fail();
      } else if (key === 'header') {
        if (![1, 2, 3].includes(attribute as number)) return fail();
      } else if (key === 'list') {
        if (!['ordered', 'bullet', 'checked', 'unchecked'].includes(attribute as string)) return fail();
      } else if (key === 'indent') {
        if (typeof attribute !== 'number' || !Number.isInteger(attribute) || attribute < 0 || attribute > 5)
          return fail();
      } else if (key === 'align') {
        if (!['left', 'center', 'right', 'justify'].includes(attribute as string)) return fail();
      } else if (key === 'blockquote') {
        if (typeof attribute !== 'boolean') return fail();
      } else if (key === 'code-block') {
        // Web 端 Quill 以 'plain' 表示无语法高亮的代码块，移动端写入布尔值。
        if (attribute !== true && attribute !== 'plain') return fail();
      } else return fail();
    }
    // 段落格式只归属于换行，标题、列表、引用与代码块不能同时定义同一行。
    if (MEMO_BLOCK_KEYS.some((key) => Object.hasOwn(attributes, key)) && !/^\n+$/.test(insert)) return fail();
    if (MEMO_PARAGRAPH_TYPE_ATTRIBUTES.filter((key) => Object.hasOwn(attributes, key)).length > 1) return fail();
  }
  // 正文始终以文字换行结束，图片引用不能成为最后一段。
  const last = ops.at(-1) as Record<string, unknown>;
  if (typeof last.insert !== 'string' || !last.insert.endsWith('\n')) return fail();
}

const MEMO_FIELD_MAX = 20;
const MEMO_LABEL_MAX = 64;
const MEMO_VALUE_MAX = 2048;

/** fields_v1 只保存有名字段的键值对：字段名必须可见，值允许为空串，ID 可选但必须是不重复的 UUID。 */
export function validateMemoFields(value: unknown): Array<Record<string, unknown>> {
  const fail = (): never => {
    throw new ApiError(400, 'INVALID_MEMO_FIELDS', '账号密码字段无效');
  };
  if (!isObject(value) || Object.keys(value).some((key) => key !== 'fields')) return fail();
  const fields = value.fields;
  if (!Array.isArray(fields) || fields.length > MEMO_FIELD_MAX) return fail();
  const checked: Array<Record<string, unknown>> = [];
  // 字段 ID 是同步合并的身份键：同一卡片内重复会让两行在下次合并时互相覆盖，写入校验直接拒绝。
  const fieldIds = new Set<string>();
  for (const field of fields) {
    if (!isObject(field) || Object.keys(field).some((key) => key !== 'label' && key !== 'value' && key !== 'id'))
      return fail();
    const { label, value: text, id } = field;
    if (typeof label !== 'string' || typeof text !== 'string') return fail();
    if (id !== undefined) {
      if (typeof id !== 'string' || !new RegExp(ANY_UUID_PATTERN).test(id)) return fail();
      if (fieldIds.has(id)) return fail();
      fieldIds.add(id);
    }
    if (!label.isWellFormed() || !text.isWellFormed()) return fail();
    if (!hasVisibleText(label) || label.length > MEMO_LABEL_MAX || text.length > MEMO_VALUE_MAX) return fail();
    checked.push(field);
  }
  return checked;
}

export const memoTimestamp = (value: unknown): Date =>
  parseStrictTimestamp(value, 'INVALID_MEMO_TIME', '备忘录时间无效');

/** 顺序键要落库为 PostgreSQL bigint，数值必须不超过 int64 上限。 */
const MEMO_ORDER_KEY_MAX = 9223372036854775807n;

/** 顺序键格式已由载荷 schema 约束为非负十进制整数串，这里只检查是否溢出 int64。 */
function isMemoOrderKeyInRange(value: string): boolean {
  return BigInt(value) <= MEMO_ORDER_KEY_MAX;
}

// 日期由 memoTimestamp 严格校验；TypeBox Value 不依赖 Fastify 的格式注册表。
const StaticMemoEntrySchema = Type.Object({
  ...MemoEntryPayloadSchema.properties,
  created_at: Type.String(),
  updated_at: Type.String(),
});
export function validateMemoEntry(value: unknown): MemoEntryPayload {
  if (
    !Value.Check(StaticMemoEntrySchema, value) ||
    Object.keys(value).some((key) => !(key in MemoEntryPayloadSchema.properties))
  )
    throw new ApiError(400, 'INVALID_MEMO_ENTRY', '备忘录字段无效');
  memoTimestamp(value.created_at);
  memoTimestamp(value.updated_at);
  if (!value.title.isWellFormed()) throw new ApiError(400, 'INVALID_MEMO_ENTRY', '备忘录字段无效');
  if (value.book_type === 'credentials') {
    // 字段格式与顺序号是卡片的结构约束；字段内容由 validateMemoFields 逐项校验。
    if (value.body_format !== 'fields_v1') throw new ApiError(400, 'INVALID_MEMO_CARD', '账号卡片字段无效');
    const fields = validateMemoFields(value.body);
    if (value.order_key === null || !isMemoOrderKeyInRange(value.order_key))
      throw new ApiError(400, 'INVALID_MEMO_CARD', '账号卡片字段无效');
    // 名称与字段都为空时卡片既无标题也无内容，拒绝落库。
    if (!hasVisibleText(value.title) && fields.length === 0)
      throw new ApiError(400, 'INVALID_MEMO_CARD', '账号卡片字段无效');
  } else {
    // 普通笔记的顺序键允许为空（历史数据与旧客户端）；非空时与卡片共用同一 int64 上限。
    if (value.body_format !== 'delta_v1') throw new ApiError(400, 'INVALID_MEMO_NOTE', '笔记字段无效');
    if (value.order_key !== null && !isMemoOrderKeyInRange(value.order_key))
      throw new ApiError(400, 'INVALID_MEMO_NOTE', '笔记字段无效');
    validateMemoDelta(value.body);
  }
  return value;
}
