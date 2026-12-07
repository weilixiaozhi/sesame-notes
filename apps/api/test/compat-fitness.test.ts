import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { CURRENT_CLIENT_LEVEL } from '../src/shared/compat/client-level.js';
import {
  FITNESS_FIELD_LEVELS,
  mergeFitnessPayload,
  projectFitnessPayload,
  type FitnessEntityType,
  type FitnessFields,
} from '../src/shared/compat/fitness.js';
import { projectPrivateBookPayload } from '../src/shared/compat/private-book.js';
import { projectSyncPayload } from '../src/shared/compat/project.js';
import { fitnessPayloadSchemas } from '../src/modules/fitness/index.js';
import {
  generatePlanCycles,
  prepareFitnessImport,
  preparePlanSave,
  validateFitnessPayload,
  validateFitnessTransition,
  type FitnessPlanPayload,
} from '../src/modules/fitness/testing.js';
import {
  fitnessExercise,
  fitnessPlan,
  fitnessPreferences,
  fitnessTemplate,
  fitnessTime,
  fitnessWorkout,
} from './fitness-fixtures.js';

const spaceId = randomUUID();

/** 云端权威快照：业务载荷加上同步外壳维护的协议元数据。 */
function storedSnapshot(
  payload: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...payload,
    id: randomUUID(),
    fitness_space_id: spaceId,
    sync_id: randomUUID(),
    revision: 1,
    deleted_at: null,
    ...overrides,
  };
}

function withoutMetadata<T extends Record<string, unknown>>(payload: T) {
  const { id, fitness_space_id, sync_id, revision, deleted_at, ...business } = payload;
  expect([id, fitness_space_id, sync_id, revision, deleted_at]).toHaveLength(5);
  return business;
}

/** 数据库 JSONB 里的业务载荷：写入合并的 stored 输入不含同步外壳的协议元数据。 */
function storedPayload(payload: Record<string, unknown>): Record<string, unknown> {
  return { ...payload };
}

type SchemaNode = {
  type?: string;
  anyOf?: SchemaNode[];
  items?: SchemaNode;
  properties?: Record<string, SchemaNode>;
  patternProperties?: Record<string, SchemaNode>;
};

/** 从协议 schema 取出对象字段表；可空联合只取对象分支。 */
function schemaProperties(schema: SchemaNode | undefined): Record<string, SchemaNode> | undefined {
  if (!schema) return undefined;
  if (schema.type === 'object' && schema.properties) return schema.properties;
  for (const branch of schema.anyOf ?? []) {
    const properties = schemaProperties(branch);
    if (properties) return properties;
  }
  return undefined;
}

/** 逐层比对注册表与协议 schema：新增字段必须同时出现在两处，不能漏登记也不能登记假字段。 */
function expectRegistryMatchesSchema(fields: FitnessFields, schema: SchemaNode, path: string): void {
  const properties = schemaProperties(schema) ?? {};
  expect(Object.keys(fields).sort(), `${path} 字段`).toEqual(Object.keys(properties).sort());
  for (const [key, spec] of Object.entries(fields)) {
    const child = properties[key]!;
    const objectFields = schemaProperties(child);
    if (child.type === 'array') {
      const itemFields = schemaProperties(child.items);
      if (itemFields) expectRegistryMatchesSchema(spec.items!, child.items!, `${path}.${key}[]`);
      else expect(spec.items, `${path}.${key} 不应声明元素结构`).toBeUndefined();
    } else if (objectFields) {
      expectRegistryMatchesSchema(spec.fields!, child, `${path}.${key}`);
    } else if (child.type === 'object' && child.patternProperties) {
      const value = Object.values(child.patternProperties)[0]!;
      const mapFields = schemaProperties(value);
      if (mapFields) expectRegistryMatchesSchema(spec.mapFields!, value, `${path}.${key}{}`);
    }
  }
}

/** 用测试夹具模拟一个引入级别为 2 的未来字段，断言结束后移除，不进入生产注册表。 */
function withFutureField(entityType: FitnessEntityType, name: string, assertion: () => void): void {
  const fields = FITNESS_FIELD_LEVELS[entityType];
  fields[name] = { level: 2 };
  try {
    assertion();
  } finally {
    Reflect.deleteProperty(fields, name);
  }
}

describe('健身载荷注册表', () => {
  it.each(Object.keys(fitnessPayloadSchemas) as Array<keyof typeof fitnessPayloadSchemas>)(
    '%s 的注册表与协议字段逐层一致',
    (entityType) => {
      expectRegistryMatchesSchema(
        FITNESS_FIELD_LEVELS[entityType],
        fitnessPayloadSchemas[entityType] as unknown as SchemaNode,
        entityType,
      );
    },
  );

  it('当前协议字段全部从级别 0 起可见', () => {
    const levels = new Set<number>();
    function collect(fields: FitnessFields): void {
      for (const spec of Object.values(fields)) {
        levels.add(spec.level);
        if (spec.fields) collect(spec.fields);
        if (spec.items) collect(spec.items);
        if (spec.mapFields) collect(spec.mapFields);
      }
    }
    for (const fields of Object.values(FITNESS_FIELD_LEVELS)) collect(fields);
    expect([...levels]).toEqual([0]);
  });
});

describe('健身载荷按能力级别投影', () => {
  const currentPayloads: Array<{ entityType: FitnessEntityType; payload: Record<string, unknown> }> = [
    { entityType: 'fitness_template', payload: fitnessTemplate() },
    { entityType: 'fitness_plan', payload: fitnessPlan() },
    {
      entityType: 'fitness_workout',
      payload: {
        ...fitnessWorkout(),
        status: 'in_progress',
        exercises: [fitnessExercise(false)],
        run_segments: [{ started_at: fitnessTime, ended_at: null }],
      },
    },
    { entityType: 'fitness_preferences', payload: fitnessPreferences() },
  ];

  it.each(currentPayloads)('$entityType 当前载荷在级别 0/1 原样往返', ({ entityType, payload }) => {
    expect(projectFitnessPayload(entityType, payload, 0)).toEqual(payload);
    expect(projectFitnessPayload(entityType, payload, CURRENT_CLIENT_LEVEL)).toEqual(payload);
  });

  it.each(currentPayloads)('$entityType 快照投影保留协议元数据、省略未登记未来字段', ({ entityType, payload }) => {
    const snapshot = storedSnapshot(payload, { future_label: '未来字段' });
    const projected = projectFitnessPayload(entityType, snapshot, 0) as Record<string, unknown>;
    expect(projected).not.toHaveProperty('future_label');
    expect(projected).toMatchObject({
      id: snapshot.id,
      fitness_space_id: spaceId,
      sync_id: snapshot.sync_id,
      revision: 1,
      deleted_at: null,
    });
    expect(withoutMetadata(projected)).toEqual(payload);
  });

  it('空间委托私有本投影，协议元数据保留，未登记字段省略', () => {
    const payload = storedSnapshot({ name: '健身本', created_at: fitnessTime, updated_at: fitnessTime });
    const projected = projectPrivateBookPayload('fitness_space', payload, 0);
    // 私有本投影是白名单：空间快照不带 fitness_space_id，测试夹具附加的该键会被省略。
    expect(projected).toEqual({
      id: payload.id,
      name: '健身本',
      sync_id: payload.sync_id,
      revision: 1,
      created_at: fitnessTime,
      updated_at: fitnessTime,
      deleted_at: null,
    });
    expect(projected).not.toHaveProperty('fitness_space_id');
    expect(projectSyncPayload('fitness_space', { ...payload, future_label: '未来字段' }, 0)).not.toHaveProperty(
      'future_label',
    );
  });

  it('拉取链路按实体投影，协议元数据保持完整', () => {
    const snapshot = storedSnapshot(fitnessWorkout(), { future_label: '未来字段' });
    const projected = projectSyncPayload('fitness_workout', snapshot, 0) as Record<string, unknown>;
    expect(projected).not.toHaveProperty('future_label');
    expect(projected).toMatchObject({ id: snapshot.id, revision: 1, deleted_at: null });
  });
});

describe('健身载荷按能力级别合并', () => {
  it('级别 0 与级别 1 写入都保留云端未来字段', () => {
    const stored = storedPayload({ ...fitnessWorkout(), future_label: '云端未来字段' });
    for (const level of [0, CURRENT_CLIENT_LEVEL]) {
      const merged = mergeFitnessPayload('fitness_workout', stored, fitnessWorkout(), level);
      expect(merged.future_label).toBe('云端未来字段');
      expect(merged.name).toBe('空白训练');
    }
  });

  it('新建记录的合并结果是客户端载荷本身', () => {
    const incoming = fitnessTemplate();
    expect(mergeFitnessPayload('fitness_template', null, incoming, CURRENT_CLIENT_LEVEL)).toEqual(incoming);
  });

  it('客户端未携带的可选字段从结果中移除，不留下 undefined 键', () => {
    const stored = storedPayload({
      ...fitnessTemplate(),
      catalog_origin: { source: 'official', item_id: randomUUID(), revision: 1 },
    });
    const merged = mergeFitnessPayload('fitness_template', stored, fitnessTemplate(), CURRENT_CLIENT_LEVEL);
    expect(merged).not.toHaveProperty('catalog_origin');
    expect(Object.values(merged)).not.toContain(undefined);
  });

  it('登记引入级别 2 的字段：级别 1 保留云端值、级别 0/1 读取省略、级别 2 读写可见', () => {
    withFutureField('fitness_workout', 'future_flag', () => {
      const stored = storedSnapshot({ ...fitnessWorkout(), future_flag: '云端未来字段' });
      const business = withoutMetadata(stored);
      const incoming = fitnessWorkout();
      expect(projectFitnessPayload('fitness_workout', stored, 0)).not.toHaveProperty('future_flag');
      expect(projectFitnessPayload('fitness_workout', stored, 1)).not.toHaveProperty('future_flag');
      expect(projectFitnessPayload('fitness_workout', stored, 2)).toMatchObject({ future_flag: '云端未来字段' });
      expect(mergeFitnessPayload('fitness_workout', business, incoming, 1).future_flag).toBe('云端未来字段');
      expect(
        mergeFitnessPayload('fitness_workout', business, { ...incoming, future_flag: '提交值' }, 2).future_flag,
      ).toBe('提交值');
    });
  });

  it('训练与组按稳定 ID 增删改，条目内未知未来字段保留', () => {
    const kept = fitnessExercise();
    const removed = fitnessExercise();
    const added = fitnessExercise();
    const stored = storedPayload({
      ...fitnessWorkout(),
      exercises: [{ ...kept, future_metric: 1, sets: [{ ...kept.sets[0]!, future_rest: 5 }] }, removed],
    });
    const incoming = {
      ...fitnessWorkout(),
      exercises: [{ ...kept, sets: [{ ...kept.sets[0]!, reps: 12, rest_durations_seconds: [30] }] }, added],
    };
    const merged = mergeFitnessPayload('fitness_workout', stored, incoming, 0);
    const exercises = merged.exercises as Array<Record<string, unknown>>;
    expect(exercises).toHaveLength(2);
    expect(exercises[0]).toMatchObject({ id: kept.id, future_metric: 1 });
    // 组的当前字段采用客户端值，云端未来字段保留；休息历史长度变化按客户端提交的事实长度。
    expect(exercises[0]!.sets).toEqual([{ ...kept.sets[0]!, reps: 12, rest_durations_seconds: [30], future_rest: 5 }]);
    expect(exercises[1]).toMatchObject({ id: added.id });
    expect(exercises.some((exercise) => exercise.id === removed.id)).toBe(false);
  });

  it('计划日按 day_index 合并，槽位未来字段保留，客户端缺失的日删除', () => {
    const plan = fitnessPlan();
    const stored = storedPayload({
      ...plan,
      days: [
        {
          ...plan.days[0]!,
          future_day: '云端未来字段',
          slot: { ...plan.days[0]!.slot!, future_slot: '云端槽位字段' },
        },
        { ...plan.days[1]!, future_day: null },
      ],
    });
    const incoming = { ...plan, days: [{ ...plan.days[0]!, slot: { ...plan.days[0]!.slot! } }] };
    const merged = mergeFitnessPayload('fitness_plan', stored, incoming, 0);
    const days = merged.days as Array<Record<string, unknown>>;
    expect(days).toHaveLength(1);
    expect(days[0]).toMatchObject({ day_index: 0, future_day: '云端未来字段' });
    expect(days[0]!.slot).toMatchObject({
      id: plan.days[0]!.slot!.id,
      future_slot: '云端槽位字段',
    });
  });

  it('已生成周期按 cycle_index 合并，云端周期未来字段保留', () => {
    const plan = fitnessPlan();
    const cycle = plan.generation_state.generated_cycles[0]!;
    const stored = {
      ...plan,
      generation_state: { ...plan.generation_state, generated_cycles: [{ ...cycle, future_cycle: '云端未来字段' }] },
    };
    const incoming = structuredClone(plan);
    const merged = mergeFitnessPayload('fitness_plan', stored, incoming, 0);
    const cycles = (merged.generation_state as Record<string, unknown>).generated_cycles as Array<
      Record<string, unknown>
    >;
    expect(cycles).toEqual([{ ...cycle, future_cycle: '云端未来字段' }]);
  });

  it('运行时段只追加：按索引合并历史时段并保留未来字段，客户端新增时段追加在末尾', () => {
    const stored = storedPayload({
      ...fitnessWorkout(),
      status: 'in_progress',
      run_segments: [{ started_at: fitnessTime, ended_at: null, future_segment: '云端未来字段' }],
    });
    const incoming = {
      ...fitnessWorkout(),
      status: 'completed',
      run_segments: [
        { started_at: fitnessTime, ended_at: '2026-09-11T01:12:03.789Z' },
        { started_at: '2026-09-11T02:00:00.000Z', ended_at: '2026-09-11T02:10:00.000Z' },
      ],
    };
    const merged = mergeFitnessPayload('fitness_workout', stored, incoming, CURRENT_CLIENT_LEVEL);
    expect(merged.run_segments).toEqual([
      { started_at: fitnessTime, ended_at: '2026-09-11T01:12:03.789Z', future_segment: '云端未来字段' },
      { started_at: '2026-09-11T02:00:00.000Z', ended_at: '2026-09-11T02:10:00.000Z' },
    ]);
    // 追加语义不会因为客户端少带历史时段而丢弃云端事实。
    expect(
      mergeFitnessPayload('fitness_workout', stored, { ...fitnessWorkout(), run_segments: [] }, 0).run_segments,
    ).toEqual(stored.run_segments);
  });

  it('偏好自定义动作按 ID 合并，动作级休息设置由客户端集合决定条目', () => {
    const custom = {
      id: `custom:${randomUUID()}`,
      name: '自定义划船',
      body_part: 'back',
      equipment: 'dumbbell',
      icon: 'Dumbbell',
      image: null,
      deleted: false,
      future_note: '云端未来字段',
    };
    const stored = storedPayload({
      ...fitnessPreferences(),
      custom_exercises: [custom],
      exercise_rest_settings: { [custom.id]: { rest_seconds: 90, warmup_rest_seconds: 30, future_note: '云端' } },
    });
    const incoming = {
      ...fitnessPreferences(),
      custom_exercises: [{ ...custom, name: '单臂划船' }],
      exercise_rest_settings: {},
    };
    const merged = mergeFitnessPayload('fitness_preferences', stored, incoming, CURRENT_CLIENT_LEVEL);
    expect(merged.custom_exercises).toEqual([{ ...custom, name: '单臂划船' }]);
    expect(merged.exercise_rest_settings).toEqual({});
  });

  it('动态键值对象保留条目内云端未来字段', () => {
    const stored = {
      ...fitnessPreferences(),
      exercise_rest_settings: { '0025': { rest_seconds: 90, warmup_rest_seconds: 30, future_note: '云端' } },
    };
    const incoming = {
      ...fitnessPreferences(),
      exercise_rest_settings: { '0025': { rest_seconds: 60, warmup_rest_seconds: 20 } },
    };
    const merged = mergeFitnessPayload('fitness_preferences', stored, incoming, 0);
    expect(merged.exercise_rest_settings).toEqual({
      '0025': { rest_seconds: 60, warmup_rest_seconds: 20, future_note: '云端' },
    });
  });
});

describe('计划编排、导出与导入共用投影/合并语义', () => {
  it('旧客户端提交计划时，云端已生成周期的未来字段不参与迁移判断', () => {
    const plan = fitnessPlan();
    const cycle = plan.generation_state.generated_cycles[0]!;
    const stored = {
      ...plan,
      generation_state: { ...plan.generation_state, generated_cycles: [{ ...cycle, future_cycle: '云端未来字段' }] },
    };
    // 旧客户端只看到当前协议字段，提交内容与云端已生成周期在已知字段上完全一致。
    const incoming = structuredClone(plan);
    expect(() => validateFitnessTransition('fitness_plan', stored, incoming)).not.toThrow();
  });

  it('计划生成训练时继承的云端未来字段在严格校验前按当前协议投影', () => {
    const plan = {
      ...fitnessPlan(),
      generation_state: { next_cycle_start_date: null, next_cycle_index: 0, generated_cycles: [] },
    } as FitnessPlanPayload;
    (plan.days[0]!.slot!.exercises[0] as unknown as Record<string, unknown>).future_metric = 1;
    const generated = generatePlanCycles(randomUUID(), plan, '2026-09-11', fitnessTime).workouts[0]!.payload;
    const known = projectFitnessPayload('fitness_workout', generated, CURRENT_CLIENT_LEVEL) as Record<string, unknown>;
    // 云端槽位的未来字段会随内容复制到新训练，写入前必须投影掉。
    expect((generated.exercises[0] as unknown as Record<string, unknown>).future_metric).toBe(1);
    expect((known.exercises as Array<Record<string, unknown>>)[0]).not.toHaveProperty('future_metric');
    expect(() => validateFitnessPayload('fitness_workout', known)).not.toThrow();
  });

  it('计划命令：严格校验只看当前字段，写入保留云端未来字段', () => {
    const planId = randomUUID();
    const base = fitnessPlan();
    const stored = storedPayload({
      ...base,
      future_label: '云端未来字段',
      generation_state: { ...base.generation_state, future_state: '云端周期字段' },
    });
    const incoming = fitnessPlan() as FitnessPlanPayload;
    const prepared = preparePlanSave(incoming, stored as unknown as FitnessPlanPayload, '2026-09-12', fitnessTime);
    const result = generatePlanCycles(planId, prepared.plan, '2026-09-12', fitnessTime);
    // 生成后的计划带有云端已生成周期，严格校验必须先按当前协议投影。
    expect(() => validateFitnessPayload('fitness_plan', result.plan)).toThrow();
    expect(() =>
      validateFitnessPayload(
        'fitness_plan',
        projectFitnessPayload('fitness_plan', result.plan, CURRENT_CLIENT_LEVEL) as FitnessPlanPayload,
      ),
    ).not.toThrow();
    const saved = mergeFitnessPayload('fitness_plan', stored, result.plan, CURRENT_CLIENT_LEVEL);
    expect(saved.future_label).toBe('云端未来字段');
    expect((saved.generation_state as Record<string, unknown>).future_state).toBe('云端周期字段');
    expect(projectFitnessPayload('fitness_plan', saved, 0)).not.toHaveProperty('future_label');
  });

  it('导出按客户端级别投影，旧客户端导入后用同一合并语义保留云端未来字段', () => {
    const stored = storedPayload({ ...fitnessTemplate(), future_label: '云端未来字段' });
    const exported = projectFitnessPayload('fitness_template', stored, 0) as Record<string, unknown>;
    expect(exported).not.toHaveProperty('future_label');
    // 导入文件就是导出内容；合并回同一空间时未来字段不因文件缺省而丢失。
    const imported = mergeFitnessPayload('fitness_template', stored, exported, 0);
    expect(imported).toMatchObject({ name: '胸部训练', future_label: '云端未来字段' });
  });

  it('导入偏好会并入目标空间的自定义动作，写入前投影并在合并后恢复云端未来字段', () => {
    const targetSpaceId = randomUUID();
    const custom = {
      id: `custom:${randomUUID()}`,
      name: '自定义推举',
      body_part: 'chest',
      equipment: 'dumbbell',
      icon: 'Dumbbell',
      image: null,
      deleted: false,
      future_note: '云端未来字段',
    };
    const stored = storedPayload({ ...fitnessPreferences(), custom_exercises: [custom] });
    const prepared = prepareFitnessImport(
      [{ id: randomUUID(), entity_type: 'fitness_preferences', payload: fitnessPreferences() }],
      targetSpaceId,
      randomUUID(),
      stored as unknown as Parameters<typeof prepareFitnessImport>[3],
    );
    const imported = prepared.records[0]!.payload;
    // 导入载荷包含目标空间已有的自定义动作（带云端未来字段），严格校验前必须投影。
    expect((imported.custom_exercises as Array<Record<string, unknown>>)[0]).toHaveProperty('future_note');
    expect(() => validateFitnessPayload('fitness_preferences', imported)).toThrow();
    const known = projectFitnessPayload('fitness_preferences', imported, CURRENT_CLIENT_LEVEL) as Record<
      string,
      unknown
    >;
    expect(() => validateFitnessPayload('fitness_preferences', known)).not.toThrow();
    const merged = mergeFitnessPayload('fitness_preferences', stored, known, CURRENT_CLIENT_LEVEL);
    expect(merged.custom_exercises).toEqual([custom]);
  });

  it('导入偏好时保留云端自定义动作的未来字段', () => {
    const custom = {
      id: `custom:${randomUUID()}`,
      name: '自定义推举',
      body_part: 'chest',
      equipment: 'dumbbell',
      icon: 'Dumbbell',
      image: null,
      deleted: false,
      future_note: '云端未来字段',
    };
    const stored = storedPayload({ ...fitnessPreferences(), custom_exercises: [custom] });
    const exported = projectFitnessPayload('fitness_preferences', stored, 0) as Record<string, unknown>;
    const imported = mergeFitnessPayload('fitness_preferences', stored, exported, 0);
    expect(imported.custom_exercises).toEqual([custom]);
  });
});
