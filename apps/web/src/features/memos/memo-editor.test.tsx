import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import Quill from 'quill';
import { MemoEditor } from './memo-editor';

const imageId = '9f8e7d6c-5b4a-4392-8171-60514f3e2d1c';

vi.mock('./memo-media', () => ({
  uploadMemoImage: vi.fn(),
  loadMemoImage: vi.fn(async () => null),
}));

describe('备忘录编辑器图片', () => {
  it('注册图片 blot 并能创建与读取媒体标识', () => {
    const Blot = Quill.import('formats/memo_image') as {
      blotName: string;
      create: (value: string) => Node;
      value: (node: Node) => string;
    };
    expect(Blot.blotName).toBe('memo_image');
    const node = Blot.create(imageId);
    expect(Blot.value(node)).toBe(imageId);
    // 带显示比例的引用必须原样回写，比例只影响展示宽度。
    const resized = Blot.create(`${imageId}|50`);
    expect(Blot.value(resized)).toBe(`${imageId}|50`);
  });

  it('载入图片 op 后渲染占位，加载失败显示不可用', async () => {
    render(
      <MemoEditor
        initial={{ ops: [{ insert: '看图\n' }, { insert: { memo_image: imageId } }, { insert: '\n' }] }}
        onChange={() => {}}
        onInvalid={() => {}}
        disabled={false}
      />,
    );
    await waitFor(() => expect(document.querySelector('.memo-image')).not.toBeNull());
    expect(document.querySelector('.memo-image')?.getAttribute('data-media-id')).toBe(imageId);
    await waitFor(() => expect(document.querySelector('.memo-image')?.textContent).toContain('图片不可用'));
  });

  it('禁用状态不显示插入图片入口', () => {
    const { rerender } = render(
      <MemoEditor initial={{ ops: [{ insert: '\n' }] }} onChange={() => {}} onInvalid={() => {}} disabled={false} />,
    );
    expect(screen.getByRole('button', { name: '插入图片' })).toBeTruthy();
    rerender(<MemoEditor initial={{ ops: [{ insert: '\n' }] }} onChange={() => {}} onInvalid={() => {}} disabled />);
    expect(screen.queryByRole('button', { name: '插入图片' })).toBeNull();
  });

  it('载入新格式后保留字号、颜色、链接、引用与代码块', async () => {
    render(
      <MemoEditor
        initial={{
          ops: [
            { insert: '标题' },
            { insert: '\n', attributes: { header: 1, align: 'center' } },
            { insert: '斜体', attributes: { italic: true } },
            { insert: '下划线', attributes: { underline: true } },
            { insert: '删除线', attributes: { strike: true } },
            { insert: '行内代码', attributes: { code: true } },
            { insert: '颜色', attributes: { color: '#d93025' } },
            { insert: '底纹', attributes: { background: '#fff59d' } },
            { insert: '字号', attributes: { size: '16' } },
            { insert: '链接', attributes: { link: 'https://example.com/a?b=1&c=2' } },
            { insert: '\n' },
            { insert: '引用' },
            { insert: '\n', attributes: { blockquote: true } },
            { insert: 'code' },
            { insert: '\n', attributes: { 'code-block': 'plain' } },
          ],
        }}
        onChange={() => {}}
        onInvalid={() => {}}
        disabled={false}
      />,
    );
    await waitFor(() => expect(document.querySelector('.ql-size-16')).not.toBeNull());
    expect(document.querySelector('em')?.textContent).toBe('斜体');
    expect(document.querySelector('u')?.textContent).toBe('下划线');
    expect(document.querySelector('s')?.textContent).toBe('删除线');
    expect(document.querySelector('code')?.textContent).toBe('行内代码');
    const color = Array.from(document.querySelectorAll<HTMLElement>('span')).find(
      (item) => item.textContent === '颜色',
    );
    expect(color?.style.color).toBe('rgb(217, 48, 37)');
    const background = Array.from(document.querySelectorAll<HTMLElement>('span')).find(
      (item) => item.textContent === '底纹',
    );
    expect(background?.style.backgroundColor).toBe('rgb(255, 245, 157)');
    expect(document.querySelector('a')?.getAttribute('href')).toBe('https://example.com/a?b=1&c=2');
    expect(document.querySelector('blockquote')).not.toBeNull();
    expect(document.querySelector('.ql-code-block-container')).not.toBeNull();
    expect(document.querySelector('.ql-align-center')).not.toBeNull();
  });
});
