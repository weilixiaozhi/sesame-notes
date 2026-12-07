import { webcrypto } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createImportId } from '../../lib/transfer/import-identity';
import { importedMemoPayload, parseMemoImport } from './memo-import-format';

const bookId = '1775f9e0-bc7d-4915-9d64-e6efce77d2f2';
const entryId = '28311426-261b-40cb-abed-ac0131a0b26d';
const exportId = '38311426-261b-40cb-abed-ac0131a0b26d';
const time = '2026-01-01T00:00:00.000Z';
const document = {
  format: 'sesame-memos',
  schema_version: 2,
  export_id: exportId,
  exported_at: time,
  books: [
    {
      source_book_id: bookId,
      name: '导入测试',
      type: 'normal',
      created_at: time,
      updated_at: time,
      entries: [
        {
          source_entry_id: entryId,
          source_book_id: bookId,
          book_type: 'normal',
          title: '中文记录',
          body_format: 'delta_v1',
          body: { ops: [{ insert: '文本\n' }] },
          order_key: null,
          created_at: time,
          updated_at: time,
        },
      ],
    },
  ],
};

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
});

describe('客户端格式导入', () => {
  it('拒绝目标类型错配、其他版本和不兼容来源身份', () => {
    expect(() => parseMemoImport(JSON.stringify(document), 'credentials')).toThrow('类型');
    expect(() => parseMemoImport(JSON.stringify({ ...document, schema_version: 1 }), 'normal')).toThrow('v2');
    expect(() =>
      parseMemoImport(JSON.stringify({ ...document, export_id: exportId.replace('-40cb-', '-50cb-') }), 'normal'),
    ).toThrow();
  });
  it('拒绝重复条目与不属于源本的记录', () => {
    const book = document.books[0]!;
    expect(() =>
      parseMemoImport(
        JSON.stringify({ ...document, books: [{ ...book, entries: [...book.entries, ...book.entries] }] }),
        'normal',
      ),
    ).toThrow('身份');
    expect(() =>
      parseMemoImport(
        JSON.stringify({
          ...document,
          books: [{ ...book, entries: [{ ...book.entries[0], source_book_id: exportId }] }],
        }),
        'normal',
      ),
    ).toThrow('归属');
  });
  it('接受并保留正文图片引用', () => {
    const book = document.books[0]!;
    const imageId = '9f8e7d6c-5b4a-4392-8171-60514f3e2d1c';
    const body = { ops: [{ insert: '看图\n' }, { insert: { memo_image: imageId } }, { insert: '\n' }] };
    const parsed = parseMemoImport(
      JSON.stringify({ ...document, books: [{ ...book, entries: [{ ...book.entries[0], body }] }] }),
      'normal',
    );
    expect(importedMemoPayload(parsed.books[0]!.entries[0]!).body).toEqual(body);
  });
  it('账号字段导入兼容无 ID 的旧 v2 文件，并为字段生成新 UUID', () => {
    const book = document.books[0]!;
    const credentialsDocument = {
      ...document,
      books: [
        {
          ...book,
          type: 'credentials',
          entries: [
            {
              ...book.entries[0],
              book_type: 'credentials',
              body_format: 'fields_v1',
              body: {
                fields: [
                  { label: '账号', value: 'alice' },
                  { label: '密码', value: 'secret' },
                ],
              },
              order_key: '0',
            },
          ],
        },
      ],
    };
    const parsed = parseMemoImport(JSON.stringify(credentialsDocument), 'credentials');
    const payload = importedMemoPayload(parsed.books[0]!.entries[0]!);
    const body = payload.body as { fields: Array<{ label: string; value: string; id?: string }> };
    expect(body.fields.map((field) => field.label)).toEqual(['账号', '密码']);
    expect(body.fields.every((field) => /^[0-9a-f-]{36}$/.test(field.id ?? ''))).toBe(true);
  });

  it('账号字段导入保留文件自带的 ID', () => {
    const book = document.books[0]!;
    const fieldId = '9f8e7d6c-5b4a-4392-8171-60514f3e2d1c';
    const credentialsDocument = {
      ...document,
      books: [
        {
          ...book,
          type: 'credentials',
          entries: [
            {
              ...book.entries[0],
              book_type: 'credentials',
              body_format: 'fields_v1',
              body: { fields: [{ label: '账号', value: 'alice', id: fieldId }] },
              order_key: '0',
            },
          ],
        },
      ],
    };
    const parsed = parseMemoImport(JSON.stringify(credentialsDocument), 'credentials');
    const payload = importedMemoPayload(parsed.books[0]!.entries[0]!);
    expect((payload.body as { fields: Array<{ id?: string }> }).fields[0]!.id).toBe(fieldId);
  });

  it('同来源同目标有稳定且兼容移动端v4校验的身份，目标间隔离', async () => {
    const first = await createImportId(bookId, exportId, entryId);
    expect(first).toBe(await createImportId(bookId, exportId, entryId));
    expect(first).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    expect(first).not.toBe(await createImportId(exportId, exportId, entryId));
  });
});
