import { preparePrivateBookWrite, privateBookConflictOutcome } from '../private-books/index.js';
import { Prisma, type MemoBook, type MemoEntry } from '@prisma/client';
import { ApiError } from '../../shared/errors.js';
import { CURRENT_CLIENT_LEVEL } from '../../shared/compat/client-level.js';
import { supports } from '../../shared/compat/levels.js';
import { MEMO_NORMAL_ORDER_KEY_LEVEL, mergeMemoBody } from '../../shared/compat/memo.js';
import { mergeScalarFields, type FieldLevels } from '../../shared/compat/merge.js';
import { identifySyncMutation, hasSyncRevisionConflict } from '../../shared/sync-mutation.js';
import type { SyncTransaction } from '../../shared/sync-transaction.js';
import { createChange } from '../sync-events/index.js';
import type { SyncMutationEnvelope as PushChange, PushOutcome } from '../../shared/sync-mutation.js';
import { memoTimestamp, validateMemoEntry } from './memo-rules.js';
import type { MemoEntryPayload } from './memo-schemas.js';
import { memoBookSnapshot, memoEntrySnapshot } from './memo-snapshots.js';

/** 私有父子写入、CAS 和幂等均在统一提交锁的同一事务中执行。 */
export async function applyMemoChange(
  tx: SyncTransaction,
  auth: { userId: string; deviceId: string },
  change: PushChange,
  retentionMinCursor: bigint,
  clientLevel: number,
): Promise<PushOutcome> {
  try {
    const bookId = change.memo_book_id;
    if (
      !bookId ||
      change.ledger_id !== null ||
      change.fitness_space_id != null ||
      change.day_book_id != null ||
      (change.entity_type === 'memo_book' && change.entity_id !== bookId)
    )
      throw new ApiError(400, 'INVALID_MEMO_SCOPE', '备忘录所属本无效');
    if (Buffer.byteLength(JSON.stringify(change), 'utf8') > 768 * 1024)
      throw new ApiError(400, 'MEMO_SYNC_BUDGET', '备忘录超过单条同步预算，请保留本机内容');
    const { requestHash, duplicate } = await identifySyncMutation(tx, auth, change);
    if (duplicate) {
      const original = duplicate.payload as { revision: number; sync_id: string };
      return {
        mutation_id: change.mutation_id,
        entity_id: change.entity_id,
        status: 'ignored',
        change_id: duplicate.changeId.toString(),
        revision: original.revision,
        sync_id: original.sync_id,
      };
    }
    let book = await tx.memoBook.findUnique({ where: { id: bookId } });
    if (book && book.ownerId !== auth.userId) throw new ApiError(409, 'ENTITY_SCOPE_CONFLICT', '备忘录本标识不可用');
    if (book && book.syncId !== change.sync_id) throw new ApiError(412, 'SYNC_ID_MISMATCH', '备忘录本同步身份已变化');
    const current =
      change.entity_type === 'memo_book' ? book : await tx.memoEntry.findUnique({ where: { id: change.entity_id } });
    if (current && 'memoBookId' in current && current.memoBookId !== bookId)
      throw new ApiError(409, 'ENTITY_SCOPE_CONFLICT', '内容标识不可用于此本');
    if (hasSyncRevisionConflict(change, current))
      return privateBookConflictOutcome(change, current, (row) =>
        'memoBookId' in row
          ? memoEntrySnapshot(row as MemoEntry, book!, clientLevel)
          : memoBookSnapshot(row as MemoBook, clientLevel),
      );
    const now = new Date();
    let saved: MemoBook | MemoEntry;
    if (change.entity_type === 'memo_book') {
      if (
        change.action === 'upsert' &&
        (!['normal', 'credentials'].includes(change.payload.type as string) ||
          (book && book.type !== change.payload.type))
      )
        throw new ApiError(400, 'INVALID_MEMO_BOOK', '备忘录本类型不可修改');
      const { restoring, data } = await preparePrivateBookWrite(
        tx,
        { memoBookId: bookId },
        book,
        change,
        retentionMinCursor,
        ['type'],
      );
      if (restoring) await tx.memoEntry.deleteMany({ where: { memoBookId: bookId } });
      if (change.action === 'delete')
        await tx.memoEntry.updateMany({
          where: { memoBookId: bookId, deletedAt: null },
          data: { deletedAt: data.updatedAt, updatedAt: data.updatedAt, revision: { increment: 1 } },
        });
      saved = book
        ? await tx.memoBook.update({ where: { id: bookId }, data })
        : await tx.memoBook.create({
            data: { ...data, id: bookId, ownerId: auth.userId, type: change.payload.type as string },
          });
      book = saved;
    } else {
      if (!book || book.deletedAt) throw new ApiError(404, 'MEMO_BOOK_NOT_FOUND', '备忘录本不存在或已删除');
      if (change.action === 'delete')
        saved = await tx.memoEntry.update({
          where: { id: change.entity_id },
          data: { deletedAt: now, updatedAt: now, revision: { increment: 1 } },
        });
      else {
        const payload = validateMemoEntry(change.payload);
        const createdAt = memoTimestamp(payload.created_at);
        const updatedAt = memoTimestamp(payload.updated_at);
        if (payload.book_type !== book.type) throw new ApiError(400, 'MEMO_TYPE_MISMATCH', '内容类型与本子不一致');
        const existing = current as MemoEntry | null;
        if (existing && existing.createdAt.getTime() !== createdAt.getTime())
          throw new ApiError(400, 'MEMO_IDENTITY_IMMUTABLE', '创建时间不可修改');
        const merged = mergeMemoEntry(existing, payload, clientLevel, change.entity_id);
        const data = {
          title: merged.title,
          bodyFormat: merged.body_format,
          // 合并后的正文只含 JSON 值；null 用 Prisma.DbNull 表达数据库空值。
          body: merged.body === null ? Prisma.DbNull : (merged.body as Prisma.InputJsonValue),
          // 卡片顺序与正文共用同一 CAS 版本，成功后通过完整快照同步给其他设备。
          orderKey: merged.order_key === null ? null : BigInt(merged.order_key),
          updatedAt,
        };
        saved = existing
          ? await tx.memoEntry.update({
              where: { id: change.entity_id },
              data: { ...data, revision: { increment: 1 } },
            })
          : await tx.memoEntry.create({
              data: { ...data, id: change.entity_id, memoBookId: bookId, bookType: book.type, createdAt },
            });
      }
      // 子变更只触及聚合内容时间，不递增父本改名/删除使用的 CAS 版本。
      book = await tx.memoBook.update({
        where: { id: bookId },
        data: { updatedAt: new Date(Math.max(book.updatedAt.getTime(), saved.updatedAt.getTime())) },
      });
    }
    // 事件载荷保存当前级别的权威快照；读取链路再按每个客户端级别投影。
    const snapshot =
      'memoBookId' in saved ? memoEntrySnapshot(saved, book, CURRENT_CLIENT_LEVEL) : memoBookSnapshot(saved);
    const changeId = await createChange(
      tx,
      auth,
      null,
      change.entity_type,
      change.entity_id,
      change.action,
      snapshot,
      now,
      null,
      change.mutation_id,
      requestHash,
      null,
      bookId,
    );
    return {
      mutation_id: change.mutation_id,
      entity_id: change.entity_id,
      status: 'accepted',
      change_id: changeId.toString(),
      revision: saved.revision,
      sync_id: book.syncId,
    };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    // Prisma 错误可能含敏感字段，只将安全分类穿过同步日志边界。
    throw new ApiError(500, 'MEMO_WRITE_FAILED', '备忘录同步写入失败');
  }
}

/**
 * 备忘录标量字段的引入级别；未来字段登记到这里，旧客户端缺失时保留云端值。
 *
 * 顺序键登记为级别 0：账号密码卡片从首个协议版本起就按顺序键排序，旧客户端拖动卡片
 * 必须继续生效。普通笔记的顺序键是级别 2 才引入的独立能力，按本类型在合并函数里单独
 * 处理，不能把整张表的 order_key 统一提升到级别 2。
 */
const MEMO_ENTRY_FIELD_LEVELS: FieldLevels = { title: 0, body_format: 0, body: 0, order_key: 0 };

/** 可合并并写入数据库的备忘录字段；正文在标量合并后单独做领域合并。 */
type MemoEntryWrite = {
  title: string;
  body_format: MemoEntryPayload['body_format'];
  body: unknown;
  order_key: string | null;
};

/**
 * 合并后的写入数据，是备忘录正文唯一的写入路径。
 *
 * 标量字段按引入级别合并；正文按字符级差异或字段 ID 合并，旧客户端整篇覆盖也会保留
 * 云端更高级别的内容。缺少云端记录时客户端内容就是唯一来源，不创建副本。
 *
 * 普通笔记的顺序键在旧客户端上不可见：其载荷里的 order_key 只是协议必填的 null 占位，
 * 合并时保留云端已有顺序（含 NULL），避免旧客户端编辑标题或正文时清空手动排序；
 * 达到引入级别的客户端按提交的显式值写入，也允许显式置空。
 */
function mergeMemoEntry(
  existing: MemoEntry | null,
  payload: MemoEntryPayload,
  level: number,
  entryId: string,
): MemoEntryWrite {
  const scalars = mergeScalarFields<Record<string, unknown>, MemoEntryWrite>(
    existing
      ? {
          title: existing.title,
          body_format: existing.bodyFormat,
          body: existing.body,
          order_key: existing.orderKey?.toString() ?? null,
        }
      : {},
    {
      title: payload.title,
      body_format: payload.body_format,
      body: payload.body,
      order_key: payload.order_key,
    },
    MEMO_ENTRY_FIELD_LEVELS,
    level,
  );
  if (payload.book_type === 'normal' && !supports(level, MEMO_NORMAL_ORDER_KEY_LEVEL))
    scalars.order_key = existing?.orderKey?.toString() ?? null;
  return { ...scalars, body: mergeMemoBody(existing?.body ?? null, scalars.body, level, entryId) };
}
