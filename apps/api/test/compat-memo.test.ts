import { describe, expect, it } from 'vitest';

import { projectSyncPayload } from '../src/shared/compat/project.js';
import { mergeCredentialsFields, projectCredentialsPayload } from '../src/shared/compat/credentials.js';
import { mergeMemoBody } from '../src/shared/compat/memo.js';
import { uuidV5 } from '../src/shared/uuid.js';
import { validateMemoDelta, validateMemoFields } from '../src/modules/memos/testing.js';

const entryId = '3f2a6c58-9d4e-4a1b-8c2d-5e6f7a8b9c0d';
const existingFieldId = '9f8e7d6c-5b4a-4392-8171-60514f3e2d1c';
const imageId = '1a2b3c4d-5e6f-4a70-8b91-c2d3e4f5a6b7';
const timestamp = '2026-01-01T00:00:00.000Z';

/** 按位置派生的字段稳定 ID，与快照和合并共用同一算法。 */
const derivedFieldId = (index: number) => uuidV5(entryId, `memo-field:${index}`);

const credentialsPayload = (fields: unknown[]) => ({
  id: entryId,
  book_type: 'credentials',
  title: '账号',
  body_format: 'fields_v1',
  body: { fields },
  order_key: '1',
  created_at: timestamp,
  updated_at: timestamp,
});

const notePayload = (ops: unknown[]) => ({
  id: entryId,
  book_type: 'normal',
  title: '笔记',
  body_format: 'delta_v1',
  body: { ops },
  order_key: null,
  created_at: timestamp,
  updated_at: timestamp,
});

describe('备忘录载荷按能力级别投影', () => {
  it('级别 0 省略当前发布才引入的行内与段落属性，级别 1 原样返回', () => {
    const body = {
      ops: [
        {
          insert: '文字',
          attributes: {
            bold: true,
            italic: true,
            underline: true,
            strike: true,
            code: true,
            link: 'https://example.com/a',
            color: '#d93025',
            background: '#fff59d',
            size: '16',
          },
        },
        { insert: '\n', attributes: { header: 1, align: 'center' } },
        { insert: '\n', attributes: { indent: 2, blockquote: true } },
        { insert: '\n', attributes: { list: 'bullet', 'code-block': true } },
      ],
    };
    const payload = notePayload(body.ops);
    expect(projectSyncPayload('memo_entry', payload, 1)).toEqual(payload);
    const projected = projectSyncPayload('memo_entry', payload, 0) as {
      body: { ops: Array<{ insert: unknown; attributes?: Record<string, unknown> }> };
    };
    expect(projected.body.ops).toEqual([
      { insert: '文字', attributes: { bold: true } },
      { insert: '\n', attributes: { header: 1 } },
      { insert: '\n', attributes: { indent: 2 } },
      { insert: '\n', attributes: { list: 'bullet' } },
    ]);
    // 投影结果必须仍能通过旧客户端对应的正文校验。
    expect(() => validateMemoDelta(projected.body)).not.toThrow();
  });

  it('投影保持图片操作的位置和值不变', () => {
    const ops = [
      { insert: '看图\n' },
      { insert: { memo_image: imageId } },
      { insert: '\n', attributes: { align: 'right' } },
    ];
    const projected = projectSyncPayload('memo_entry', notePayload(ops), 0) as { body: { ops: unknown[] } };
    expect(projected.body.ops).toEqual([{ insert: '看图\n' }, { insert: { memo_image: imageId } }, { insert: '\n' }]);
  });

  it('级别 0 省略账号字段 ID，级别 1 为旧字段补派生 ID 并保留已有 ID', () => {
    const payload = credentialsPayload([
      { label: '账号', value: 'alice', id: existingFieldId },
      { label: '密码', value: 'secret' },
    ]);
    const legacy = projectSyncPayload('memo_entry', payload, 0) as { body: { fields: unknown[] } };
    expect(legacy.body.fields).toEqual([
      { label: '账号', value: 'alice' },
      { label: '密码', value: 'secret' },
    ]);
    expect(() => validateMemoFields(legacy.body)).not.toThrow();
    expect(projectSyncPayload('memo_entry', payload, 1)).toEqual({
      ...payload,
      body: {
        fields: [
          { label: '账号', value: 'alice', id: existingFieldId },
          { label: '密码', value: 'secret', id: derivedFieldId(1) },
        ],
      },
    });
  });

  it('备忘录本按私有本字段投影，其他正文格式按原值返回', () => {
    const book = { id: entryId, name: '本', type: 'normal', revision: 1 };
    expect(projectSyncPayload('memo_book', book, 0)).toEqual(book);
    const unknown = { id: entryId, body_format: 'future_v2', body: { value: 1 } };
    expect(projectSyncPayload('memo_entry', unknown, 0)).toBe(unknown);
  });
});

describe('delta_v1 正文合并', () => {
  it('文本相同时保留云端未来属性，当前属性采用客户端值', () => {
    const stored = {
      ops: [
        { insert: 'hello', attributes: { bold: true, italic: true, link: 'https://example.com' } },
        { insert: '\n' },
      ],
    };
    const incoming = { ops: [{ insert: 'hello', attributes: { bold: true } }, { insert: '\n' }] };
    const merged = mergeMemoBody(stored, incoming, 0, entryId);
    expect(merged).toEqual({
      ops: [
        { insert: 'hello', attributes: { bold: true, italic: true, link: 'https://example.com' } },
        { insert: '\n' },
      ],
    });
    expect(() => validateMemoDelta(merged)).not.toThrow();
  });

  it('级别 1 客户端取消当前属性后同步删除', () => {
    const stored = { ops: [{ insert: '文字', attributes: { bold: true, italic: true } }, { insert: '\n' }] };
    const incoming = { ops: [{ insert: '文字' }, { insert: '\n' }] };
    expect(mergeMemoBody(stored, incoming, 1, entryId)).toEqual({ ops: [{ insert: '文字\n' }] });
  });

  it('旧客户端取消当前属性但保留云端未来属性', () => {
    const stored = { ops: [{ insert: '文字', attributes: { bold: true, italic: true } }, { insert: '\n' }] };
    const incoming = { ops: [{ insert: '文字' }, { insert: '\n' }] };
    expect(mergeMemoBody(stored, incoming, 0, entryId)).toEqual({
      ops: [{ insert: '文字', attributes: { italic: true } }, { insert: '\n' }],
    });
  });

  it('旧客户端编辑正文时按字符差异保留未变字符的未来属性', () => {
    const stored = { ops: [{ insert: 'abc\n', attributes: { italic: true } }] };
    const incoming = { ops: [{ insert: 'axc\n' }] };
    const merged = mergeMemoBody(stored, incoming, 0, entryId) as { ops: unknown[] };
    expect(merged).toEqual({
      ops: [
        { insert: 'a', attributes: { italic: true } },
        { insert: 'x' },
        { insert: 'c\n', attributes: { italic: true } },
      ],
    });
    expect(() => validateMemoDelta(merged)).not.toThrow();
  });

  it('中间插入文本使用客户端属性，两侧未来属性保持', () => {
    const stored = { ops: [{ insert: 'ac\n', attributes: { underline: true } }] };
    const incoming = { ops: [{ insert: 'abc\n' }] };
    const merged = mergeMemoBody(stored, incoming, 0, entryId) as { ops: unknown[] };
    expect(merged).toEqual({
      ops: [
        { insert: 'a', attributes: { underline: true } },
        { insert: 'b' },
        { insert: 'c\n', attributes: { underline: true } },
      ],
    });
  });

  it('删除中间文本不把被删字符的属性挪到相邻字符', () => {
    const stored = {
      ops: [{ insert: 'a' }, { insert: 'b', attributes: { italic: true } }, { insert: 'c\n' }],
    };
    const incoming = { ops: [{ insert: 'ac\n' }] };
    expect(mergeMemoBody(stored, incoming, 0, entryId)).toEqual({ ops: [{ insert: 'ac\n' }] });
  });

  it('中间替换文本使用客户端属性，未变字符保留未来属性', () => {
    const stored = {
      ops: [
        { insert: 'a', attributes: { italic: true } },
        { insert: 'b' },
        { insert: 'c', attributes: { italic: true } },
        { insert: '\n' },
      ],
    };
    const incoming = { ops: [{ insert: 'axc\n' }] };
    const merged = mergeMemoBody(stored, incoming, 0, entryId) as { ops: unknown[] };
    expect(merged).toEqual({
      ops: [
        { insert: 'a', attributes: { italic: true } },
        { insert: 'x' },
        { insert: 'c', attributes: { italic: true } },
        { insert: '\n' },
      ],
    });
    expect(() => validateMemoDelta(merged)).not.toThrow();
  });

  it('换行上的未来段落属性保留；旧客户端选择新段落类型时让位', () => {
    const aligned = { ops: [{ insert: '标题' }, { insert: '\n', attributes: { align: 'center' } }] };
    expect(mergeMemoBody(aligned, { ops: [{ insert: '标题\n' }] }, 0, entryId)).toEqual({
      ops: [{ insert: '标题' }, { insert: '\n', attributes: { align: 'center' } }],
    });
    const quoted = { ops: [{ insert: '标题' }, { insert: '\n', attributes: { blockquote: true } }] };
    const newParagraphType = { ops: [{ insert: '标题' }, { insert: '\n', attributes: { header: 1 } }] };
    const merged = mergeMemoBody(quoted, newParagraphType, 0, entryId);
    expect(merged).toEqual({ ops: [{ insert: '标题' }, { insert: '\n', attributes: { header: 1 } }] });
    expect(() => validateMemoDelta(merged)).not.toThrow();
  });

  it('图片操作保持原位置与值', () => {
    const stored = { ops: [{ insert: '看图\n' }, { insert: { memo_image: imageId } }, { insert: '\n' }] };
    const merged = mergeMemoBody(
      stored,
      { ops: [{ insert: '看图\n' }, { insert: { memo_image: imageId } }, { insert: '\n' }] },
      0,
      entryId,
    );
    expect(merged).toEqual(stored);
    expect(() => validateMemoDelta(merged)).not.toThrow();
  });
});

describe('fields_v1 字段合并', () => {
  const credentials = (fields: unknown[]) => ({ fields });

  it('级别 1 按字段 ID 合并：保留未来键，缺失字段删除，新字段沿用客户端 ID', () => {
    const stored = credentials([
      { id: existingFieldId, label: '账号', value: 'alice', future_note: '云端未来字段' },
      { id: derivedFieldId(1), label: '密码', value: 'secret' },
    ]);
    const incoming = credentials([
      { id: existingFieldId, label: '账号', value: 'bob' },
      { id: imageId, label: '提示', value: '新增' },
    ]);
    const merged = mergeMemoBody(stored, incoming, 1, entryId) as { fields: unknown[] };
    expect(merged.fields).toEqual([
      { id: existingFieldId, label: '账号', value: 'bob', future_note: '云端未来字段' },
      { id: imageId, label: '提示', value: '新增' },
    ]);
  });

  it('级别 1 为客户端未带 ID 的字段补派生 ID，旧行未持久化的 ID 仍能对上', () => {
    const stored = credentials([
      { label: '账号', value: 'alice' },
      { label: '密码', value: 'secret' },
    ]);
    const incoming = credentials([
      { id: derivedFieldId(0), label: '账号', value: 'bob' },
      { label: '密码', value: 'new-secret' },
    ]);
    const merged = mergeMemoBody(stored, incoming, 1, entryId) as { fields: unknown[] };
    expect(merged.fields).toEqual([
      { label: '账号', value: 'bob', id: derivedFieldId(0) },
      { label: '密码', value: 'new-secret', id: derivedFieldId(1) },
    ]);
  });

  it('级别 0 按位置与名称匹配，沿用云端 ID 并把新字段写成稳定 ID', () => {
    const stored = credentials([
      { id: existingFieldId, label: '账号', value: 'alice', future_note: '云端未来字段' },
      { id: derivedFieldId(1), label: '密码', value: 'secret' },
    ]);
    const incoming = credentials([
      { label: '账号', value: 'bob' },
      { label: '提示', value: '新增' },
    ]);
    const merged = mergeMemoBody(stored, incoming, 0, entryId) as { fields: unknown[] };
    expect(merged.fields).toEqual([
      { id: existingFieldId, label: '账号', value: 'bob', future_note: '云端未来字段' },
      { id: derivedFieldId(1), label: '提示', value: '新增' },
    ]);
    const projected = projectCredentialsPayload({ id: entryId, body: merged }, 0) as { body: { fields: unknown[] } };
    expect(projected.body.fields).toEqual([
      { label: '账号', value: 'bob' },
      { label: '提示', value: '新增' },
    ]);
    expect(() => validateMemoFields(projected.body)).not.toThrow();
  });

  it('新卡片字段按位置生成稳定 ID，客户端提供的 ID 原样保留', () => {
    const merged = mergeMemoBody(
      null,
      credentials([
        { id: existingFieldId, label: '账号', value: 'alice' },
        { label: '密码', value: 'secret' },
      ]),
      1,
      entryId,
    ) as { fields: unknown[] };
    expect(merged.fields).toEqual([
      { id: existingFieldId, label: '账号', value: 'alice' },
      { label: '密码', value: 'secret', id: derivedFieldId(1) },
    ]);
    expect(mergeCredentialsFields([], [{ label: '账号', value: 'a' }], 0, entryId)).toEqual([
      { label: '账号', value: 'a', id: derivedFieldId(0) },
    ]);
  });

  it('没有云端正文的普通笔记直接采用客户端正文', () => {
    const incoming = { ops: [{ insert: '正文\n', attributes: { italic: true } }] };
    expect(mergeMemoBody(null, incoming, 0, entryId)).toBe(incoming);
  });
});
