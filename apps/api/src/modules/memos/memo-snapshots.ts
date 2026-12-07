import type { MemoBook, MemoEntry } from '@prisma/client';

import { CURRENT_CLIENT_LEVEL } from '../../shared/compat/client-level.js';
import { projectMemoPayload } from '../../shared/compat/memo.js';
import { projectPrivateBookPayload } from '../../shared/compat/private-book.js';
import { privateBookSnapshot } from '../private-books/index.js';

/** 备忘录本在公共私有本快照上追加本类型，并按客户端级别投影未来字段。 */
export const memoBookSnapshot = (book: MemoBook, level = CURRENT_CLIENT_LEVEL) =>
  projectPrivateBookPayload('memo_book', privateBookSnapshot(book, { type: book.type }), level);

/**
 * 将正文、内容时间与父本时间线转换为增量和完整快照共用的协议字段。
 *
 * 返回前按客户端能力级别投影正文：旧客户端不会收到发布后才引入的属性和账号字段 ID。
 */
export function memoEntrySnapshot(entry: MemoEntry, book: MemoBook, level: number) {
  try {
    if (typeof entry.title !== 'string') throw new Error('备忘录标题存储格式无效');
    const snapshot = {
      id: entry.id,
      memo_book_id: entry.memoBookId,
      book_type: entry.bookType,
      title: entry.title,
      body_format: entry.bodyFormat,
      body: entry.body,
      order_key: entry.orderKey?.toString() ?? null,
      sync_id: book.syncId,
      revision: entry.revision,
      created_at: entry.createdAt.toISOString(),
      updated_at: entry.updatedAt.toISOString(),
      deleted_at: entry.deletedAt?.toISOString() ?? null,
      book_updated_at: book.updatedAt.toISOString(),
    };
    return projectMemoPayload('memo_entry', snapshot, level) as typeof snapshot;
  } catch (cause) {
    throw new Error('备忘录快照读取失败', { cause });
  }
}
