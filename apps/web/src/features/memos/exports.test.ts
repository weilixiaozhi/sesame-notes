import { describe, expect, it } from 'vitest';
import { memoExportJson } from './memo-export';
import { importedMemoPayload, parseMemoImport } from './memo-import-format';
import type { MemoBook, MemoEntry } from './memo-content';
import { dayExportCsv } from '../days/day-export';
import { projectDate, type DayBook, type DayEvent } from '../days/day-dates';

const book: MemoBook = {
  id: 'book',
  name: '导出测试',
  type: 'normal',
  sync_id: 'internal-sync',
  revision: 1,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  deleted_at: null,
};
const entry: MemoEntry = {
  id: 'entry',
  memo_book_id: 'book',
  book_type: 'normal',
  sync_id: 'internal-sync',
  revision: 2,
  deleted_at: null,
  title: '标题',
  body_format: 'delta_v1',
  body: { ops: [{ insert: '粗体', attributes: { bold: true } }, { insert: '\n' }] },
  order_key: null,
  created_at: book.created_at,
  updated_at: book.updated_at,
  book_updated_at: book.updated_at,
};

/** 旧移动端交换格式解析器：只校验 body_format，正文按 insert 拼接并忽略 ops.attributes。 */
function legacyMemoText(exported: string): string {
  const document = JSON.parse(exported) as {
    books: Array<{ entries: Array<{ body_format: string; body: { ops: Array<{ insert: unknown }> } }> }>;
  };
  const imported = document.books[0]!.entries[0]!;
  if (imported.body_format !== 'delta_v1') throw new Error('旧导入方只支持 delta_v1');
  return imported.body.ops.map((op) => (typeof op.insert === 'string' ? op.insert : '')).join('');
}

describe('客户端兼容交换格式导出', () => {
  it('备忘录格式v2保留富文本，不泄漏内部同步身份', () => {
    const exported = memoExportJson(book, [entry], 'export', book.created_at);
    expect(JSON.parse(exported)).toMatchObject({
      format: 'sesame-memos',
      schema_version: 2,
      books: [{ source_book_id: book.id, entries: [{ source_entry_id: entry.id, body: entry.body }] }],
    });
    expect(exported).not.toContain('internal-sync');
    expect(exported).not.toContain('revision');
  });
  it('交换格式v2无损保留 level-1 富文本属性，旧导入方忽略属性仍可读取文字', () => {
    const time = '2026-01-01T00:00:00.000Z';
    const richBook: MemoBook = {
      id: '1775f9e0-bc7d-4915-9d64-e6efce77d2f2',
      name: '富文本导出',
      type: 'normal',
      sync_id: 'internal-sync',
      revision: 1,
      created_at: time,
      updated_at: time,
      deleted_at: null,
    };
    const body = {
      ops: [
        {
          insert: '重点',
          attributes: { italic: true, underline: true, link: 'https://example.com', color: '#ff0000', size: '18' },
        },
        { insert: '正文\n' },
      ],
    };
    const richEntry: MemoEntry = {
      id: '28311426-261b-40cb-abed-ac0131a0b26d',
      memo_book_id: richBook.id,
      book_type: 'normal',
      sync_id: 'internal-sync',
      revision: 2,
      deleted_at: null,
      title: '富文本',
      body_format: 'delta_v1',
      body,
      order_key: null,
      created_at: time,
      updated_at: time,
      book_updated_at: time,
    };
    const exported = memoExportJson(richBook, [richEntry], '38311426-261b-40cb-abed-ac0131a0b26d', time);
    // 导出文件原样保留 level-1 属性，新导入方按 v2 契约解析后无损写回。
    expect(JSON.parse(exported).books[0].entries[0].body).toEqual(body);
    const parsed = parseMemoImport(exported, 'normal');
    expect(importedMemoPayload(parsed.books[0]!.entries[0]!).body).toEqual(body);
    // 旧移动端只校验 body_format 并拼接 insert 文字、忽略 attributes，未知属性不会阻断导入。
    expect(legacyMemoText(exported)).toBe('重点正文\n');
  });
  it('拒绝跨本内容，并排除已删除记录', () => {
    expect(() => memoExportJson(book, [{ ...entry, memo_book_id: 'other' }], 'export', book.created_at)).toThrow();
    expect(
      JSON.parse(memoExportJson(book, [{ ...entry, deleted_at: book.updated_at }], 'export', book.created_at)).books[0]
        .entries,
    ).toEqual([]);
  });
  it('交换格式保留正文图片引用，不静默删除图片 op', () => {
    const imageId = '9f8e7d6c-5b4a-4392-8171-60514f3e2d1c';
    const withImage = {
      ...entry,
      body: { ops: [{ insert: '看图\n' }, { insert: { memo_image: imageId } }, { insert: '\n' }] },
    };
    const exported = JSON.parse(memoExportJson(book, [withImage], 'export', book.created_at));
    expect(exported.books[0].entries[0].body).toEqual(withImage.body);
  });
  it('账号字段导出 v2 时去掉字段 ID，旧客户端仍可直接导入', () => {
    const fieldId = '9f8e7d6c-5b4a-4392-8171-60514f3e2d1c';
    const credentialsBook: MemoBook = { ...book, type: 'credentials' };
    const card: MemoEntry = {
      ...entry,
      book_type: 'credentials',
      body_format: 'fields_v1',
      body: {
        fields: [
          { label: '账号', value: 'alice', id: fieldId },
          { label: '密码', value: 'secret' },
        ],
      },
      order_key: '0',
    };
    const exported = JSON.parse(memoExportJson(credentialsBook, [card], 'export', book.created_at));
    expect(exported.schema_version).toBe(2);
    expect(exported.books[0].entries[0].body).toEqual({
      fields: [
        { label: '账号', value: 'alice' },
        { label: '密码', value: 'secret' },
      ],
    });
    expect(JSON.stringify(exported)).not.toContain(fieldId);
  });
  it('日子CSV保留农历而非把原始日期换成公历', () => {
    const dayBook: DayBook = {
      id: book.id,
      name: book.name,
      sync_id: book.sync_id,
      revision: book.revision,
      created_at: book.created_at,
      updated_at: book.updated_at,
      deleted_at: null,
    };
    const event: DayEvent = {
      ...dayBook,
      id: 'day',
      day_book_id: book.id,
      name: '带逗号,和"引号"',
      category: 'anniversary',
      repeat_type: 'yearly',
      statistic_type: 'day',
      countdown_mode: null,
      interval_days: null,
      start: null,
      end: null,
      event: projectDate({
        calendar_type: 'lunar',
        original_year: 2026,
        original_month: 1,
        original_day: 1,
        is_leap_month: false,
        solar_date: '',
      }),
    };
    const csv = dayExportCsv(dayBook, [event]);
    expect(csv.startsWith('\uFEFFname,category,')).toBe(true);
    expect(csv).toContain('2026-01-01,lunar,false');
    expect(csv).toContain('"带逗号,和""引号"""');
  });
});
