import type { Prisma, TransactionSplit } from '@prisma/client';
import { Prisma as PrismaRuntime } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';

import { writeMergedTransactionSplits } from './transaction-mutations.js';

const ledgerId = '11111111-1111-4111-8111-111111111111';
const transactionId = '22222222-2222-4222-8222-222222222222';
const splitA = '10000000-0000-4000-8000-000000000001';
const splitB = '10000000-0000-4000-8000-000000000002';
const memberOne = '00000000-0000-4000-8000-000000000001';
const memberTwo = '00000000-0000-4000-8000-000000000002';
const V4_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** 已保存分摊行：模拟数据库返回的 Decimal 金额。 */
function storedRow(id: string, memberId: string, amount: string): TransactionSplit {
  return {
    id,
    transactionId,
    ledgerId,
    memberId,
    amount: new PrismaRuntime.Decimal(amount),
  };
}

/** 以真实写入口验证合并结果的持久化差异，只替代数据库调用。 */
function mutationClient(occupiedIds: string[] = []) {
  const update = vi.fn().mockResolvedValue({});
  const remove = vi.fn().mockResolvedValue({ count: 1 });
  const createMany = vi.fn().mockResolvedValue({ count: 1 });
  const findMany = vi
    .fn()
    .mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
      occupiedIds.filter((id) => where.id.in.includes(id)).map((id) => ({ id })),
    );
  const tx = {
    transactionSplit: { update, deleteMany: remove, createMany, findMany },
  };
  return { tx: tx as unknown as Prisma.TransactionClient, update, remove, createMany, findMany };
}

describe('交易分摊合并写入', () => {
  it('同 id 分摊只更新金额，保留主键和已保存行', async () => {
    const client = mutationClient();
    await writeMergedTransactionSplits(
      client.tx,
      { ledgerId, transactionId },
      [storedRow(splitA, memberOne, '1'), storedRow(splitB, memberTwo, '2')],
      [
        { id: splitA, member_id: memberOne, amount: '3' },
        { id: splitB, member_id: memberTwo, amount: '2' },
      ],
      1,
    );
    expect(client.update.mock.calls.map(([input]) => input)).toEqual([
      { where: { id: splitA }, data: { amount: '3' } },
    ]);
    expect(client.remove).not.toHaveBeenCalled();
    expect(client.createMany).not.toHaveBeenCalled();
  });

  it('未提交的已保存分摊删除，缺少 id 的已保存行按成员保留', async () => {
    const client = mutationClient();
    await writeMergedTransactionSplits(
      client.tx,
      { ledgerId, transactionId },
      [storedRow(splitA, memberOne, '1'), storedRow(splitB, memberTwo, '2')],
      [{ member_id: memberOne, amount: '1' }],
      1,
    );
    expect(client.remove).toHaveBeenCalledWith({
      where: { transactionId, id: { in: [splitB] } },
    });
    expect(client.update).not.toHaveBeenCalled();
    expect(client.createMany).not.toHaveBeenCalled();
  });

  it('旧客户端按成员匹配时保留存储 id，不产生无谓删除', async () => {
    const client = mutationClient();
    await writeMergedTransactionSplits(
      client.tx,
      { ledgerId, transactionId },
      [storedRow(splitA, memberOne, '1')],
      [{ member_id: memberOne, amount: '5' }],
      0,
    );
    expect(client.update).toHaveBeenCalledWith({ where: { id: splitA }, data: { amount: '5' } });
    expect(client.remove).not.toHaveBeenCalled();
    expect(client.createMany).not.toHaveBeenCalled();
  });

  it('成员变更的行按删除后重建处理，避免唯一键冲突', async () => {
    const client = mutationClient();
    await writeMergedTransactionSplits(
      client.tx,
      { ledgerId, transactionId },
      [storedRow(splitA, memberOne, '1')],
      [{ id: splitA, member_id: memberTwo, amount: '1' }],
      1,
    );
    expect(client.update).not.toHaveBeenCalled();
    expect(client.remove).toHaveBeenCalledWith({ where: { transactionId, id: { in: [splitA] } } });
    expect(client.createMany).toHaveBeenCalledWith({
      data: [
        {
          id: splitA,
          ledgerId,
          transactionId,
          memberId: memberTwo,
          amount: '1',
        },
      ],
    });
  });

  it('客户端 id 已被其他交易占用时改由服务端生成，避免主键冲突', async () => {
    const client = mutationClient([splitB]);
    await writeMergedTransactionSplits(
      client.tx,
      { ledgerId, transactionId },
      [],
      [{ id: splitB, member_id: memberOne, amount: '1' }],
      1,
    );
    const created = (client.createMany.mock.calls[0]?.[0] as { data: Array<{ id: string }> }).data;
    expect(created).toHaveLength(1);
    expect(created[0]!.id).not.toBe(splitB);
    expect(created[0]!.id).toMatch(V4_UUID);
  });
});
