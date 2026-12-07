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
 * 按位置与名称匹配。两种路径都保留云端未知的未来键，incoming 未覆盖的字段删除，
 * 新字段沿用客户端 ID 或生成稳定 ID。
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
  const storedFieldsById = new Map<string, CredentialField>();
  storedFields.forEach((field, index) => {
    // 旧行没有持久化 ID，按快照的派生规则补出后仍能和客户端回传的 ID 对上。
    const id = typeof field.id === 'string' ? field.id : memoFieldId(entryId, index);
    if (!storedFieldsById.has(id)) storedFieldsById.set(id, field);
  });
  // 先收集客户端显式给出的 ID，生成缺失 ID 时避开它们，避免同一张卡片出现重复标识。
  const usedIds = new Set(incomingFields.flatMap((field) => (typeof field.id === 'string' ? [field.id] : [])));
  return incomingFields.map((field, index) => {
    const id = typeof field.id === 'string' ? field.id : nextStableFieldId(entryId, index, usedIds);
    if (!id) return { ...field };
    const stored = storedFieldsById.get(id);
    // 云端记录独有的未来键随 stored 展开保留，当前字段由客户端决定。
    return stored ? { ...stored, ...field, id } : { ...field, id };
  });
}

/** 旧客户端没有字段 ID，按位置和名称识别同一字段，并沿用云端已持久化的稳定 ID。 */
function mergeByPosition(
  storedFields: readonly CredentialField[],
  incomingFields: readonly CredentialField[],
  entryId: string,
): CredentialField[] {
  const storedByPosition = new Map<string, CredentialField>();
  storedFields.forEach((field, index) => {
    if (typeof field.label === 'string') storedByPosition.set(fieldPositionKey(index, field.label), field);
  });
  // 先确定匹配到的云端字段 ID，再为新增字段补 ID，避免同一个 ID 出现在两个字段上。
  const matched = incomingFields.map((field, index) =>
    typeof field.label === 'string' ? storedByPosition.get(fieldPositionKey(index, field.label)) : undefined,
  );
  const usedIds = new Set(
    matched.flatMap((stored, index) => {
      if (!stored) return [];
      return [typeof stored.id === 'string' ? stored.id : memoFieldId(entryId, index)];
    }),
  );
  return incomingFields.map((field, index) => {
    const stored = matched[index];
    if (stored) return { ...stored, ...field };
    const id = nextStableFieldId(entryId, index, usedIds);
    return id ? { ...field, id } : { ...field };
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

/** 为投影结果中缺失 ID 的旧字段补派生 ID；ID 已被其他字段占用时保持缺失，避免重复标识。 */
function assignStableFieldIds(fields: unknown[], entryId: string | null, level: number): void {
  if (entryId === null || !supports(level, FIELD_ID_LEVEL)) return;
  const usedIds = new Set<string>();
  for (const field of fields) {
    if (isRecord(field) && typeof field.id === 'string') usedIds.add(field.id);
  }
  fields.forEach((field, index) => {
    if (!isRecord(field) || typeof field.id === 'string') return;
    const id = nextStableFieldId(entryId, index, usedIds);
    if (id) field.id = id;
  });
}

/** 生成并登记当前位置的稳定 ID；派生值已被占用时返回 null，由调用方决定如何保留字段。 */
function nextStableFieldId(entryId: string, index: number, usedIds: Set<string>): string | null {
  const id = memoFieldId(entryId, index);
  if (usedIds.has(id)) return null;
  usedIds.add(id);
  return id;
}

/** 按卡片 ID 与字段位置派生稳定 ID；客户端已提供字段 ID 时不会调用这里。 */
function memoFieldId(entryId: string, index: number): string {
  return uuidV5(entryId, `${MEMO_FIELD_ID_PREFIX}${index}`);
}

function fieldPositionKey(index: number, label: string): string {
  return `${index}\u0000${label}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
