import { supports } from './levels.js';
import { uuidV5 } from '../uuid.js';

/** 字段 ID 的引入级别：旧客户端读写账户字段时都不携带 ID。 */
const FIELD_ID_LEVEL = 1;
/** 账号字段在协议中的引入级别；表外键属于当前服务端未知的未来内容。 */
const CREDENTIAL_FIELD_LEVELS: Readonly<Record<string, number>> = { label: 0, value: 0, id: FIELD_ID_LEVEL };

/** 字段稳定 ID 的命名空间前缀：同一卡片同一位置在任何设备上都能得到同一个标识。 */
const MEMO_FIELD_ID_PREFIX = 'memo-field:';

type CredentialField = Record<string, unknown>;

/**
 * 投影备忘录条目载荷中的账号字段正文。
 *
 * 旧客户端不认识字段 ID，投影时省略；达到字段 ID 引入级别的客户端还会为旧字段补上
 * 由条目 ID 与位置派生的稳定 ID，避免每次读取产生不同标识。
 */
export function projectCredentialsPayload(payload: unknown, level: number): unknown {
  if (!isRecord(payload) || !isRecord(payload.body)) return payload;
  const body = payload.body;
  if (!Array.isArray(body.fields)) return payload;
  const entryId = typeof payload.id === 'string' ? payload.id : null;
  const fields = body.fields.map((field, index) => projectCredentialField(field, index, level));
  assignStableFieldIds(fields, entryId, level);
  return { ...payload, body: { ...body, fields } };
}

/**
 * 按字段引入级别合并账号字段。
 *
 * 级别 1 起以稳定 ID 匹配，旧行缺失 ID 时按快照同一派生规则补出；旧客户端没有字段 ID，
 * 优先按唯一字段名匹配，字段名重复或缺失时退回位置匹配。两种路径都保留云端未知的未来键，
 * incoming 未覆盖的字段删除，新字段沿用客户端 ID 或派生稳定 ID，合并结果 ID 唯一。
 */
export function mergeCredentialsFields(
  storedFields: readonly CredentialField[],
  incomingFields: readonly CredentialField[],
  level: number,
  entryId: string,
): CredentialField[] {
  if (supports(level, FIELD_ID_LEVEL)) return mergeByIdentity(storedFields, incomingFields, entryId);
  return mergeByPosition(storedFields, incomingFields, entryId);
}

/** 客户端能理解字段 ID 时按 ID 合并：未匹配的视为新增，缺失的字段删除。 */
function mergeByIdentity(
  storedFields: readonly CredentialField[],
  incomingFields: readonly CredentialField[],
  entryId: string,
): CredentialField[] {
  // 旧行没有持久化 ID 时按投影的派生规则补出，仍能和客户端回传的 ID 对上。
  const storedIds = stableFieldIds(storedFields, entryId);
  const storedFieldsById = new Map(storedIds.map((id, index) => [id, storedFields[index]!]));
  // 客户端回传的 ID 按同一规则规整：显式 ID 保留，缺失或重复时得到唯一 ID。
  const incomingIds = stableFieldIds(incomingFields, entryId);
  return incomingFields.map((field, index) => {
    const id = incomingIds[index]!;
    const stored = storedFieldsById.get(id);
    // 云端记录独有的未来键随 stored 展开保留，当前字段由客户端决定。
    return stored ? { ...stored, ...field, id } : { ...field, id };
  });
}

/**
 * 旧客户端没有字段 ID，按字段名与位置识别同一字段，并沿用云端已持久化的稳定 ID。
 *
 * 字段名在云端唯一时优先按名称匹配，客户端拖动排序或在中间插入字段都不会让已持久化 ID
 * 在字段之间互换；字段名重复或缺失时退回位置匹配，且位置上的字段名必须一致。每条云端
 * 字段最多被消费一次：未匹配的云端字段视为删除，未匹配的客户端字段视为新增并派生稳定 ID。
 */
function mergeByPosition(
  storedFields: readonly CredentialField[],
  incomingFields: readonly CredentialField[],
  entryId: string,
): CredentialField[] {
  const storedIds = stableFieldIds(storedFields, entryId);
  // 字段名在云端唯一时记录其位置；重复字段名标记为不可按名称定位。
  const uniqueLabelPositions = new Map<string, number>();
  storedFields.forEach((field, index) => {
    if (typeof field.label !== 'string') return;
    uniqueLabelPositions.set(field.label, uniqueLabelPositions.has(field.label) ? -1 : index);
  });
  // 每条云端字段只能被一条 incoming 消费，避免同一个 ID 被两行同时沿用。
  const consumed = new Set<number>();
  const matchedStored: Array<number | undefined> = [];
  // 第一轮：唯一字段名匹配，重排或中间插入后身份仍跟随字段名。
  incomingFields.forEach((field, index) => {
    if (typeof field.label !== 'string') return;
    const storedIndex = uniqueLabelPositions.get(field.label);
    if (storedIndex === undefined || storedIndex < 0 || consumed.has(storedIndex)) return;
    consumed.add(storedIndex);
    matchedStored[index] = storedIndex;
  });
  // 第二轮：重复或缺失字段名按位置匹配，位置上的字段名一致才沿用云端身份。
  incomingFields.forEach((field, index) => {
    if (matchedStored[index] !== undefined) return;
    const stored = storedFields[index];
    if (stored === undefined || consumed.has(index) || stored.label !== field.label) return;
    consumed.add(index);
    matchedStored[index] = index;
  });
  // 先登记所有被匹配字段的 ID，新增字段派生时不得复用它们。
  const usedIds = new Set<string>();
  for (const storedIndex of matchedStored) {
    if (storedIndex !== undefined) usedIds.add(storedIds[storedIndex]!);
  }
  return incomingFields.map((field, index) => {
    const storedIndex = matchedStored[index];
    // 未匹配的客户端字段是新增字段：云端没有未来字段可保留，按位置派生唯一 ID。
    if (storedIndex === undefined) return { ...field, id: takeStableFieldId(entryId, index, usedIds) };
    // 已匹配字段保留云端未来键，客户端能理解的字段以本次提交为准，ID 沿用云端身份。
    return { ...storedFields[storedIndex]!, ...field, id: storedIds[storedIndex]! };
  });
}

/** 单个字段投影：只保留当前级别能理解的键，缺失 ID 的补稳定 ID 在整组上统一处理。 */
function projectCredentialField(field: unknown, index: number, level: number): unknown {
  if (!isRecord(field)) return field;
  const projected: CredentialField = {};
  for (const [key, value] of Object.entries(field)) {
    const introducedAt = CREDENTIAL_FIELD_LEVELS[key];
    // 表外键与更高级别键对当前客户端都不可见，投影时省略。
    if (introducedAt !== undefined && supports(level, introducedAt)) projected[key] = value;
  }
  return projected;
}

/** 投影结果按合并同一规则写出字段 ID：显式 ID 保留，缺失或重复时派生唯一值。 */
function assignStableFieldIds(fields: unknown[], entryId: string | null, level: number): void {
  if (entryId === null || !supports(level, FIELD_ID_LEVEL)) return;
  // 非对象项原样下发、不参与字段合并；过滤后的下标与合并读取字段时的下标一致。
  const records = fields.filter(isRecord);
  const ids = stableFieldIds(records, entryId);
  records.forEach((field, index) => {
    field.id = ids[index]!;
  });
}

/**
 * 为每行计算唯一字段 ID：显式且未重复的 ID 原样保留，缺失或重复时按位置派生并向后探测。
 *
 * 投影与合并共用这一规则，同一存储状态重复计算得到相同结果。
 */
function stableFieldIds(fields: readonly CredentialField[], entryId: string): string[] {
  const usedIds = new Set<string>();
  // 第一轮保留全部显式 ID，派生 ID 不能抢占后续行已经携带的身份。
  const ids: Array<string | undefined> = fields.map((field) => {
    if (typeof field.id !== 'string' || usedIds.has(field.id)) return undefined;
    usedIds.add(field.id);
    return field.id;
  });
  // 第二轮为缺失或重复的行按位置派生，探测时避开所有已占用 ID。
  return ids.map((id, index) => id ?? takeStableFieldId(entryId, index, usedIds));
}

/** 从 index 开始向后探测空闲的派生 ID 并登记，保证每个字段都拿到唯一 ID。 */
function takeStableFieldId(entryId: string, index: number, usedIds: Set<string>): string {
  let probe = index;
  let id = memoFieldId(entryId, probe);
  while (usedIds.has(id)) {
    probe += 1;
    id = memoFieldId(entryId, probe);
  }
  usedIds.add(id);
  return id;
}

/** 按卡片 ID 与字段位置派生稳定 ID；客户端已提供字段 ID 时不会调用这里。 */
function memoFieldId(entryId: string, index: number): string {
  return uuidV5(entryId, `${MEMO_FIELD_ID_PREFIX}${index}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
