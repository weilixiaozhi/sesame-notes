import { describe, expect, it } from 'vitest';
import type { components } from '@sesame-notes/api-client';
import { createTransactionSplitDraft, transactionSplitDrafts, transactionSplitInputs } from './transaction-splits';

const V4_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const splitA = '10000000-0000-4000-8000-000000000001';
const splitB = '10000000-0000-4000-8000-000000000002';
const memberA = '00000000-0000-4000-8000-000000000001';
const memberB = '00000000-0000-4000-8000-000000000002';

/** 构造最小交易快照：分摊与付款人决定编辑回显。 */
function transaction(splits: components['schemas']['TransactionSplit'][]): components['schemas']['Transaction'] {
  return {
    id: 'transaction',
    ledger_id: 'ledger',
    tx_type: 'expense',
    amount: '12',
    native_amount: '12',
    currency_code: 'CNY',
    happened_at: '2026-09-30T00:00:00.000Z',
    note: null,
    category_id: null,
    category_name: null,
    category_kind: null,
    recurring_id: null,
    occurrence_date: null,
    created_by_member_id: null,
    last_edited_by_member_id: null,
    payer_member_id: memberA,
    aa_mode: '2',
    splits,
    revision: 1,
    last_edited_at: null,
    updated_at: '2026-09-30T00:00:00.000Z',
    created_at: '2026-09-30T00:00:00.000Z',
  };
}

describe('Web 分摊稳定标识', () => {
  it('编辑回显沿用服务端分摊 id', () => {
    const drafts = transactionSplitDrafts(
      transaction([
        { id: splitA, member_id: memberA, amount: '6' },
        { id: splitB, member_id: memberB, amount: '6' },
      ]),
    );
    expect(drafts).toEqual([
      { id: splitA, memberId: memberA, amount: '6' },
      { id: splitB, memberId: memberB, amount: '6' },
    ]);
  });

  it('旧数据没有分摊 id 时生成客户端 id，仍可正常编辑提交', () => {
    const drafts = transactionSplitDrafts(
      transaction([
        { member_id: memberA, amount: '6' },
        { member_id: memberB, amount: '6' },
      ]),
    );
    expect(drafts.map((draft) => draft.memberId)).toEqual([memberA, memberB]);
    expect(drafts[0]!.id).toMatch(V4_UUID);
    expect(drafts[1]!.id).toMatch(V4_UUID);
    expect(drafts[0]!.id).not.toBe(drafts[1]!.id);
    expect(transactionSplitInputs(drafts, ['6', '6'])).toEqual([
      { id: drafts[0]!.id, member_id: memberA, amount: '6' },
      { id: drafts[1]!.id, member_id: memberB, amount: '6' },
    ]);
  });

  it('新增分摊行先生成稳定 id，提交载荷保留同一 id', () => {
    const draft = createTransactionSplitDraft(memberB);
    expect(draft).toMatchObject({ memberId: memberB, amount: '' });
    expect(draft.id).toMatch(V4_UUID);
    expect(transactionSplitInputs([draft], ['8'])).toEqual([{ id: draft.id, member_id: memberB, amount: '8' }]);
  });

  it('没有既有分摊时返回空草稿', () => {
    expect(transactionSplitDrafts(undefined)).toEqual([]);
    expect(transactionSplitDrafts(transaction([]))).toEqual([]);
  });
});
