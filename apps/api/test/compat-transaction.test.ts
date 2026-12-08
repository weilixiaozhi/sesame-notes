import { describe, expect, it } from 'vitest';

import {
  backfillTransactionSplitIds,
  mergeTransactionFields,
  mergeTransactionSplits,
  projectTransactionPayload,
  supportsSplitIdentity,
  type IncomingTransactionSplit,
  type StoredTransactionSplit,
} from '../src/shared/compat/transaction.js';
import { CURRENT_CLIENT_LEVEL } from '../src/shared/compat/client-level.js';

const V4_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const splitA = '10000000-0000-4000-8000-000000000001';
const splitB = '10000000-0000-4000-8000-000000000002';
const clientSplit = '20000000-0000-4000-8000-000000000001';
const memberOne = '00000000-0000-4000-8000-000000000001';
const memberTwo = '00000000-0000-4000-8000-000000000002';
const memberThree = '00000000-0000-4000-8000-000000000003';

/** 已保存分摊行：主键、成员引用与规范金额，额外键模拟未来版本写入的字段。 */
function storedSplits(): StoredTransactionSplit[] {
  return [
    { id: splitA, member_id: memberOne, amount: '1', future_note: '云端未来字段' },
    { id: splitB, member_id: memberTwo, amount: '2' },
  ];
}

describe('交易载荷按能力级别投影分摊标识', () => {
  const payload = {
    tx_type: 'expense',
    amount: '3',
    splits: [
      { id: splitA, member_id: memberOne, amount: '1' },
      { id: splitB, member_id: memberTwo, amount: '2' },
    ],
  };

  it('旧客户端去掉 split id，保留成员与金额', () => {
    expect(projectTransactionPayload(payload, 0)).toEqual({
      ...payload,
      splits: [
        { member_id: memberOne, amount: '1' },
        { member_id: memberTwo, amount: '2' },
      ],
    });
  });

  it('当前客户端保留 split id', () => {
    expect(projectTransactionPayload(payload, CURRENT_CLIENT_LEVEL)).toEqual(payload);
  });

  it('无分摊或已投影的载荷原样返回，不修改输入', () => {
    const scalar = { tx_type: 'expense', amount: '3' };
    expect(projectTransactionPayload(scalar, 0)).toBe(scalar);
    const projected = projectTransactionPayload(payload, 0) as typeof payload;
    expect(projected).not.toBe(payload);
    expect(payload.splits[0]!.id).toBe(splitA);
  });

  it('只下发已登记的分摊字段，未登记的未来字段被投影掉', () => {
    const future = {
      splits: [{ id: splitA, member_id: memberOne, amount: '1', future_note: '未来字段' }],
    };
    expect(projectTransactionPayload(future, CURRENT_CLIENT_LEVEL)).toEqual({
      splits: [{ id: splitA, member_id: memberOne, amount: '1' }],
    });
    expect(projectTransactionPayload(future, 0)).toEqual({
      splits: [{ member_id: memberOne, amount: '1' }],
    });
  });
});

describe('交易分摊合并', () => {
  it('新客户端按 id 合并：同 id 更新金额、无 id 新项生成服务端 id、缺失 id 删除', () => {
    const merged = mergeTransactionSplits(
      storedSplits(),
      [
        { id: splitA, member_id: memberOne, amount: '3' },
        { member_id: memberTwo, amount: '4' },
      ],
      1,
    );
    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual({
      id: splitA,
      member_id: memberOne,
      amount: '3',
      future_note: '云端未来字段',
    });
    expect(merged[1]!.member_id).toBe(memberTwo);
    expect(merged[1]!.amount).toBe('4');
    expect(merged[1]!.id).toMatch(V4_UUID);
  });

  it('新客户端新项接受客户端生成的 id', () => {
    const incoming: IncomingTransactionSplit[] = [
      { id: clientSplit, member_id: memberThree, amount: '1' },
      { id: splitA, member_id: memberOne, amount: '2' },
    ];
    const merged = mergeTransactionSplits(storedSplits(), incoming, 1);
    expect(merged.map((split) => split.id)).toEqual([clientSplit, splitA]);
  });

  it('新客户端缺少已保存分摊 id 时按成员回退，保留存储 id 与未来字段', () => {
    const merged = mergeTransactionSplits(storedSplits(), [{ id: clientSplit, member_id: memberOne, amount: '1' }], 1);
    expect(merged).toEqual([{ id: splitA, member_id: memberOne, amount: '1', future_note: '云端未来字段' }]);
  });

  it('改成员并为原成员新增行时每条 incoming 各占一行，不复用已消费的已保存行', () => {
    const merged = mergeTransactionSplits(
      storedSplits(),
      [
        { id: splitA, member_id: memberTwo, amount: '4' },
        { id: clientSplit, member_id: memberOne, amount: '6' },
      ],
      1,
    );
    expect(merged).toEqual([
      { id: splitA, member_id: memberTwo, amount: '4', future_note: '云端未来字段' },
      { id: clientSplit, member_id: memberOne, amount: '6' },
    ]);
    expect(new Set(merged.map((split) => split.id)).size).toBe(2);
  });

  it('成员回退不得复用已被 id 匹配消费的已保存行', () => {
    const merged = mergeTransactionSplits(
      storedSplits(),
      [
        { id: splitA, member_id: memberThree, amount: '1' },
        { member_id: memberOne, amount: '2' },
      ],
      1,
    );
    expect(merged[0]).toMatchObject({ id: splitA, member_id: memberThree, amount: '1' });
    expect(merged[1]).toMatchObject({ member_id: memberOne, amount: '2' });
    expect(merged[1]!.id).toMatch(V4_UUID);
    expect(merged[1]!.id).not.toBe(splitA);
  });

  it('合并结果 id 唯一：同一客户端 id 只被一行采用', () => {
    const merged = mergeTransactionSplits(
      [],
      [
        { id: clientSplit, member_id: memberOne, amount: '1' },
        { id: clientSplit, member_id: memberTwo, amount: '2' },
      ],
      1,
    );
    expect(merged[0]!.id).toBe(clientSplit);
    expect(merged[1]!.id).toMatch(V4_UUID);
    expect(new Set(merged.map((split) => split.id)).size).toBe(2);
  });

  it('客户端 id 命中已被消费的已保存行时按新行处理，不复用该 id', () => {
    const merged = mergeTransactionSplits(
      storedSplits(),
      [
        { id: splitA, member_id: memberThree, amount: '1' },
        { id: splitA, member_id: memberOne, amount: '2' },
      ],
      1,
    );
    expect(merged[0]).toMatchObject({ id: splitA, member_id: memberThree, amount: '1' });
    expect(merged[1]).toMatchObject({ member_id: memberOne, amount: '2' });
    expect(merged[1]!.id).toMatch(V4_UUID);
    expect(merged[1]!.id).not.toBe(splitA);
  });

  it('旧客户端按成员匹配：沿用存储 id、未提交成员删除、无 id 新项生成服务端 id', () => {
    const merged = mergeTransactionSplits(
      storedSplits(),
      [
        { member_id: memberTwo, amount: '5' },
        { member_id: memberOne, amount: '1' },
      ],
      0,
    );
    expect(merged.map((split) => split.id)).toEqual([splitB, splitA]);
    expect(merged[0]!.amount).toBe('5');
  });

  it('旧客户端载荷即使携带 id 也不能替换已匹配行的存储 id', () => {
    const merged = mergeTransactionSplits(storedSplits(), [{ id: clientSplit, member_id: memberOne, amount: '1' }], 0);
    expect(merged).toEqual([{ id: splitA, member_id: memberOne, amount: '1', future_note: '云端未来字段' }]);
  });

  it('提交空分摊时删除全部已保存行', () => {
    expect(mergeTransactionSplits(storedSplits(), [], 1)).toEqual([]);
  });
});

describe('历史交易事件分摊标识回填', () => {
  const ids = new Map([[memberOne, splitA]]);

  it('只补缺失 id，保留已有 id、其它历史字段与无法匹配的成员', () => {
    const payload = {
      revision: 3,
      note: '历史事件',
      splits: [
        { member_id: memberOne, amount: '1' },
        { id: splitB, member_id: memberTwo, amount: '2' },
        { member_id: memberThree, amount: '3' },
      ],
    };
    expect(backfillTransactionSplitIds(payload, ids)).toEqual({
      revision: 3,
      note: '历史事件',
      splits: [
        { id: splitA, member_id: memberOne, amount: '1' },
        { id: splitB, member_id: memberTwo, amount: '2' },
        { member_id: memberThree, amount: '3' },
      ],
    });
    expect(payload.splits[0]).not.toHaveProperty('id');
  });

  it('没有可回填标识或载荷没有分摊时原样返回', () => {
    const unmatched = { splits: [{ member_id: memberTwo, amount: '2' }] };
    expect(backfillTransactionSplitIds(unmatched, ids)).toBe(unmatched);
    expect(backfillTransactionSplitIds(unmatched, undefined)).toBe(unmatched);
    expect(backfillTransactionSplitIds({ revision: 1 }, ids)).toEqual({ revision: 1 });
  });

  it('分摊标识从当前客户端级别起可见', () => {
    expect(supportsSplitIdentity(0)).toBe(false);
    expect(supportsSplitIdentity(CURRENT_CLIENT_LEVEL)).toBe(true);
  });
});

describe('交易标量字段合并', () => {
  const stored = {
    txType: 'expense',
    amount: '10',
    note: '旧备注',
    categoryId: null,
    revision: 7,
    deletedAt: new Date('2026-01-01T00:00:00.000Z'),
  };

  it('当前字段以本次提交为准，非业务列不进入合并结果', () => {
    const merged = mergeTransactionFields(stored, { txType: 'expense', amount: '20', note: null }, 1);
    expect(merged).toMatchObject({ txType: 'expense', amount: '20', note: null });
    expect(merged).not.toHaveProperty('revision');
    expect(merged).not.toHaveProperty('deletedAt');
  });

  it('当前字段在提交中缺失时结果为 undefined（写入层跳过，不覆盖云端值）', () => {
    const merged = mergeTransactionFields(stored, { txType: 'expense', amount: '20' }, 1);
    expect(merged).toHaveProperty('note', undefined);
    expect(merged).toHaveProperty('categoryId', undefined);
  });
});
