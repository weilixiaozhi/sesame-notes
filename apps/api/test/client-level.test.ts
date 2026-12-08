import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { CURRENT_CLIENT_LEVEL, registerClientLevel, requestClientLevel } from '../src/shared/compat/client-level.js';
import { ApiError, registerErrorHandler } from '../src/shared/errors.js';

const CLIENT_LEVEL_HEADER = 'x-sesame-client-level';

const apps: FastifyInstance[] = [];

/** 使用真实 Fastify 钩子与错误边界验证请求解析和响应回显，不经过业务路由。 */
function buildLevelApp(): FastifyInstance {
  const app = Fastify({ logger: false });
  registerErrorHandler(app);
  registerClientLevel(app);
  app.get('/client-level', async (request) => ({ level: requestClientLevel(request) }));
  app.get('/failure', async () => {
    throw new ApiError(409, 'TEST_CONFLICT', '测试冲突');
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  try {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  } catch (cause) {
    throw new Error('客户端级别测试清理失败', { cause });
  }
});

describe('客户端能力级别请求头', () => {
  const cases: Array<[string, string | string[] | undefined, number]> = [
    ['缺失', undefined, 0],
    ['合法级别 1', '1', Math.min(1, CURRENT_CLIENT_LEVEL)],
    ['合法级别 2', '2', Math.min(2, CURRENT_CLIENT_LEVEL)],
    ['旧客户端显式 0', '0', 0],
    ['超范围 3 钳制到当前级别', '3', Math.min(3, CURRENT_CLIENT_LEVEL)],
    ['非数字', 'abc', 0],
    ['小数', '1.5', 0],
    ['负数', '-1', 0],
    ['空值', '', 0],
    ['带空格', ' 1', 0],
    ['重复数组头', ['1', '2'], 0],
  ];

  it.each(cases)('请求头%s时级别为 %i 并回显采纳结果', async (_name, header, expected) => {
    const app = buildLevelApp();
    const response = await app.inject({
      method: 'GET',
      url: '/client-level',
      headers: header === undefined ? {} : { [CLIENT_LEVEL_HEADER]: header },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ level: expected });
    expect(response.headers[CLIENT_LEVEL_HEADER]).toBe(`${expected}`);
  });

  it('当前服务端级别上限为 2，未来客户端请求按 2 钳制并回显', async () => {
    const app = buildLevelApp();
    const response = await app.inject({
      method: 'GET',
      url: '/client-level',
      headers: { [CLIENT_LEVEL_HEADER]: '9' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ level: 2 });
    expect(response.headers[CLIENT_LEVEL_HEADER]).toBe('2');
  });

  it('错误响应同样回显钳制后的服务端级别', async () => {
    const app = buildLevelApp();
    const response = await app.inject({
      method: 'GET',
      url: '/failure',
      headers: { [CLIENT_LEVEL_HEADER]: '3' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'TEST_CONFLICT' });
    expect(response.headers[CLIENT_LEVEL_HEADER]).toBe(`${CURRENT_CLIENT_LEVEL}`);
  });

  it('缺失请求头的错误响应回显 0', async () => {
    const app = buildLevelApp();
    const response = await app.inject({ method: 'GET', url: '/failure' });
    expect(response.statusCode).toBe(409);
    expect(response.headers[CLIENT_LEVEL_HEADER]).toBe('0');
  });
});
