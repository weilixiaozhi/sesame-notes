import { mergeScalarFields, type FieldLevels } from './merge.js';
import { supports } from './levels.js';

/** 带 JSONB 载荷的四类健身内容；空间是私有本，由 private-book 统一投影。 */
export type FitnessEntityType = 'fitness_template' | 'fitness_plan' | 'fitness_workout' | 'fitness_preferences';

/** 兼容旧调用点的别名：健身载荷实体不含空间。 */
export type FitnessPayloadEntityType = FitnessEntityType;

/**
 * 单个字段的引入级别与结构描述。
 *
 * level 是客户端能理解该字段的最低能力级别；fields/items/mapFields 声明嵌套形状，
 * merge 与 id 声明数组的稳定标识合并语义。投影与合并共用同一张表，不各自判断字段。
 */
export type FitnessField = {
  level: number;
  /** 对象字段的子结构：读取按 key 投影，写入按 key 递归合并。 */
  fields?: FitnessFields;
  /** 数组元素的子结构：读取投影元素字段；缺省表示元素是不可拆分的值。 */
  items?: FitnessFields;
  /** 动态键值对象的子结构：键是动作等数据标识，不是协议字段名。 */
  mapFields?: FitnessFields;
  /** 数组合并语义：id=按稳定标识增删改，append=只追加；缺省整体采用客户端数组。 */
  merge?: 'id' | 'append';
  /** merge=id 时识别同一条记录的字段名。 */
  id?: string;
};

/** 一个对象层的字段表。 */
export type FitnessFields = Record<string, FitnessField>;

const FITNESS_CATALOG_ORIGIN_FIELDS: FitnessFields = {
  source: { level: 0 },
  item_id: { level: 0 },
  revision: { level: 0 },
};

/** 训练组基础字段：模板组只有这些字段。 */
const FITNESS_SET_FIELDS: FitnessFields = {
  id: { level: 0 },
  kind: { level: 0 },
  weight: { level: 0 },
  weight_left: { level: 0 },
  weight_right: { level: 0 },
  reps: { level: 0 },
};

const FITNESS_WORKOUT_SET_FIELDS: FitnessFields = {
  ...FITNESS_SET_FIELDS,
  completed: { level: 0 },
  // 休息历史随完成组按发生顺序记录，元素是秒数且没有独立标识：按索引对齐，长度变化即事实长度变化。
  rest_durations_seconds: { level: 0 },
};

const FITNESS_EXERCISE_FIELDS: FitnessFields = {
  id: { level: 0 },
  exercise_id: { level: 0 },
  rest_seconds: { level: 0 },
  warmup_rest_seconds: { level: 0 },
  sets: { level: 0, items: FITNESS_SET_FIELDS, merge: 'id', id: 'id' },
};

const FITNESS_WORKOUT_EXERCISE_FIELDS: FitnessFields = {
  ...FITNESS_EXERCISE_FIELDS,
  sets: { level: 0, items: FITNESS_WORKOUT_SET_FIELDS, merge: 'id', id: 'id' },
};

/** 计划安排槽位以 id 为稳定标识，整槽随计划一起合并。 */
const FITNESS_SLOT_FIELDS: FitnessFields = {
  id: { level: 0 },
  source_template_id: { level: 0 },
  name: { level: 0 },
  exercises: { level: 0, items: FITNESS_EXERCISE_FIELDS, merge: 'id', id: 'id' },
};

/** 计划日没有独立 id，以 day_index 标识周期中的位置。 */
const FITNESS_DAY_FIELDS: FitnessFields = {
  day_index: { level: 0 },
  slot: { level: 0, fields: FITNESS_SLOT_FIELDS },
};

/** 周期安排与待生效安排共用同一结构。 */
const FITNESS_SCHEDULE_FIELDS: FitnessFields = {
  cycle_days: { level: 0 },
  days: { level: 0, items: FITNESS_DAY_FIELDS, merge: 'id', id: 'day_index' },
};

const FITNESS_GENERATED_CYCLE_FIELDS: FitnessFields = {
  cycle_index: { level: 0 },
  start_date: { level: 0 },
  cycle_days: { level: 0 },
  generated_from_date: { level: 0 },
  rest_dates: { level: 0 },
};

/** 已生成周期是事实且以 cycle_index 标识，按周期合并可保留云端已生成条目的未来字段。 */
const FITNESS_GENERATED_CYCLES_FIELD: FitnessField = {
  level: 0,
  items: FITNESS_GENERATED_CYCLE_FIELDS,
  merge: 'id',
  id: 'cycle_index',
};

const FITNESS_PLAN_FIELDS: FitnessFields = {
  name: { level: 0 },
  catalog_origin: { level: 0, fields: FITNESS_CATALOG_ORIGIN_FIELDS },
  start_date: { level: 0 },
  status: { level: 0 },
  cycle_days: { level: 0 },
  days: { level: 0, items: FITNESS_DAY_FIELDS, merge: 'id', id: 'day_index' },
  generation_state: {
    level: 0,
    fields: {
      next_cycle_start_date: { level: 0 },
      next_cycle_index: { level: 0 },
      generated_cycles: FITNESS_GENERATED_CYCLES_FIELD,
    },
  },
  pending_schedule: { level: 0, fields: FITNESS_SCHEDULE_FIELDS },
  created_at: { level: 0 },
  updated_at: { level: 0 },
};

const FITNESS_TEMPLATE_FIELDS: FitnessFields = {
  name: { level: 0 },
  exercises: { level: 0, items: FITNESS_EXERCISE_FIELDS, merge: 'id', id: 'id' },
  catalog_origin: { level: 0, fields: FITNESS_CATALOG_ORIGIN_FIELDS },
  created_at: { level: 0 },
  updated_at: { level: 0 },
};

const FITNESS_WORKOUT_FIELDS: FitnessFields = {
  name: { level: 0 },
  scheduled_date: { level: 0 },
  source_kind: { level: 0 },
  source_plan_id: { level: 0 },
  source_plan_name: { level: 0 },
  source_template_id: { level: 0 },
  occurrence_key: { level: 0 },
  exercises: { level: 0, items: FITNESS_WORKOUT_EXERCISE_FIELDS, merge: 'id', id: 'id' },
  status: { level: 0 },
  // 运行时段是已发生事实：只追加、不重排，历史时段保留云端未来字段。
  run_segments: {
    level: 0,
    items: { started_at: { level: 0 }, ended_at: { level: 0 } },
    merge: 'append',
  },
  rest_timer: {
    level: 0,
    fields: {
      status: { level: 0 },
      ends_at: { level: 0 },
      remaining_seconds: { level: 0 },
      duration_seconds: { level: 0 },
      elapsed_seconds: { level: 0 },
      exercise_id: { level: 0 },
      set_id: { level: 0 },
    },
  },
  created_at: { level: 0 },
  updated_at: { level: 0 },
};

const FITNESS_PREFERENCES_FIELDS: FitnessFields = {
  custom_exercises: {
    level: 0,
    items: {
      id: { level: 0 },
      name: { level: 0 },
      body_part: { level: 0 },
      equipment: { level: 0 },
      icon: { level: 0 },
      image: { level: 0 },
      deleted: { level: 0 },
    },
    merge: 'id',
    id: 'id',
  },
  default_rest_seconds: { level: 0 },
  default_warmup_rest_seconds: { level: 0 },
  // 键是动作标识：客户端集合决定保留哪些条目，条目内部按字段递归合并。
  exercise_rest_settings: {
    level: 0,
    mapFields: { rest_seconds: { level: 0 }, warmup_rest_seconds: { level: 0 } },
  },
  sound_enabled: { level: 0 },
  vibration_enabled: { level: 0 },
  pinned_exercise_ids: { level: 0 },
  exercise_weight_modes: { level: 0 },
  created_at: { level: 0 },
  updated_at: { level: 0 },
};

/**
 * 四类健身载荷的字段引入级别与嵌套结构（wire 字段口径）。
 *
 * 当前协议字段从首个版本起可见（级别 0）；未来新增字段先在这里登记引入级别与结构，
 * 投影按级别省略、写入未携带时保留云端值，两处判断都只读这一张表。
 */
export const FITNESS_FIELD_LEVELS: Record<FitnessEntityType, FitnessFields> = {
  fitness_template: FITNESS_TEMPLATE_FIELDS,
  fitness_plan: FITNESS_PLAN_FIELDS,
  fitness_workout: FITNESS_WORKOUT_FIELDS,
  fitness_preferences: FITNESS_PREFERENCES_FIELDS,
};

/**
 * 同步外壳维护的协议元数据：不属于可合并的业务载荷，所有能力级别都可见。
 *
 * 四类内容的权威快照结构一致，读取链路的投影必须原样保留这些字段。
 */
const FITNESS_PROTOCOL_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'fitness_space_id',
  'sync_id',
  'revision',
  'deleted_at',
]);

/**
 * 把健身载荷投影到客户端能力级别。
 *
 * 响应是白名单：只下发已登记且不高于客户端级别的字段，未登记键属于当前服务端未知的
 * 未来内容一并省略，协议元数据始终保留；数组保留稳定标识，只投影元素内部的字段。
 */
export function projectFitnessPayload(entityType: FitnessEntityType, payload: unknown, level: number): unknown {
  if (!isRecord(payload)) return payload;
  return projectFields(payload, FITNESS_FIELD_LEVELS[entityType], level, FITNESS_PROTOCOL_FIELDS);
}

/**
 * 按能力级别合并健身载荷，是四类健身内容唯一的写入合并入口。
 *
 * 标量字段采用本次提交（当前字段缺失即清空）；高于客户端级别的字段与未登记的键在客户端
 * 未携带时保留云端值。exercises/sets/custom_exercises/plan days 按稳定标识增删改，
 * run_segments 只追加，其余嵌套对象按 key 递归合并。storedPayload 缺失表示新建。
 */
export function mergeFitnessPayload(
  entityType: FitnessPayloadEntityType,
  storedPayload: Record<string, unknown> | null,
  incomingPayload: Record<string, unknown>,
  level: number,
): Record<string, unknown> {
  return mergeFields(storedPayload ?? {}, incomingPayload, FITNESS_FIELD_LEVELS[entityType], level);
}

/** 按字段级别投影一个对象层；顶层额外保留协议元数据，未登记字段对任何级别都不可见。 */
function projectFields(
  payload: Record<string, unknown>,
  fields: FitnessFields,
  level: number,
  protocolFields?: ReadonlySet<string>,
): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    const spec = fields[key];
    if (!spec) {
      if (protocolFields?.has(key)) projected[key] = value;
      continue;
    }
    if (supports(level, spec.level)) projected[key] = projectField(value, spec, level);
  }
  return projected;
}

/** 投影单个字段：数组投影元素、嵌套对象递归投影，其余值原样保留。 */
function projectField(value: unknown, spec: FitnessField, level: number): unknown {
  if (Array.isArray(value))
    return spec.items ? value.map((item) => projectFieldsOfItem(item, spec.items!, level)) : value;
  if (isRecord(value)) {
    if (spec.fields) return projectFields(value, spec.fields, level);
    if (spec.mapFields) return projectMapFields(value, spec.mapFields, level);
  }
  return value;
}

/** 数组元素只投影对象字段，非对象元素保持原值。 */
function projectFieldsOfItem(item: unknown, fields: FitnessFields, level: number): unknown {
  return isRecord(item) ? projectFields(item, fields, level) : item;
}

/** 动态键值对象保留数据键，逐个投影条目的字段。 */
function projectMapFields(
  record: Record<string, unknown>,
  fields: FitnessFields,
  level: number,
): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record))
    projected[key] = isRecord(value) ? projectFields(value, fields, level) : value;
  return projected;
}

/** 合并一个对象层：先按字段级别处理标量，再递归处理带结构的字段。 */
function mergeFields(
  stored: Record<string, unknown>,
  incoming: Record<string, unknown>,
  fields: FitnessFields,
  level: number,
): Record<string, unknown> {
  const merged = mergeScalarFields(stored, incoming, scalarLevels(fields), level);
  for (const [key, spec] of Object.entries(fields)) {
    if (!hasStructure(spec)) continue;
    // 未来字段在客户端未携带时保留云端值；当前字段缺失即清空。
    merged[key] =
      incoming[key] === undefined && !supports(level, spec.level)
        ? stored[key]
        : mergeField(stored[key], incoming[key], spec, level);
  }
  // JSONB 没有 undefined：客户端未携带的可选字段从结果中移除，等价于清空。
  for (const [key, value] of Object.entries(merged)) if (value === undefined) delete merged[key];
  return merged;
}

/** 一个对象层的标量字段引入级别；带结构的字段交给 mergeField 递归处理。 */
function scalarLevels(fields: FitnessFields): FieldLevels {
  const levels: Record<string, number> = {};
  for (const [key, spec] of Object.entries(fields)) if (!hasStructure(spec)) levels[key] = spec.level;
  return levels;
}

/** 判断字段是否需要递归合并，而不是整体采用客户端值。 */
function hasStructure(spec: FitnessField): boolean {
  return (
    spec.fields !== undefined || spec.items !== undefined || spec.mapFields !== undefined || spec.merge !== undefined
  );
}

/** 单个字段的落库值：数组按声明的标识语义合并，嵌套对象按 key 合并，其余采用客户端值。 */
function mergeField(storedValue: unknown, incomingValue: unknown, spec: FitnessField, level: number): unknown {
  if (incomingValue === undefined) return undefined;
  if (Array.isArray(incomingValue)) {
    const storedItems = Array.isArray(storedValue) ? storedValue : [];
    if (spec.merge === 'id' && spec.items && spec.id)
      return mergeIdentifiedItems(storedItems, incomingValue, spec.items, spec.id, level);
    if (spec.merge === 'append' && spec.items) return appendItems(storedItems, incomingValue, spec.items, level);
    // 未声明标识语义的数组整体采用客户端值，元素当前字段都由客户端决定。
    return incomingValue;
  }
  if (isRecord(incomingValue)) {
    if (spec.fields) return mergeFields(isRecord(storedValue) ? storedValue : {}, incomingValue, spec.fields, level);
    if (spec.mapFields)
      return mergeMapFields(isRecord(storedValue) ? storedValue : {}, incomingValue, spec.mapFields, level);
  }
  return incomingValue;
}

/** 按稳定标识合并数组：客户端缺失的标识删除，未知标识或无标识的项作为新增。 */
function mergeIdentifiedItems(
  storedItems: readonly unknown[],
  incomingItems: readonly unknown[],
  fields: FitnessFields,
  idKey: string,
  level: number,
): unknown[] {
  const storedById = new Map<string, Record<string, unknown>>();
  for (const item of storedItems) {
    if (!isRecord(item)) continue;
    const id = identityOf(item[idKey]);
    if (id !== undefined) storedById.set(id, item);
  }
  return incomingItems.map((item) => {
    if (!isRecord(item)) return item;
    const id = identityOf(item[idKey]);
    const stored = id === undefined ? undefined : storedById.get(id);
    return mergeFields(stored ?? {}, item, fields, level);
  });
}

/** 追加合并运行时段：已有位置按索引合并并保留云端未来字段，新时段追加在末尾。 */
function appendItems(
  storedItems: readonly unknown[],
  incomingItems: readonly unknown[],
  fields: FitnessFields,
  level: number,
): unknown[] {
  const merged = storedItems.map((item, index) => {
    const incoming = incomingItems[index];
    if (!isRecord(item) || !isRecord(incoming)) return incoming ?? item;
    return mergeFields(item, incoming, fields, level);
  });
  for (const item of incomingItems.slice(storedItems.length)) merged.push(item);
  return merged;
}

/** 动态键值对象由客户端集合决定条目增删，条目内部递归合并以保留云端未来字段。 */
function mergeMapFields(
  stored: Record<string, unknown>,
  incoming: Record<string, unknown>,
  fields: FitnessFields,
  level: number,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(incoming))
    merged[key] = isRecord(value) ? mergeFields(isRecord(stored[key]) ? stored[key] : {}, value, fields, level) : value;
  return merged;
}

/** 稳定标识既可能是字符串 UUID，也可能是计划日的数字下标，统一转成字符串键。 */
function identityOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
