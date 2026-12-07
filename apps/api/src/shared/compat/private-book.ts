import { supports } from './levels.js';

/** 私有本（备忘录本 / 健身空间）当前协议字段；未来字段在此登记。 */
export type PrivateBookEntityType = 'memo_book' | 'fitness_space';

const PRIVATE_BOOK_FIELD_LEVELS: Record<PrivateBookEntityType, Readonly<Record<string, number>>> = {
  memo_book: {
    id: 0,
    name: 0,
    type: 0,
    sync_id: 0,
    revision: 0,
    created_at: 0,
    updated_at: 0,
    deleted_at: 0,
  },
  fitness_space: {
    id: 0,
    name: 0,
    sync_id: 0,
    revision: 0,
    created_at: 0,
    updated_at: 0,
    deleted_at: 0,
  },
};

/**
 * 按客户端级别投影私有本快照。
 *
 * 只输出已登记且客户端能理解的字段；未来新增字段未登记前不会泄漏给任何级别客户端。
 */
export function projectPrivateBookPayload<T extends Record<string, unknown>>(
  entityType: PrivateBookEntityType,
  payload: T,
  level: number,
): T {
  // 事件载荷在协议上恒为对象；非对象输入原样返回，避免把损坏数据伪装成空快照。
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const fieldLevels = PRIVATE_BOOK_FIELD_LEVELS[entityType];
  return Object.fromEntries(
    Object.entries(payload).filter(([key]) => {
      const introducedAt = fieldLevels[key];
      return introducedAt !== undefined && supports(level, introducedAt);
    }),
  ) as T;
}
