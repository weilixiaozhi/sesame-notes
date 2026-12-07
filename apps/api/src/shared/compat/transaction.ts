import { randomUUID } from 'node:crypto';

import { supports } from './levels.js';
import { mergeScalarFields, type FieldLevels } from './merge.js';

/**
 * 分摊字段引入级别（wire 字段口径）。
 *
 * id 自当前客户端级别起可见；旧客户端读取时投影掉、写入时按成员唯一键匹配。
 * 未来新增的分摊字段必须先在此登记引入级别，才会参与投影与合并。
 */
const SPLIT_FIELD_LEVELS: FieldLevels = { id: 1, member_id: 0, amount: 0 };

/** 分摊稳定标识的引入级别；读取投影与写入匹配共用同一常量。 */
const SPLIT_ID_LEVEL = SPLIT_FIELD_LEVELS.id ?? 0;

/**
 * 交易标量字段引入级别（数据库列口径）。
 *
 * 合并发生在写入的字段映射上，键与数据库列同名；当前字段从首个协议版本起可见，
 * 未来列登记后，旧客户端提交不含该列时保留云端值。
 */
const TRANSACTION_FIELD_LEVELS: FieldLevels = {
  txType: 0,
  amount: 0,
  happenedAt: 0,
  note: 0,
  categoryId: 0,
  categoryName: 0,
  categoryKind: 0,
  currencyCode: 0,
  nativeAmount: 0,
  recurringId: 0,
  occurrenceDate: 0,
  payerMemberId: 0,
  aaMode: 0,
};

/** 已保存的分摊记录：member_id 已是账本级成员引用，amount 为规范 Decimal 字符串。 */
export type StoredTransactionSplit = {
  id: string;
  member_id: string;
  amount: string;
  [field: string]: unknown;
};

/** 客户端提交的分摊记录：id 只在当前级别起由客户端携带。 */
export type IncomingTransactionSplit = {
  id?: string | null;
  member_id: string;
  amount: string;
  [field: string]: unknown;
};

/** 合并结果：id 必然存在，供数据库主键与后续编辑的稳定匹配使用。 */
export type MergedTransactionSplit = {
  id: string;
  member_id: string;
  amount: string;
  [field: string]: unknown;
};

/**
 * 把交易载荷投影到客户端能力级别。
 *
 * 分摊的 id 自当前级别起可见；级别不足时从每行移除。未来登记的分摊字段按同一注册表投影，
 * 未登记的键无法判断引入级别，原样保留。
 */
export function projectTransactionPayload(payload: unknown, level: number): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.splits)) return payload;
  return { ...payload, splits: payload.splits.map((split) => projectSplit(split, level)) };
}

/**
 * 把客户端提交的分摊合并到已保存分摊。
 *
 * 当前级别优先按稳定 id 匹配；id 缺失或未命中时按成员唯一键回退，避免旧历史事件缺少
 * 分摊 id 时把同一成员的分摊当成新行、产生一次身份漂移。旧客户端按成员唯一键匹配。
 * 合并结果即写入内容：客户端未提交的已保存分摊删除，没有匹配的新项生成服务端 id。
 * 已匹配的保存行保留自身 id，已保存行的未来字段在客户端级别不足且本次未携带时保留。
 */
export function mergeTransactionSplits(
  storedSplits: readonly StoredTransactionSplit[],
  incomingSplits: readonly IncomingTransactionSplit[],
  level: number,
): MergedTransactionSplit[] {
  const byId = new Map(storedSplits.map((split) => [split.id, split]));
  const byMember = new Map(storedSplits.map((split) => [split.member_id, split]));
  const used = new Set<string>();
  return incomingSplits.map((incoming) => {
    const idMatch =
      supports(level, SPLIT_ID_LEVEL) && typeof incoming.id === 'string' ? byId.get(incoming.id) : undefined;
    const memberMatch = byMember.get(incoming.member_id);
    const stored = idMatch !== undefined && !used.has(idMatch.id) ? idMatch : memberMatch;
    if (stored !== undefined) used.add(stored.id);
    return mergeSplit(stored, incoming, level);
  });
}

/**
 * 合并交易标量字段。
 *
 * stored 为同一同步写事务内读取的当前交易行，只取已登记字段参与合并，避免版本、删除标记等
 * 非业务列泄漏到更新数据；返回值键与数据库列同名，可直接作为 Prisma 更新载荷。
 */
export function mergeTransactionFields(
  stored: Record<string, unknown>,
  incoming: Record<string, unknown>,
  level: number,
): Record<string, unknown> {
  const storedFields: Record<string, unknown> = {};
  for (const field of Object.keys(TRANSACTION_FIELD_LEVELS)) storedFields[field] = stored[field];
  return mergeScalarFields(storedFields, incoming, TRANSACTION_FIELD_LEVELS, level);
}

/** 单条分摊合并：当前字段取本次提交值，未来字段按客户端级别保留云端值。 */
function mergeSplit(
  stored: StoredTransactionSplit | undefined,
  incoming: IncomingTransactionSplit,
  level: number,
): MergedTransactionSplit {
  const merged = mergeScalarFields(stored ?? {}, incoming, SPLIT_FIELD_LEVELS, level);
  return {
    ...merged,
    id: splitIdFor(stored, incoming, level),
    member_id: incoming.member_id,
    amount: incoming.amount,
  };
}

/** 稳定 id 由匹配结果决定：已保存行沿用自身 id；新行接受当前级别客户端生成的 v4，否则服务端生成。 */
function splitIdFor(
  stored: StoredTransactionSplit | undefined,
  incoming: IncomingTransactionSplit,
  level: number,
): string {
  if (stored) return stored.id;
  const clientId = supports(level, SPLIT_ID_LEVEL) ? incoming.id : null;
  return typeof clientId === 'string' ? clientId.toLowerCase() : randomUUID();
}

/** 单条分摊投影：移除客户端级别不足以理解的已登记字段。 */
function projectSplit(split: unknown, level: number): unknown {
  if (!isRecord(split)) return split;
  const projected: Record<string, unknown> = { ...split };
  for (const [field, introducedAt] of Object.entries(SPLIT_FIELD_LEVELS)) {
    if (!supports(level, introducedAt)) delete projected[field];
  }
  return projected;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
