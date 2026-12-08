import { describe, expect, it } from 'vitest';

import { mergeById, mergeScalarFields } from '../src/shared/compat/merge.js';

describe('按能力级别合并标量字段', () => {
  it('旧客户端缺失未来字段时保留云端值，当前字段采用 incoming', () => {
    const stored = { title: '旧标题', body: '旧正文', future_flag: true };
    const incoming = { title: '新标题', body: '新正文' };
    const merged = mergeScalarFields(stored, incoming, { title: 1, body: 1, future_flag: 2 }, 1);
    expect(merged).toEqual({ title: '新标题', body: '新正文', future_flag: true });
  });

  it('当前字段在 incoming 缺失时结果为 undefined（写入层跳过，不覆盖云端值）', () => {
    const stored = { title: '旧标题', note: '旧备注' };
    const incoming = { title: '新标题' };
    const merged = mergeScalarFields(stored, incoming, { title: 1, note: 1 }, 1);
    expect(merged).toEqual({ title: '新标题', note: undefined });
  });

  it('客户端级别达到未来字段引入级别时采用 incoming', () => {
    const stored = { title: '旧标题', future_flag: true };
    const incoming = { title: '新标题', future_flag: false };
    const merged = mergeScalarFields(stored, incoming, { title: 1, future_flag: 2 }, 2);
    expect(merged).toEqual({ title: '新标题', future_flag: false });
  });

  it('未声明引入级别的键保留云端值', () => {
    const stored = { title: '旧标题', unknown_key: 42 };
    const incoming = { title: '新标题' };
    const merged = mergeScalarFields(stored, incoming, {}, 0);
    expect(merged).toEqual({ title: '新标题', unknown_key: 42 });
  });
});

describe('按稳定 ID 合并数组', () => {
  type Split = { id: string; member_id: string; amount: string; future_note?: string };
  type IncomingSplit = Omit<Split, 'id'> & { id?: string };

  it('同 ID 更新、无 ID 新增、incoming 缺失的 ID 删除', () => {
    const stored: Split[] = [
      { id: 'a', member_id: 'm1', amount: '1.00', future_note: '云端未来字段' },
      { id: 'b', member_id: 'm2', amount: '2.00' },
    ];
    const incoming: IncomingSplit[] = [
      { id: 'a', member_id: 'm1', amount: '3.00' },
      { member_id: 'm3', amount: '4.00' },
    ];
    const merged = mergeById(stored, incoming, 'id', (current, next) =>
      current ? { ...current, ...next } : { ...next, id: 'generated' },
    );
    expect(merged).toEqual([
      { id: 'a', member_id: 'm1', amount: '3.00', future_note: '云端未来字段' },
      { id: 'generated', member_id: 'm3', amount: '4.00' },
    ]);
  });

  it('incoming 为空数组时清空全部记录', () => {
    const merged = mergeById<Split, IncomingSplit>([{ id: 'a', member_id: 'm1', amount: '1.00' }], [], 'id', () => ({
      id: 'unused',
      member_id: 'unused',
      amount: '0.00',
    }));
    expect(merged).toEqual([]);
  });
});
