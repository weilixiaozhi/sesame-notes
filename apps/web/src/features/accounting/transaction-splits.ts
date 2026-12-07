import type { components } from '@sesame-notes/api-client';
import { convertSplitAmounts } from './aa-money';
import { roundEntryAmount } from './money';
import type { TransactionFormValues } from './transaction-form-schema';

type Transaction = components['schemas']['Transaction'];
type TransactionSplitDraft = TransactionFormValues['splits'][number];

/**
 * 把服务端交易分摊转换为编辑草稿。
 *
 * 服务端下发稳定 id 时原样保留；旧缓存没有 id 的行由客户端生成新 id，
 * 服务端按 id 或成员唯一键匹配都可以接受本次提交。
 */
export function transactionSplitDrafts(transaction: Transaction | undefined): TransactionSplitDraft[] {
  if (!transaction?.splits.length) return [];
  const amounts = convertSplitAmounts(
    transaction.splits.map((split) => split.amount),
    transaction.native_amount,
    roundEntryAmount(transaction.amount),
    transaction.splits.findIndex((split) => split.member_id === transaction.payer_member_id),
    2,
  );
  return transaction.splits.map((split, index) => ({
    id: split.id ?? crypto.randomUUID(),
    memberId: split.member_id,
    amount: amounts[index]!,
  }));
}

/** 新增分摊行：本地先分配稳定 id，服务端落库后其他设备按同一 id 收敛。 */
export function createTransactionSplitDraft(memberId: string): TransactionSplitDraft {
  return { id: crypto.randomUUID(), memberId, amount: '' };
}

/** 生成提交载荷：分摊行 id 原样提交，金额已换算为账本本位币。 */
export function transactionSplitInputs(
  drafts: readonly TransactionSplitDraft[],
  amounts: readonly string[],
): Array<{ id: string; member_id: string; amount: string }> {
  return drafts.map((draft, index) => ({ id: draft.id, member_id: draft.memberId, amount: amounts[index]! }));
}
