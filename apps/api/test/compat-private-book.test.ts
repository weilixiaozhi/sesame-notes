import { describe, expect, it } from 'vitest';

import { projectPrivateBookPayload } from '../src/shared/compat/private-book.js';
import { projectSyncPayload } from '../src/shared/compat/project.js';

const id = '3f2a6c58-9d4e-4a1b-8c2d-5e6f7a8b9c0d';
const syncId = '0b5c7e2a-5f4d-4c3b-9a21-8e7f6d5c4b3a';
const timestamp = '2026-01-01T00:00:00.000Z';

/** 当前协议快照 + 一个未登记的未来字段；投影必须只保留已登记字段。 */
const payload = {
  id,
  name: '笔记',
  type: 'normal',
  sync_id: syncId,
  revision: 1,
  created_at: timestamp,
  updated_at: timestamp,
  deleted_at: null,
  future_label: '云端未来字段',
};

describe('私有本能力投影', () => {
  it('只输出已登记字段，未来字段对所有当前级别省略', () => {
    for (const level of [0, 1]) {
      const projected = projectPrivateBookPayload('memo_book', payload, level);
      expect(projected).toEqual({
        id,
        name: '笔记',
        type: 'normal',
        sync_id: syncId,
        revision: 1,
        created_at: timestamp,
        updated_at: timestamp,
        deleted_at: null,
      });
      expect(projected).not.toHaveProperty('future_label');
    }
  });

  it('同步事件载荷和读取快照使用同一投影', () => {
    for (const entityType of ['memo_book', 'fitness_space'] as const) {
      const source = entityType === 'memo_book' ? payload : { ...payload, type: undefined };
      const projected = projectSyncPayload(entityType, source, 0) as Record<string, unknown>;
      expect(projected).not.toHaveProperty('future_label');
      expect(projected.name).toBe('笔记');
    }
  });
});
