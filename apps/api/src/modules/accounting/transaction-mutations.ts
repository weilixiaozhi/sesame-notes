import type { SyncTransaction } from '../../shared/sync-transaction.js';
import type { Prisma, TransactionSplit } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import { ApiError } from '../../shared/errors.js';
import {
  mergeTransactionFields,
  mergeTransactionSplits,
  type IncomingTransactionSplit,
  type MergedTransactionSplit,
} from '../../shared/compat/transaction.js';
import { decimalToCanonical } from '../../shared/decimal.js';
import { createChange } from '../sync-events/index.js';
import { transactionPayload } from './mappers.js';
import { createdByMemberIdFor } from './member-refs.js';
import { validateAaFields } from './money.js';
import { historyActionOf, historyChangeFlags, withHistoryDisplay } from './transaction-history-display.js';

type TransactionWithSplits = Prisma.TransactionGetPayload<{ include: { splits: true } }>;

export type TransactionMutationResult =
  | { status: 'applied'; transaction: TransactionWithSplits; revision: number; changeId: bigint }
  | {
      status: 'not_found' | 'deleted' | 'scope_conflict' | 'conflict';
      current: TransactionWithSplits | null;
    };

type TransactionUpdateMutation = {
  ledgerId: string;
  transactionId: string;
  baseRevision?: number;
  fields: Prisma.TransactionUncheckedUpdateManyInput;
  splits?: readonly IncomingTransactionSplit[] | null;
  historyChanges: Prisma.InputJsonValue;
  updatedAt: Date;
  mutationId?: string;
  requestHash?: string;
  clientLevel: number;
};

type TransactionDeleteMutation = {
  ledgerId: string;
  transactionId: string;
  baseRevision?: number;
  updatedAt: Date;
  mutationId?: string;
  requestHash?: string;
};

/** 原子执行交易更新：revision CAS、分摊合并、编辑历史与同步事件共用同一事务。 */
export async function updateTransactionMutation(
  tx: SyncTransaction,
  auth: { userId: string; deviceId: string },
  mutation: TransactionUpdateMutation,
): Promise<TransactionMutationResult> {
  try {
    if (mutation.baseRevision === undefined) {
      return await readMutationFailure(tx, mutation.transactionId, mutation.ledgerId);
    }
    const current = await tx.transaction.findUnique({
      where: { id: mutation.transactionId },
      include: { splits: true },
    });
    const action = historyActionOf(mutation.historyChanges);
    // 只有普通编辑需要比较前后值，分类迁移和本位币调整由动作本身说明。
    const before = action === 'edit' ? current : null;
    const operatorMemberId = createdByMemberIdFor(mutation.ledgerId, auth.userId);
    // 当前字段取本次提交值，未来列在旧客户端未提交时保留云端值；两者都在同一把同步锁内读取。
    const fields = current
      ? (mergeTransactionFields(
          current as unknown as Record<string, unknown>,
          mutation.fields as Record<string, unknown>,
          mutation.clientLevel,
        ) as Prisma.TransactionUncheckedUpdateManyInput)
      : mutation.fields;
    const cas = await tx.transaction.updateMany({
      where: {
        id: mutation.transactionId,
        ledgerId: mutation.ledgerId,
        revision: mutation.baseRevision,
        deletedAt: null,
      },
      data: {
        ...fields,
        lastEditedByMemberId: operatorMemberId,
        revision: { increment: 1 },
        lastEditedAt: mutation.updatedAt,
        updatedAt: mutation.updatedAt,
      },
    });
    if (cas.count === 0) return await readMutationFailure(tx, mutation.transactionId, mutation.ledgerId);

    if (mutation.splits !== undefined) {
      await writeMergedTransactionSplits(
        tx,
        { ledgerId: mutation.ledgerId, transactionId: mutation.transactionId },
        current?.splits ?? [],
        mutation.splits ?? [],
        mutation.clientLevel,
      );
    }
    const transaction = await tx.transaction.findUniqueOrThrow({
      where: { id: mutation.transactionId },
      include: { splits: true },
    });
    const flags = historyChangeFlags(before, transaction, action);
    await tx.transactionEditHistory.create({
      data: {
        transactionId: mutation.transactionId,
        ledgerId: mutation.ledgerId,
        version: transaction.revision,
        operatorMemberId,
        changes: withHistoryDisplay(mutation.historyChanges, transaction, {
          action,
          ...flags,
        }),
      },
    });
    const changeId = await createChange(
      tx,
      auth,
      mutation.ledgerId,
      'transaction',
      mutation.transactionId,
      'upsert',
      transactionPayload(transaction),
      mutation.updatedAt,
      null,
      mutation.mutationId,
      mutation.requestHash,
    );
    return { status: 'applied', transaction, revision: transaction.revision, changeId };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new Error('交易更新失败', { cause: error });
  }
}

/** 原子执行交易删除：revision CAS、tombstone、编辑历史与同步事件共用同一事务。 */
export async function deleteTransactionMutation(
  tx: SyncTransaction,
  auth: { userId: string; deviceId: string },
  mutation: TransactionDeleteMutation,
): Promise<TransactionMutationResult> {
  try {
    if (mutation.baseRevision === undefined) {
      return await readMutationFailure(tx, mutation.transactionId, mutation.ledgerId);
    }
    const operatorMemberId = createdByMemberIdFor(mutation.ledgerId, auth.userId);
    const cas = await tx.transaction.updateMany({
      where: {
        id: mutation.transactionId,
        ledgerId: mutation.ledgerId,
        revision: mutation.baseRevision,
        deletedAt: null,
      },
      data: {
        revision: { increment: 1 },
        deletedAt: mutation.updatedAt,
        lastEditedByMemberId: operatorMemberId,
        lastEditedAt: mutation.updatedAt,
        updatedAt: mutation.updatedAt,
      },
    });
    if (cas.count === 0) return await readMutationFailure(tx, mutation.transactionId, mutation.ledgerId);

    const transaction = await tx.transaction.findUniqueOrThrow({
      where: { id: mutation.transactionId },
      include: { splits: true },
    });
    await tx.transactionEditHistory.create({
      data: {
        transactionId: mutation.transactionId,
        ledgerId: mutation.ledgerId,
        version: transaction.revision,
        operatorMemberId,
        changes: withHistoryDisplay({ action: 'delete', base_revision: mutation.baseRevision }, transaction, {
          action: 'delete',
        }),
      },
    });
    const changeId = await createChange(
      tx,
      auth,
      mutation.ledgerId,
      'transaction',
      mutation.transactionId,
      'delete',
      { revision: transaction.revision },
      mutation.updatedAt,
      null,
      mutation.mutationId,
      mutation.requestHash,
    );
    return { status: 'applied', transaction, revision: transaction.revision, changeId };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new Error('交易删除失败', { cause: error });
  }
}

/** 合并结果写入不变量失败时的中文提示；错误码沿用分摊校验的稳定值。 */
const SPLIT_INVARIANT_MESSAGES: Readonly<Record<string, string>> = {
  AA_SPLIT_TOTAL_MISMATCH: '合并后的分摊金额合计与交易折算金额不一致',
  DUPLICATE_AA_PARTICIPANT: '合并后的分摊参与人重复',
  INVALID_AA_PARTICIPANT: '合并后的分摊参与人无效',
  AA_SPLITS_REQUIRED: '指定分摊模式必须保留分摊行',
  AA_SPLITS_NOT_ALLOWED: '非指定分摊模式不能保存分摊行',
  INVALID_AA_SPLIT_DECIMAL: '合并后的分摊金额格式无效',
};

/**
 * 把客户端提交的分摊合并到已保存分摊后写库。
 *
 * 合并规则由客户端级别决定（旧客户端按成员匹配、新客户端按稳定 id 匹配）。写入前读取交易行，
 * 校验合并结果的 id 唯一、成员唯一，且分摊合计与折算金额、AA 模式一致；不满足时抛出 4xx，
 * 由调用方事务回滚，避免把不合法的合并结果静默写入。调用时交易行必须已写入本次的折算金额与
 * AA 模式（创建在插入交易行之后、更新在 CAS 之后调用）。
 *
 * 写入内容完全从合并结果派生：成员未变的已保存行原地更新金额；成员变更的已保存 id 与客户端
 * 新增的行按删除后重建处理（transaction_id + member_id 唯一）；合并结果中不再出现的已保存行删除。
 * 每条合并结果恰好落库一次。
 */
export async function writeMergedTransactionSplits(
  tx: Prisma.TransactionClient,
  scope: { ledgerId: string; transactionId: string },
  storedRows: readonly TransactionSplit[],
  incomingSplits: readonly IncomingTransactionSplit[],
  clientLevel: number,
): Promise<void> {
  try {
    const stored = storedRows.map((row) => ({
      id: row.id,
      member_id: row.memberId,
      amount: decimalToCanonical(row.amount),
    }));
    const merged = mergeTransactionSplits(stored, incomingSplits, clientLevel);
    const { nativeAmount, aaMode } = await tx.transaction.findUniqueOrThrow({
      where: { id: scope.transactionId },
      select: { nativeAmount: true, aaMode: true },
    });
    assertMergedSplitInvariants(merged, decimalToCanonical(nativeAmount), aaMode as 0 | 1 | 2 | null);

    // 一次遍历决定每条合并结果的落库方式，避免再次按 id 过滤时丢失成员变更的行。
    const storedById = new Map(storedRows.map((row) => [row.id, row]));
    const kept: Array<{ row: TransactionSplit; amount: string }> = [];
    const created: MergedTransactionSplit[] = [];
    for (const split of merged) {
      const row = storedById.get(split.id);
      // 成员变更的已保存 id 不能就地更新（transaction_id + member_id 唯一），按删除后重建处理。
      if (row === undefined || row.memberId !== split.member_id) {
        created.push(split);
        continue;
      }
      kept.push({ row, amount: split.amount });
    }
    for (const { row, amount } of kept) {
      if (decimalToCanonical(row.amount) === amount) continue;
      await tx.transactionSplit.update({ where: { id: row.id }, data: { amount } });
    }
    const keptIds = new Set(kept.map(({ row }) => row.id));
    const removedIds = storedRows.filter((row) => !keptIds.has(row.id)).map((row) => row.id);
    // 客户端 id 可能来自备份副本或另一账本的同源数据；已被其他交易占用时改由服务端生成，
    // 避免主键冲突把可恢复的同步写入变成 500。本交易内重建的行不受影响（随后会先删除）。
    const candidates = created.map((split) => split.id);
    const occupied = new Set(
      candidates.length > 0
        ? (
            await tx.transactionSplit.findMany({
              where: { id: { in: candidates }, transactionId: { not: scope.transactionId } },
              select: { id: true },
            })
          ).map((row) => row.id)
        : [],
    );
    if (removedIds.length > 0) {
      await tx.transactionSplit.deleteMany({
        where: { transactionId: scope.transactionId, id: { in: removedIds } },
      });
    }
    if (created.length > 0) {
      await tx.transactionSplit.createMany({
        data: created.map((split) => ({
          id: occupied.has(split.id) ? randomUUID() : split.id,
          ledgerId: scope.ledgerId,
          transactionId: scope.transactionId,
          memberId: split.member_id,
          amount: split.amount,
        })),
      });
    }
  } catch (cause) {
    if (cause instanceof ApiError) throw cause;
    throw new Error('交易分摊写入失败', { cause });
  }
}

/** 校验合并结果的不变量：id 唯一、成员唯一，且分摊合计与折算金额、AA 模式一致。 */
function assertMergedSplitInvariants(
  splits: readonly MergedTransactionSplit[],
  nativeAmount: string,
  aaMode: 0 | 1 | 2 | null,
): void {
  if (new Set(splits.map((split) => split.id)).size !== splits.length)
    throw new ApiError(400, 'DUPLICATE_SPLIT_ID', '合并后的分摊稳定标识重复');
  try {
    validateAaFields(nativeAmount, aaMode, [...splits]);
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    const known = Object.hasOwn(SPLIT_INVARIANT_MESSAGES, code);
    throw new ApiError(
      400,
      known ? code : 'INVALID_SPLIT_TOTALS',
      known ? SPLIT_INVARIANT_MESSAGES[code]! : '合并后的分摊不满足交易金额约束',
      undefined,
      { cause: error },
    );
  }
}

/** CAS 未命中时读取权威状态，让 REST 与 push 分别映射自己的协议响应。 */
async function readMutationFailure(
  tx: Prisma.TransactionClient,
  transactionId: string,
  ledgerId: string,
): Promise<Exclude<TransactionMutationResult, { status: 'applied' }>> {
  const current = await tx.transaction.findUnique({
    where: { id: transactionId },
    include: { splits: true },
  });
  if (!current) return { status: 'not_found', current: null };
  if (current.ledgerId !== ledgerId) return { status: 'scope_conflict', current };
  if (current.deletedAt !== null) return { status: 'deleted', current };
  return { status: 'conflict', current };
}
