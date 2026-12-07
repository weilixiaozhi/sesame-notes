import { supports } from './levels.js';
import { mergeScalarFields, type FieldLevels } from './merge.js';

/** 日子实体类型：本与记录共用同一领域投影模块。 */
export type DayEntityType = 'day_book' | 'day_event';

/**
 * 日子载荷字段引入级别（wire 字段口径）。
 *
 * 当前协议的字段从首个版本起可见；未来新增的列先按引入级别登记到这里，投影按级别省略，
 * 写入在客户端未携带时保留云端值。event/start/end 是整组日期端点，只按这一层的键合并，
 * 不拆分内部的历法字段。
 */
export const DAY_FIELD_LEVELS: FieldLevels = {
  name: 0,
  created_at: 0,
  category: 0,
  countdown_mode: 0,
  interval_days: 0,
  repeat_type: 0,
  statistic_type: 0,
  event: 0,
  start: 0,
  end: 0,
};

/**
 * 协议元数据字段：由同步外壳维护，不属于可合并的业务载荷，所有能力级别都可见。
 *
 * 按实体区分，避免把另一实体专属的元数据误当成业务字段保留。
 */
const DAY_PROTOCOL_FIELDS: Readonly<Record<DayEntityType, ReadonlySet<string>>> = {
  day_book: new Set(['id', 'sync_id', 'revision', 'updated_at', 'deleted_at']),
  day_event: new Set(['id', 'sync_id', 'revision', 'updated_at', 'deleted_at', 'day_book_id']),
};

/**
 * 把日子载荷投影到客户端能力级别。
 *
 * 响应是白名单：只下发当前级别能理解的已登记业务字段与协议元数据；未登记字段属于当前
 * 服务端未知的未来内容，读取时同样省略，旧客户端不会收到无法解析的键。
 */
export function projectDayPayload(entityType: DayEntityType, payload: unknown, level: number): unknown {
  if (!isRecord(payload)) return payload;
  const protocolFields = DAY_PROTOCOL_FIELDS[entityType];
  const projected: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(payload)) {
    const introducedAt = DAY_FIELD_LEVELS[field];
    // 已登记业务字段按引入级别过滤；协议元数据始终保留；其余未知字段属于未来内容。
    if (introducedAt === undefined ? protocolFields.has(field) : supports(level, introducedAt))
      projected[field] = value;
  }
  return projected;
}

/**
 * 按能力级别合并日子载荷，是日子写入的唯一合并入口。
 *
 * 当前字段（含日期端点整组）完全采用本次提交语义，缺失即清空；高于客户端级别的未来字段
 * 在客户端未携带时保留云端值，未登记的键也保留云端值，避免旧客户端覆盖未知内容。
 * storedPayload 为当前实体快照，缺失表示新建，客户端载荷就是唯一来源。
 */
export function mergeDayPayload<TIncoming extends Record<string, unknown>>(
  storedPayload: Record<string, unknown> | null,
  incomingPayload: TIncoming,
  level: number,
): TIncoming & Partial<Record<string, unknown>> {
  return mergeScalarFields(storedPayload ?? {}, incomingPayload, DAY_FIELD_LEVELS, level);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
