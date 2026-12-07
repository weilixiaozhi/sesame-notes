import { z } from 'zod';
import type { components } from '@sesame-notes/api-client';

export type MemoEntry = components['schemas']['MemoEntry'];
export type MemoBook = components['schemas']['MemoBook'];

/** 行内颜色与高亮只接受六位十六进制值，导出时不需要再做颜色名解析。 */
const memoColorPattern = /^#[0-9a-f]{6}$/i;
/** 字号是固定枚举，三端渲染与导出共用同一组取值。 */
export const memoTextSizes = ['12', '14', '16', '18', '20', '24', '28', '32'] as const;
/** 链接长度上限，按 UTF-16 单元计算。 */
export const memoLinkMaxLength = 2048;
const memoLinkProtocol = /^https?:\/\//i;
/** 段落格式只附着在换行上，这些键不允许出现在带文字的操作里。 */
const memoBlockKeys = ['header', 'list', 'indent', 'align', 'blockquote', 'code-block'] as const;
/** 标题、列表、引用与代码块描述同一行的段落类型，一行只能命中一种。 */
const memoExclusiveBlockKeys = ['header', 'list', 'blockquote', 'code-block'] as const;

/** 逐字符拒绝空白与控制字符，避免控制字符进入链接注解或文件关系。 */
function hasForbiddenLinkCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (code <= 0x20 || code === 0x7f || /\s/u.test(character)) return true;
  }
  return false;
}

/** 校验 http/https 链接：必须有主机部分，不允许空白或控制字符。 */
export function isMemoLink(value: string): boolean {
  if (value.length === 0 || value.length > memoLinkMaxLength) return false;
  if (!memoLinkProtocol.test(value)) return false;
  if (hasForbiddenLinkCharacter(value)) return false;
  const host = value.slice(value.indexOf('://') + 3).split(/[/?#]/, 1)[0];
  return host !== undefined && host.length > 0;
}

const attributesSchema = z.strictObject({
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  strike: z.boolean().optional(),
  code: z.boolean().optional(),
  link: z
    .string()
    .max(memoLinkMaxLength)
    .refine((value) => isMemoLink(value))
    .optional(),
  color: z.string().regex(memoColorPattern).optional(),
  background: z.string().regex(memoColorPattern).optional(),
  size: z.enum(memoTextSizes).optional(),
  header: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  list: z.enum(['ordered', 'bullet', 'checked', 'unchecked']).optional(),
  indent: z.number().int().min(0).max(5).optional(),
  align: z.enum(['left', 'center', 'right', 'justify']).optional(),
  blockquote: z.boolean().optional(),
  // Web 端 Quill 以 'plain' 表示无语法高亮的代码块，移动端写入布尔值。
  'code-block': z.union([z.literal(true), z.literal('plain')]).optional(),
});
/** 图片引用只保存客户端生成的媒体标识，正文不承载地址或字节。 */
/** 图片引用：媒体标识 + 可选显示比例（正文宽度百分比），缺省占满整行。 */
export const memoImageValuePattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\|(?:[1-9]\d|100))?$/;
const memoImageValueSchema = z.string().regex(memoImageValuePattern);
/** 单篇正文最多引用 20 张图片，与客户端插入限制一致。 */
const memoImageMaxCount = 20;
const textOpSchema = z
  .strictObject({
    insert: z.string().min(1).refine(isWellFormed),
    attributes: attributesSchema.optional(),
  })
  .refine(
    (op) =>
      !op.attributes ||
      (memoExclusiveBlockKeys.filter((key) => key in op.attributes!).length <= 1 &&
        (!memoBlockKeys.some((key) => key in op.attributes!) || /^\n+$/.test(op.insert))),
  );
/** 图片 op 是严格单键对象，不能携带段落属性或尺寸信息。 */
const imageOpSchema = z.strictObject({ insert: z.strictObject({ memo_image: memoImageValueSchema }) });
export const deltaSchema = z
  .strictObject({
    ops: z.array(z.union([textOpSchema, imageOpSchema])).min(1),
  })
  .refine((delta) => delta.ops.filter((op) => typeof op.insert !== 'string').length <= memoImageMaxCount)
  .refine((delta) => {
    const last = delta.ops.at(-1);
    return typeof last?.insert === 'string' && last.insert.endsWith('\n');
  });
/** 字段 ID 由客户端生成或由服务端按位置派生，统一使用小写 UUID 形状。 */
const memoFieldIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const fieldsSchema = z.strictObject({
  fields: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(64).refine(hasVisibleText),
        value: z.string().max(2048).refine(isWellFormed),
        // 旧交换文件没有字段 ID，编辑与导入时按需要补齐。
        id: z.string().regex(memoFieldIdPattern).optional(),
      }),
    )
    .max(20),
});
export type MemoDelta = z.infer<typeof deltaSchema>;
export type MemoFields = z.infer<typeof fieldsSchema>['fields'];
export type MemoField = MemoFields[number];

/** 交换文件导出时去掉字段 ID，保持旧客户端可以直接导入的字段形状。 */
export function memoFieldsForExport(fields: MemoFields): MemoFields {
  return fields.map(({ label, value }) => ({ label, value }));
}

/** 读取服务端字段、导入旧文件或新增字段时补齐 UUID；已有 ID 原样保留。 */
export function memoFieldsWithIds(fields: MemoFields): MemoFields {
  return fields.map((field) => ({ ...field, id: field.id ?? crypto.randomUUID() }));
}
export const emptyDelta: MemoDelta = { ops: [{ insert: '\n' }] };

/** 拒绝损坏的 UTF-16，避免跨端编码后正文发生变化。 */
export function isWellFormed(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

/** 名称仅校验可见性，字段值和正文保持原样。 */
export function hasVisibleText(value: string): boolean {
  return (
    isWellFormed(value) &&
    Array.from(value).some((character) => {
      const code = character.codePointAt(0)!;
      return (
        !/[\s\p{Cf}\p{Cc}]/u.test(character) &&
        ![0x034f, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x2800, 0x3164, 0xffa0].includes(code) &&
        !(code >= 0xfe00 && code <= 0xfe0f)
      );
    })
  );
}
/** 记录错误类型、调用位置和校验路径，日志不包含正文或账号字段值。 */
export function logMemoError(action: string, error: unknown, context: Record<string, string | number> = {}): void {
  try {
    console.error(action, {
      ...context,
      errorType: error instanceof Error ? error.name : typeof error,
      // 异常消息可能包含多行输入值，仅保留运行时生成的调用帧。
      stack:
        error instanceof Error
          ? error.stack
              ?.split('\n')
              .filter((line) => /^\s+at\s/.test(line))
              .join('\n')
          : undefined,
      issues: error instanceof z.ZodError ? error.issues.map(({ code, path }) => ({ code, path })) : undefined,
    });
  } catch {
    // 日志输出失败时保持原有错误处理流程可用。
  }
}

/** 拆分图片引用；比例缺省为 100，格式非法返回 null。 */
export function memoImageRef(value: string): { id: string; percent: number } | null {
  if (!memoImageValuePattern.test(value)) return null;
  const [id, percent] = value.split('|');
  return { id: id!, percent: percent ? Number(percent) : 100 };
}

/** 提取正文引用的图片标识，去重并保持出现顺序，供导出预加载与渲染使用。 */
export function memoImageIds(body: unknown): string[] {
  const parsed = deltaSchema.safeParse(body);
  if (!parsed.success) return [];
  const ids = new Set<string>();
  for (const op of parsed.data.ops) {
    if (typeof op.insert === 'string') continue;
    const ref = memoImageRef(op.insert.memo_image);
    if (ref) ids.add(ref.id);
  }
  return [...ids];
}

/** 账号卡片直接展示字段，普通笔记摘要跳过与外部标题相同的正文首行。 */
export function memoPreview(entry: Pick<MemoEntry, 'book_type' | 'body' | 'title'>): string {
  if (entry.book_type === 'credentials') {
    const parsed = fieldsSchema.safeParse(entry.body);
    return parsed.success
      ? parsed.data.fields
          .map((field) => `${field.label}：${field.value}`)
          .join('\n')
          .slice(0, 180)
      : '字段格式暂不支持，请在客户端查看';
  }
  const parsed = deltaSchema.safeParse(entry.body);
  if (!parsed.success) return '正文格式暂不支持，请在客户端查看';
  // 图片 op 不产生摘要文字，只拼接文字 op。
  const lines = parsed.data.ops
    .flatMap((op) => (typeof op.insert === 'string' ? [op.insert] : []))
    .join('')
    .trim()
    .split('\n');
  // 只跳过首行重复标题，正文中其余同名段落仍保留在摘要中。
  if (entry.title.trim() && lines[0]?.trim() === entry.title.trim()) lines.shift();
  return lines.join('\n').trim().slice(0, 180);
}
