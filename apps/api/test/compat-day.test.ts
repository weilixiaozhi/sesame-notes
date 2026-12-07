import { describe, expect, it } from 'vitest';

import { CURRENT_CLIENT_LEVEL } from '../src/shared/compat/client-level.js';
import { DAY_FIELD_LEVELS, mergeDayPayload, projectDayPayload } from '../src/shared/compat/day.js';
import { mergeScalarFields } from '../src/shared/compat/merge.js';
import { projectSyncPayload } from '../src/shared/compat/project.js';
import { DayBookPayloadSchema, DayEventPayloadSchema } from '../src/modules/days/index.js';
import { validateDayEvent } from '../src/modules/days/testing.js';

const timestamp = '2026-01-01T00:00:00.000Z';
const bookId = '3f2a6c58-9d4e-4a1b-8c2d-5e6f7a8b9c0d';
const eventId = '9f8e7d6c-5b4a-4392-8171-60514f3e2d1c';
const syncId = '0b5c7e2a-5f4d-4c3b-9a21-8e7f6d5c4b3a';

const solarDate = {
  calendar_type: 'solar',
  original_year: 2024,
  original_month: 2,
  original_day: 29,
  is_leap_month: false,
  solar_date: '2024-02-29',
};
const lunarDate = {
  calendar_type: 'lunar',
  original_year: 2024,
  original_month: 1,
  original_day: 1,
  is_leap_month: false,
  solar_date: '2024-02-10',
};

/** 客户端提交的当前协议载荷；日期端点作为整组出现。 */
function eventPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: '生日',
    created_at: timestamp,
    category: 'birthday',
    countdown_mode: null,
    interval_days: null,
    repeat_type: 'yearly',
    statistic_type: 'year',
    event: solarDate,
    start: null,
    end: null,
    ...overrides,
  };
}

/** 云端记录快照：业务字段加上同步协议维护的元数据。 */
function eventSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: eventId,
    day_book_id: bookId,
    sync_id: syncId,
    ...eventPayload(),
    revision: 1,
    updated_at: timestamp,
    deleted_at: null,
    ...overrides,
  };
}

/** 日子本快照：名称与时间之外只有同步元数据。 */
function bookSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: bookId,
    name: '纪念日',
    sync_id: syncId,
    revision: 1,
    created_at: timestamp,
    updated_at: timestamp,
    deleted_at: null,
    ...overrides,
  };
}

describe('日子载荷按能力级别投影', () => {
  it('日子本与记录的全部业务字段都登记了引入级别', () => {
    const payloadFields = new Set([
      ...Object.keys(DayBookPayloadSchema.properties),
      ...Object.keys(DayEventPayloadSchema.properties),
    ]);
    // 双向一致：既不能漏登记新增字段，也不能登记协议里不存在的假字段。
    expect(Object.keys(DAY_FIELD_LEVELS).sort()).toEqual([...payloadFields].sort());
  });

  it('级别 0 与级别 1 保留全部当前业务字段和协议元数据', () => {
    const event = eventSnapshot();
    expect(projectDayPayload('day_event', event, 0)).toEqual(event);
    expect(projectDayPayload('day_event', event, CURRENT_CLIENT_LEVEL)).toEqual(event);
    const book = bookSnapshot();
    expect(projectDayPayload('day_book', book, 0)).toEqual(book);
    expect(projectDayPayload('day_book', book, CURRENT_CLIENT_LEVEL)).toEqual(book);
  });

  it('级别 0 投影省略未登记的未来字段，当前字段保持不变', () => {
    const projected = projectDayPayload('day_event', eventSnapshot({ future_label: '未来字段' }), 0) as Record<
      string,
      unknown
    >;
    expect(projected).not.toHaveProperty('future_label');
    expect(projected).toMatchObject({ name: '生日', category: 'birthday', event: solarDate, revision: 1 });
  });

  it('拉取链路按实体投影未来字段，日子本与记录都覆盖', () => {
    expect(projectSyncPayload('day_event', eventSnapshot({ future_label: '未来字段' }), 0)).not.toHaveProperty(
      'future_label',
    );
    expect(projectSyncPayload('day_book', bookSnapshot({ future_label: '未来字段' }), 0)).not.toHaveProperty(
      'future_label',
    );
  });
});

describe('日子载荷按能力级别合并', () => {
  it('当前字段与日期端点整组采用本次提交', () => {
    const merged = mergeDayPayload(eventSnapshot(), eventPayload({ name: '改名', event: lunarDate }), 1);
    expect(merged).toMatchObject({ name: '改名' });
    // 端点整组替换：云端日期的历法字段不会残留到提交后的日期组里。
    expect(merged.event).toEqual(lunarDate);
  });

  it('提交空日期端点时整组清空，不保留云端端点的单个字段', () => {
    const merged = mergeDayPayload(eventSnapshot(), eventPayload({ event: null }), 0);
    expect(merged.event).toBeNull();
  });

  it('级别 1 写入未携带未来字段时保留云端值', () => {
    const merged = mergeDayPayload(eventSnapshot({ future_label: '云端未来字段' }), eventPayload(), 1);
    expect(merged).toMatchObject({ name: '生日', future_label: '云端未来字段' });
  });

  it('级别 0 写入同样保留云端未来字段与当前字段', () => {
    const merged = mergeDayPayload(
      eventSnapshot({ future_label: '云端未来字段' }),
      eventPayload({ name: '旧客户端改名' }),
      0,
    );
    expect(merged).toMatchObject({ name: '旧客户端改名', future_label: '云端未来字段' });
  });

  it('未来字段登记引入级别后，级别不足保留云端、级别足够采用提交值', () => {
    // 当前生产注册表没有未来字段，用夹具在测试内模拟一个引入级别为 2 的字段。
    const fieldLevels = { ...DAY_FIELD_LEVELS, future_label: 2 };
    const stored = eventPayload({ future_label: '云端未来字段' });
    expect(mergeScalarFields(stored, eventPayload(), fieldLevels, 1).future_label).toBe('云端未来字段');
    expect(mergeScalarFields(stored, eventPayload({ future_label: '提交值' }), fieldLevels, 2).future_label).toBe(
      '提交值',
    );
  });

  it('日子本名称等当前字段同样按提交值合并，未来字段保留云端值', () => {
    const merged = mergeDayPayload(
      bookSnapshot({ future_label: '云端未来字段' }),
      { name: '新名字', created_at: timestamp },
      1,
    );
    expect(merged).toMatchObject({ name: '新名字', future_label: '云端未来字段' });
  });

  it('新建记录没有云端快照时，客户端载荷就是合并结果的唯一来源', () => {
    const incoming = eventPayload();
    expect(mergeDayPayload(null, incoming, CURRENT_CLIENT_LEVEL)).toEqual(incoming);
  });
});

describe('日子写入不因客户端级别整条拒绝', () => {
  it('旧客户端当前载荷与新客户端携带未来字段的载荷都通过校验并进入合并', () => {
    const legacy = eventPayload();
    expect(() => validateDayEvent(legacy)).not.toThrow();
    expect(mergeDayPayload(eventSnapshot(), legacy, 0)).toMatchObject({ name: '生日', event: solarDate });
    const extended = eventPayload({ future_label: '新客户端字段' });
    expect(() => validateDayEvent(extended)).not.toThrow();
    expect(mergeDayPayload(eventSnapshot(), extended, 1)).toMatchObject({ future_label: '新客户端字段' });
  });
});
