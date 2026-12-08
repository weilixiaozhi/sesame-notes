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
 * 分摊只输出注册表中当前级别可见的字段，未登记的字段不下发给任何客户端；
 * 未来新增字段先登记引入级别后才会进入投影。
 */
export function projectTransactionPayload(payload: unknown, level: number): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.splits)) return payload;
  return { ...payload, splits: payload.splits.map((split) => projectSplit(split, level)) };
}

/** 判断客户端能力级别是否已经支持分摊稳定标识；读取链路据此决定是否回填历史事件。 */
export function supportsSplitIdentity(level: number): boolean {
  return supports(level, SPLIT_ID_LEVEL);
}

/**
 * 回填历史交易事件中缺失的分摊稳定标识。
 *
 * 分摊标识引入前写入的事件只有成员引用；按当前权威分摊行构造的 member_id→id 映射只补缺失的 id。
 * 已携带 id 的分摊、成员无法匹配的分摊以及事件中的其它历史字段都保持原样。
 */
export function backfillTransactionSplitIds(
  payload: unknown,
  idsByMember: ReadonlyMap<string, string> | undefined,
): unknown {
  if (!idsByMember?.size || !isRecord(payload) || !Array.isArray(payload.splits)) return payload;
  let filled = false;
  const splits = payload.splits.map((split) => {
    if (!isRecord(split) || typeof split.id === 'string' || typeof split.member_id !== 'string') return split;
    const id = idsByMember.get(split.member_id);
    if (id === undefined) return split;
    filled = true;
    return { ...split, id };
  });
  return filled ? { ...payload, splits } : payload;
}

/**
 * 把客户端提交的分摊合并到已保存分摊。
 *
 * 当前级别优先按稳定 id 匹配；id 缺失或未命中时按成员唯一键回退，避免旧历史事件缺少
 * 分摊 id 时把同一成员的分摊当成新行、产生一次身份漂移。旧客户端按成员唯一键匹配。
 * 一条已保存行最多被一条 incoming 使用：id 匹配消费后，成员回退不再命中它，该 incoming
 * 按新行处理（客户端 id 可用时采用，否则服务端生成）。合并结果即写入内容：客户端未提交的
 * 已保存分摊删除，合并结果中的 id 唯一。已匹配的保存行保留自身 id，已保存行的未来字段在
 * 客户端级别不足且本次未携带时保留。
 */
export function mergeTransactionSplits(
  storedSplits: readonly StoredTransactionSplit[],
  incomingSplits: readonly IncomingTransactionSplit[],
  level: number,
): MergedTransactionSplit[] {
  const byId = new Map(storedSplits.map((split) => [split.id, split]));
  const byMember = new Map(storedSplits.map((split) => [split.member_id, split]));
  // 已保存行的消费标记：id 匹配与成员回退共用，保证每行最多进入一条合并结果。
  const consumed = new Set<string>();
  // 合并结果已占用的 id：已保存行沿用原 id，新行不得复用相同 id 造成重复主键。
  const usedIds = new Set<string>(byId.keys());
  return incomingSplits.map((incoming) => {
    const idCandidate =
      supports(level, SPLIT_ID_LEVEL) && typeof incoming.id === 'string'
        ? byId.get(incoming.id.toLowerCase())
        : undefined;
    const idMatch = idCandidate !== undefined && !consumed.has(idCandidate.id) ? idCandidate : undefined;
    const memberCandidate = byMember.get(incoming.member_id);
    // 成员回退只对未被消费的行生效；目标行已消费时按新行处理，不能把同一已保存行交给两条 incoming。
    const memberMatch =
      memberCandidate !== undefined && !consumed.has(memberCandidate.id) ? memberCandidate : undefined;
    const stored = idMatch ?? memberMatch;
    if (stored !== undefined) consumed.add(stored.id);
    const merged = mergeSplit(stored, incoming, level, usedIds);
    usedIds.add(merged.id);
    return merged;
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

/** 单条分摊合并：当前字段取本次提交值，未来字段按客户端级别保留云端值，id 由匹配结果决定。 */
function mergeSplit(
  stored: StoredTransactionSplit | undefined,
  incoming: IncomingTransactionSplit,
  level: number,
  usedIds: ReadonlySet<string>,
): MergedTransactionSplit {
  const merged = mergeScalarFields(stored ?? {}, incoming, SPLIT_FIELD_LEVELS, level);
  return {
    ...merged,
    id: splitIdFor(stored, incoming, level, usedIds),
    member_id: incoming.member_id,
    amount: incoming.amount,
  };
}

/**
 * 稳定 id 由匹配结果决定：已保存行沿用自身 id；新行采用当前级别客户端生成且未被占用的 id，
 * 否则服务端生成，保证合并结果 id 唯一。
 */
function splitIdFor(
  stored: StoredTransactionSplit | undefined,
  incoming: IncomingTransactionSplit,
  level: number,
  usedIds: ReadonlySet<string>,
): string {
  if (stored) return stored.id;
  const clientId = supports(level, SPLIT_ID_LEVEL) ? incoming.id : null;
  return typeof clientId === 'string' && !usedIds.has(clientId.toLowerCase()) ? clientId.toLowerCase() : randomUUID();
}

/** 单条分摊投影：只输出客户端级别可见的已登记字段，未登记的字段不下发。 */
function projectSplit(split: unknown, level: number): unknown {
  if (!isRecord(split)) return split;
  const projected: Record<string, unknown> = {};
  for (const [field, introducedAt] of Object.entries(SPLIT_FIELD_LEVELS)) {
    if (supports(level, introducedAt) && split[field] !== undefined) projected[field] = split[field];
  }
  return projected;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
