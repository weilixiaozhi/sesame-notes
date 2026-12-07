import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deltaSchema, memoImageIds, memoPreview } from './memo-content';

const imageId = '9f8e7d6c-5b4a-4392-8171-60514f3e2d1c';
const secondImageId = '1a2b3c4d-5e6f-4a70-8b91-c2d3e4f5a6b7';

/** 两仓共享的 delta_v1 黄金向量，Web 校验与移动端、服务端保持一致。 */
const vectors = JSON.parse(
  readFileSync(resolve(process.cwd(), '../../test/fixtures/memo_delta_vectors.json'), 'utf8'),
) as {
  valid: Array<{ id: string; body: unknown }>;
  invalid: Array<{ id: string; body: unknown }>;
};

describe('备忘录 delta_v1 共享黄金向量', () => {
  it.each(vectors.valid)('接受 $id', ({ body }) => {
    expect(deltaSchema.safeParse(body).success).toBe(true);
  });
  it.each(vectors.invalid)('拒绝 $id', ({ body }) => {
    expect(deltaSchema.safeParse(body).success).toBe(false);
  });
});

/** 图片合法 op 前后都有换行，保持图片独占一段。 */
function imageBody(ops: unknown[]): { ops: unknown[] } {
  return { ops };
}

const validImageBody = imageBody([{ insert: '看图\n' }, { insert: { memo_image: imageId } }, { insert: '\n' }]);

describe('备忘录正文图片校验', () => {
  it('接受图片引用且不把图片作为摘要文字', () => {
    expect(deltaSchema.safeParse(validImageBody).success).toBe(true);
    expect(memoPreview({ book_type: 'normal', title: '标题', body: validImageBody })).toBe('看图');
    expect(memoPreview({ book_type: 'normal', title: '标题', body: validImageBody })).not.toContain(imageId);
  });

  it('图片不产生摘要文字，纯图片正文摘要为空', () => {
    const body = imageBody([{ insert: { memo_image: imageId } }, { insert: '\n' }]);
    expect(memoPreview({ book_type: 'normal', title: '', body })).toBe('');
  });

  it('接受带显示比例的图片引用，摘要与导出仍只使用媒体标识', () => {
    const body = imageBody([{ insert: { memo_image: `${imageId}|50` } }, { insert: '\n' }]);
    expect(deltaSchema.safeParse(body).success).toBe(true);
    expect(memoImageIds(body)).toEqual([imageId]);
    expect(memoPreview({ book_type: 'normal', title: '', body })).toBe('');
  });

  it('拒绝非法图片标识与额外键', () => {
    for (const value of [
      'invalid',
      imageId.toUpperCase(),
      `${imageId}x`,
      `${imageId}|0`,
      `${imageId}|5`,
      `${imageId}|101`,
    ]) {
      expect(deltaSchema.safeParse(imageBody([{ insert: { memo_image: value } }, { insert: '\n' }])).success).toBe(
        false,
      );
    }
    expect(
      deltaSchema.safeParse(imageBody([{ insert: { memo_image: imageId, width: 10 } }, { insert: '\n' }])).success,
    ).toBe(false);
  });

  it('拒绝图片 op 携带段落属性或尺寸信息', () => {
    expect(
      deltaSchema.safeParse(
        imageBody([{ insert: { memo_image: imageId }, attributes: { header: 1 } }, { insert: '\n' }]),
      ).success,
    ).toBe(false);
    expect(
      deltaSchema.safeParse(
        imageBody([{ insert: { memo_image: imageId }, attributes: { bold: true } }, { insert: '\n' }]),
      ).success,
    ).toBe(false);
  });

  it('单篇最多允许 20 张图片', () => {
    const images = Array.from({ length: 20 }, () => ({ insert: { memo_image: imageId } }));
    expect(deltaSchema.safeParse(imageBody([{ insert: '开头\n' }, ...images, { insert: '\n' }])).success).toBe(true);
    expect(
      deltaSchema.safeParse(imageBody([{ insert: '开头\n' }, ...images, images[0], { insert: '\n' }])).success,
    ).toBe(false);
  });

  it('图片不能作为末段，最后一条 op 仍须是换行文字', () => {
    expect(deltaSchema.safeParse(imageBody([{ insert: '图片' }, { insert: { memo_image: imageId } }])).success).toBe(
      false,
    );
    expect(
      deltaSchema.safeParse(imageBody([{ insert: '图片' }, { insert: { memo_image: imageId } }, { insert: '\n' }]))
        .success,
    ).toBe(true);
  });

  it('保留文字属性与换行规则', () => {
    expect(deltaSchema.safeParse(imageBody([{ insert: '标题\n', attributes: { header: 1 } }])).success).toBe(false);
    expect(
      deltaSchema.safeParse(imageBody([{ insert: '\n', attributes: { header: 1, list: 'ordered' } }])).success,
    ).toBe(false);
    expect(deltaSchema.safeParse(imageBody([{ insert: '\n', attributes: { color: 'red' } }])).success).toBe(false);
  });

  it('按出现顺序去重提取图片标识，损坏正文返回空列表', () => {
    const body = imageBody([
      { insert: { memo_image: imageId } },
      { insert: '\n' },
      { insert: { memo_image: secondImageId } },
      { insert: { memo_image: imageId } },
      { insert: '\n' },
    ]);
    expect(memoImageIds(body)).toEqual([imageId, secondImageId]);
    expect(memoImageIds({ ops: [{ insert: '缺少换行' }] })).toEqual([]);
    expect(memoImageIds(null)).toEqual([]);
  });
});

describe('备忘录富文本属性校验', () => {
  const body = (attributes: Record<string, unknown>, insert = 'x\n') => ({
    ops: [{ insert, attributes }, { insert: '\n' }],
  });
  const line = (attributes: Record<string, unknown>) => ({
    ops: [{ insert: '\n', attributes }],
  });

  it('接受行内样式、颜色、字号与链接', () => {
    for (const attributes of [
      { italic: true },
      { underline: true },
      { strike: true },
      { code: true },
      { color: '#d93025' },
      { background: '#FFF59D' },
      { size: '12' },
      { size: '32' },
      { link: 'https://example.com/a?b=1' },
      { link: 'HTTP://EXAMPLE.COM' },
    ]) {
      expect(deltaSchema.safeParse(body(attributes)).success).toBe(true);
    }
  });

  it('拒绝非法颜色、字号与链接', () => {
    for (const attributes of [
      { color: '#fff' },
      { color: '#GGGGGG' },
      { color: 'red' },
      { color: 1 },
      { background: '#123' },
      { size: '13' },
      { size: 16 },
      { link: 'javascript:alert(1)' },
      { link: '/relative' },
      { link: '//example.com' },
      { link: 'https://' },
      { link: '' },
      { link: 1 },
    ]) {
      expect(deltaSchema.safeParse(body(attributes)).success).toBe(false);
    }
    const prefix = 'https://example.com/';
    expect(deltaSchema.safeParse(body({ link: prefix + 'a'.repeat(2048 - prefix.length) })).success).toBe(true);
    expect(deltaSchema.safeParse(body({ link: prefix + 'a'.repeat(2049 - prefix.length) })).success).toBe(false);
  });

  it('段落属性只出现在换行上，四个段落类型互斥且对齐可组合', () => {
    for (const attributes of [
      { align: 'left' },
      { align: 'center' },
      { align: 'right' },
      { align: 'justify' },
      { blockquote: true },
      { 'code-block': true },
      { 'code-block': 'plain' },
      { header: 2, align: 'center' },
      { list: 'bullet', align: 'justify' },
    ]) {
      expect(deltaSchema.safeParse(line(attributes)).success).toBe(true);
    }
    for (const attributes of [
      { align: 'middle' },
      { blockquote: 'true' },
      { 'code-block': 'python' },
      { header: 1, blockquote: true },
      { list: 'bullet', 'code-block': true },
      { blockquote: true, 'code-block': true },
    ]) {
      expect(deltaSchema.safeParse(line(attributes)).success).toBe(false);
    }
    for (const attributes of [{ align: 'center' }, { blockquote: true }, { 'code-block': true }]) {
      expect(deltaSchema.safeParse(body(attributes)).success).toBe(false);
    }
  });
});
