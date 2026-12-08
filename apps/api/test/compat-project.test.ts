import { describe, expect, it } from 'vitest';

import { CURRENT_CLIENT_LEVEL } from '../src/shared/compat/client-level.js';
import { projectSyncPayload } from '../src/shared/compat/project.js';
import { mergeTransactionFields } from '../src/shared/compat/transaction.js';
import { formatAaMode, parseAaMode } from '../src/shared/contracts/accounting.js';
import { SYNC_ENTITY_TYPES } from '../src/shared/contracts/sync.js';

const timestamp = '2026-01-01T00:00:00.000Z';
const id = '3f2a6c58-9d4e-4a1b-8c2d-5e6f7a8b9c0d';
const setId = '5b1e3a44-2c6d-4f8a-9b70-1d2e3f4a5b6c';
const syncId = '0b5c7e2a-5f4d-4c3b-9a21-8e7f6d5c4b3a';
/** 健身模板/计划槽位共用的真实动作结构。 */
const fitnessExercise = {
  id,
  exercise_id: '0025',
  rest_seconds: 90,
  warmup_rest_seconds: null,
  sets: [{ id: setId, kind: 'working', weight: '60', weight_left: null, weight_right: null, reps: 10 }],
};

/** 每种同步实体的当前协议载荷；凭据卡片与普通笔记共用 memo_entry，单独列一项。 */
const cases: Array<{ label: string; entityType: string; payload: Record<string, unknown> }> = [
  {
    label: '账本',
    entityType: 'ledger',
    payload: { name: '日常', currency: 'CNY', month_start_day: 1, aa_enabled: false, sync_id: syncId, revision: 2 },
  },
  { label: '账本归档', entityType: 'ledger_archive', payload: { archived: true } },
  {
    label: '交易',
    entityType: 'transaction',
    payload: {
      tx_type: 'expense',
      amount: '12.50',
      happened_at: timestamp,
      note: '午饭',
      category_id: id,
      currency_code: 'CNY',
      native_amount: '12.50',
      recurring_id: null,
      payer_member_id: null,
      aa_mode: '2',
      splits: [{ member_id: id, amount: '12.50' }],
      last_edited_at: timestamp,
    },
  },
  {
    label: '分类',
    entityType: 'category',
    payload: { name: '餐饮', kind: 'expense', level: 1, sort_order: 0, icon: null, parent_id: null },
  },
  {
    label: '周期规则',
    entityType: 'recurring_transaction',
    payload: { name: '房租', tx_type: 'expense', amount: '3000.00', interval: 'monthly' },
  },
  {
    label: '汇率覆盖',
    entityType: 'exchange_rate_override',
    payload: { base_currency: 'USD', quote_currency: 'CNY', rate: '7.2000', updated_at: timestamp },
  },
  { label: '成员', entityType: 'member', payload: { display_name: '张三', status: 'ACTIVE' } },
  {
    label: '日子本',
    entityType: 'day_book',
    payload: { name: '纪念日', sync_id: syncId, revision: 1, updated_at: timestamp, deleted_at: null },
  },
  {
    label: '日子记录',
    entityType: 'day_event',
    payload: { name: '生日', category: 'countdown', countdown_mode: 'days', interval_days: 1 },
  },
  {
    label: '备忘录本',
    entityType: 'memo_book',
    payload: { name: '笔记', type: 'normal', sync_id: syncId, revision: 1, updated_at: timestamp, deleted_at: null },
  },
  {
    label: '普通笔记',
    entityType: 'memo_entry',
    payload: {
      book_type: 'normal',
      title: '标题',
      body_format: 'delta_v1',
      body: { ops: [{ insert: '正文\n' }] },
      order_key: null,
      created_at: timestamp,
      updated_at: timestamp,
    },
  },
  {
    label: '账号密码卡片',
    entityType: 'memo_entry',
    payload: {
      book_type: 'credentials',
      title: '账号',
      body_format: 'fields_v1',
      body: {
        fields: [
          { label: '用户名', value: 'alice' },
          { label: '密码', value: 'secret' },
        ],
      },
      order_key: '1',
      created_at: timestamp,
      updated_at: timestamp,
    },
  },
  {
    label: '健身空间',
    entityType: 'fitness_space',
    payload: { name: '健身本', sync_id: syncId, revision: 1, updated_at: timestamp, deleted_at: null },
  },
  {
    label: '健身模板',
    entityType: 'fitness_template',
    payload: { name: '下肢', exercises: [fitnessExercise], created_at: timestamp, updated_at: timestamp },
  },
  {
    label: '健身计划',
    entityType: 'fitness_plan',
    payload: {
      name: '计划',
      start_date: '2026-01-01',
      status: 'in_progress',
      cycle_days: 1,
      days: [{ day_index: 0, slot: { id, source_template_id: null, name: '训练', exercises: [fitnessExercise] } }],
      generation_state: {
        next_cycle_start_date: '2026-01-02',
        next_cycle_index: 1,
        generated_cycles: [
          {
            cycle_index: 0,
            start_date: '2026-01-01',
            cycle_days: 1,
            generated_from_date: '2026-01-01',
            rest_dates: [],
          },
        ],
      },
      pending_schedule: null,
      created_at: timestamp,
      updated_at: timestamp,
    },
  },
  {
    label: '训练记录',
    entityType: 'fitness_workout',
    payload: {
      name: '训练',
      scheduled_date: '2026-01-01',
      source_kind: 'blank',
      source_plan_id: null,
      source_plan_name: null,
      source_template_id: null,
      occurrence_key: null,
      exercises: [
        {
          ...fitnessExercise,
          sets: [{ ...fitnessExercise.sets[0]!, completed: false, rest_durations_seconds: [] }],
        },
      ],
      status: 'scheduled',
      run_segments: [],
      rest_timer: null,
      created_at: timestamp,
      updated_at: timestamp,
    },
  },
  {
    label: '健身偏好',
    entityType: 'fitness_preferences',
    payload: {
      custom_exercises: [
        {
          id: `custom:${id}`,
          name: '自定义划船',
          body_part: 'back',
          equipment: 'dumbbell',
          icon: 'Dumbbell',
          image: null,
          deleted: false,
        },
      ],
      default_rest_seconds: 90,
      default_warmup_rest_seconds: 30,
      exercise_rest_settings: { '0025': { rest_seconds: 90, warmup_rest_seconds: 30 } },
      sound_enabled: true,
      vibration_enabled: true,
      pinned_exercise_ids: ['0025'],
      exercise_weight_modes: { '0025': true },
      created_at: timestamp,
      updated_at: timestamp,
    },
  },
];

describe('拉取载荷按实体类型投影', () => {
  it.each(cases)('$label 在当前级别投影后不丢失字段', ({ entityType, payload }) => {
    expect(projectSyncPayload(entityType, payload, CURRENT_CLIENT_LEVEL)).toEqual(payload);
  });

  it('投影分派覆盖全部同步实体类型', () => {
    const covered = [...new Set(cases.map((item) => item.entityType))].sort();
    expect(covered).toEqual([...SYNC_ENTITY_TYPES].sort());
  });
});

describe('交易 AA 模式的 wire 枚举与数据库整数映射', () => {
  const splits = [{ member_id: id, amount: '12.50' }];
  it.each([
    ['0', 0],
    ['1', 1],
    ['2', 2],
  ] as const)('wire %s 对应数据库 %i，读取投影保持字符串', (wire, database) => {
    expect(parseAaMode(wire)).toBe(database);
    expect(formatAaMode(database)).toBe(wire);
    expect(projectSyncPayload('transaction', { aa_mode: wire, splits }, CURRENT_CLIENT_LEVEL)).toMatchObject({
      aa_mode: wire,
    });
  });

  it('null 表示未指定模式，读写边界保持 null', () => {
    expect(parseAaMode(null)).toBeNull();
    expect(formatAaMode(null)).toBeNull();
    expect(projectSyncPayload('transaction', { aa_mode: null, splits }, 0)).toMatchObject({ aa_mode: null });
  });

  it('非法 wire 枚举被边界拒绝，不能静默落库', () => {
    expect(() => parseAaMode('none')).toThrow('INVALID_AA_MODE');
  });

  it('写入边界把 wire 字符串转成数据库整数后参与字段合并', () => {
    const merged = mergeTransactionFields({ aaMode: 2 }, { aaMode: parseAaMode('1') }, CURRENT_CLIENT_LEVEL);
    expect(merged.aaMode).toBe(1);
    expect(formatAaMode(merged.aaMode as number)).toBe('1');
  });
});
