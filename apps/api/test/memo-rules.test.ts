import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateMemoDelta, validateMemoFields } from '../src/modules/memos/testing.js';

const vectors = JSON.parse(
  readFileSync(new URL('../../../test/fixtures/memo_delta_vectors.json', import.meta.url), 'utf8'),
) as { valid: Array<{ id: string; body: unknown }>; invalid: Array<{ id: string; body: unknown }> };

describe('备忘录 delta_v1 共享黄金向量', () => {
  it.each(vectors.valid)('接受 $id 并保留原始输入', ({ body }) => {
    const before = JSON.stringify(body);
    expect(() => validateMemoDelta(body)).not.toThrow();
    expect(JSON.stringify(body)).toBe(before);
  });
  it.each(vectors.invalid)('拒绝 $id，错误不含输入', ({ body }) => {
    expect(() => validateMemoDelta(body)).toThrow('备忘录正文格式无效');
  });
});

describe('备忘录富文本属性边界', () => {
  const body = (attributes: Record<string, unknown>) => ({
    ops: [{ insert: 'x', attributes }, { insert: '\n' }],
  });
  const line = (attributes: Record<string, unknown>) => ({
    ops: [{ insert: '\n', attributes }],
  });

  it('链接长度上限为 2048 个 UTF-16 单元', () => {
    const prefix = 'https://example.com/';
    expect(() => validateMemoDelta(body({ link: prefix + 'a'.repeat(2048 - prefix.length) }))).not.toThrow();
    expect(() => validateMemoDelta(body({ link: prefix + 'a'.repeat(2049 - prefix.length) }))).toThrow(
      '备忘录正文格式无效',
    );
  });

  it('拒绝非法颜色、字号、链接与段落组合', () => {
    for (const attributes of [
      { color: '#fff' },
      { color: '#GGGGGG' },
      { background: '#123' },
      { size: '13' },
      { size: 16 },
      { link: 'javascript:alert(1)' },
      { link: '/relative' },
      { link: '//example.com' },
      { link: 'https://' },
    ]) {
      expect(() => validateMemoDelta(body(attributes))).toThrow('备忘录正文格式无效');
    }
    for (const attributes of [
      { align: 'middle' },
      { header: 1, blockquote: true },
      { list: 'bullet', 'code-block': true },
      { blockquote: true, 'code-block': true },
      { 'code-block': 'python' },
    ]) {
      expect(() => validateMemoDelta(line(attributes))).toThrow('备忘录正文格式无效');
    }
  });
});

describe('备忘录正文图片引用', () => {
  const id = '3f2a6c58-9d4e-4a1b-8c2d-5e6f7a8b9c0d';
  const body = (ops: unknown[]) => ({ ops });

  it('图片引用与文字混排保持原样', () => {
    const value = body([{ insert: '看图\n' }, { insert: { memo_image: id } }, { insert: '\n' }]);
    const before = JSON.stringify(value);
    expect(() => validateMemoDelta(value)).not.toThrow();
    expect(JSON.stringify(value)).toBe(before);
  });

  it('图片引用可携带显示比例并保持原样', () => {
    const value = body([{ insert: { memo_image: `${id}|50` } }, { insert: '\n' }]);
    expect(() => validateMemoDelta(value)).not.toThrow();
  });

  it.each([
    ['未知嵌入类型', body([{ insert: { image: id } }, { insert: '\n' }])],
    ['图片标识不是 UUID', body([{ insert: { memo_image: 'not-a-uuid' } }, { insert: '\n' }])],
    ['图片比例为零', body([{ insert: { memo_image: `${id}|0` } }, { insert: '\n' }])],
    ['图片比例低于下限', body([{ insert: { memo_image: `${id}|5` } }, { insert: '\n' }])],
    ['图片比例超出上限', body([{ insert: { memo_image: `${id}|101` } }, { insert: '\n' }])],
    ['图片对象带额外键', body([{ insert: { memo_image: id, width: 10 } }, { insert: '\n' }])],
    ['图片不允许段落格式', body([{ insert: { memo_image: id }, attributes: { header: 1 } }, { insert: '\n' }])],
    ['图片不能作为末段', body([{ insert: '文字' }, { insert: { memo_image: id } }])],
    [
      '单篇图片数量超限',
      body([...Array.from({ length: 21 }, () => ({ insert: { memo_image: id } })), { insert: '\n' }]),
    ],
  ])('拒绝%s', (_name, value) => {
    expect(() => validateMemoDelta(value)).toThrow('备忘录正文格式无效');
  });
});

describe('账号密码 fields_v1 字段规则', () => {
  const body = (fields: unknown) => ({ fields });
  const fieldId = '9f8e7d6c-5b4a-4392-8171-60514f3e2d1c';
  const derivedId = '1a2b3c4d-5e6f-5a70-8b91-c2d3e4f5a6b7';

  it('接受自定义字段名、重复字段名、空值与空列表', () => {
    expect(() => validateMemoFields(body([]))).not.toThrow();
    expect(() =>
      validateMemoFields(
        body([
          { label: '登录用户名', value: 'first' },
          { label: '登录用户名', value: '' },
          { label: '支付密码', value: '\u0000 🔑' },
        ]),
      ),
    ).not.toThrow();
  });

  it('接受客户端随机 ID 与服务端派生的稳定 ID，旧数据没有 ID 仍合法', () => {
    expect(() =>
      validateMemoFields(
        body([
          { label: '账号', value: 'alice', id: fieldId },
          { label: '密码', value: 'secret', id: derivedId },
          { label: '备注', value: '' },
        ]),
      ),
    ).not.toThrow();
  });

  it('拒绝重复的字段 ID', () => {
    const duplicate = body([
      { label: '账号', value: 'alice', id: fieldId },
      { label: '密码', value: 'secret', id: fieldId },
    ]);
    let error: unknown;
    try {
      validateMemoFields(duplicate);
    } catch (caught) {
      error = caught;
    }
    // 重复 ID 会让下次按 ID 合并只剩第一行，必须在写入阶段返回 400 而不是静默接受。
    expect(error).toMatchObject({ statusCode: 400, code: 'INVALID_MEMO_FIELDS' });
  });

  it.each([
    ['字段名为空白', body([{ label: '  ', value: 'v' }])],
    ['字段数量超限', body(Array.from({ length: 21 }, (_, index) => ({ label: `f${index}`, value: '' })))],
    ['字段值非字符串', body([{ label: 'x', value: 1 }])],
    ['字段 ID 不是 UUID', body([{ label: 'x', value: 'v', id: 'not-a-uuid' }])],
    ['字段 ID 为空串', body([{ label: 'x', value: 'v', id: '' }])],
    ['字段 ID 非字符串', body([{ label: 'x', value: 'v', id: 1 }])],
    ['字段 ID 非小写', body([{ label: 'x', value: 'v', id: fieldId.toUpperCase() }])],
    ['未知字段键', body([{ label: 'x', value: 'v', future: true }])],
  ])('拒绝 %s', (_name, value) => {
    expect(() => validateMemoFields(value)).toThrow('账号密码字段无效');
  });
});
