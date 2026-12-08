import { supports } from './levels.js';

/** 字段名到引入级别的映射；未声明的键视为来源不明的未来内容。 */
export type FieldLevels = Readonly<Record<string, number>>;

/**
 * 按字段引入级别合并标量字段。
 *
 * 已登记字段若引入级别高于客户端级别且本次未携带，保留云端值；其余已登记字段直接采用
 * incoming——本次缺失时结果为 undefined，写入层（Prisma）跳过未定义列并保留数据库原值，
 * 只有显式 null 才表示清空。未在 fieldLevels 声明的键无从判断引入级别：incoming 携带时
 * 覆盖云端值，未携带时保留云端值，不能把未知内容当成可删除字段。
 */
export function mergeScalarFields<TStored extends Record<string, unknown>, TIncoming extends Record<string, unknown>>(
  stored: TStored,
  incoming: TIncoming,
  fieldLevels: FieldLevels,
  level: number,
): TIncoming & Partial<TStored> {
  const merged: Record<string, unknown> = { ...stored, ...incoming };
  for (const [field, introducedAt] of Object.entries(fieldLevels)) {
    merged[field] = incoming[field] === undefined && !supports(level, introducedAt) ? stored[field] : incoming[field];
  }
  return merged as TIncoming & Partial<TStored>;
}

/**
 * 按稳定 ID 合并数组：incoming 中缺失的 ID 视为删除，没有 ID 的项视为新增。
 *
 * mergeItem 承载单条记录的领域语义（通常以 mergeScalarFields 合并标量并保留未来字段），
 * stored 为 undefined 时表示客户端提交了新的稳定 ID 或没有 ID 的新项。
 */
export function mergeById<TStored extends Record<string, unknown>, TIncoming extends Record<string, unknown>>(
  storedItems: readonly TStored[],
  incomingItems: readonly TIncoming[],
  idKey: string,
  mergeItem: (stored: TStored | undefined, incoming: TIncoming) => TStored,
): TStored[] {
  const storedById = new Map<string, TStored>();
  for (const item of storedItems) {
    const id = item[idKey];
    if (typeof id === 'string') storedById.set(id, item);
  }
  return incomingItems.map((incoming) => {
    const id = incoming[idKey];
    return mergeItem(typeof id === 'string' ? storedById.get(id) : undefined, incoming);
  });
}
