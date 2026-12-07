import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { CURRENT_CLIENT_LEVEL, registerClientLevel, requestClientLevel } from '../src/shared/compat/client-level.js';

const apps: FastifyInstance[] = [];

/** 使用真实 Fastify 钩子验证请求头解析，不经过业务路由。 */
function buildLevelApp(): FastifyInstance {
  const app = Fastify({ logger: false });
  registerClientLevel(app);
  app.get('/client-level', async (request) => ({ level: requestClientLevel(request) }));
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
  const cases: Array<[string, string | undefined, number]> = [
    ['缺失', undefined, 0],
    ['合法级别', String(CURRENT_CLIENT_LEVEL), CURRENT_CLIENT_LEVEL],
    ['旧客户端显式 0', '0', 0],
    ['超范围钳制到当前级别', String(CURRENT_CLIENT_LEVEL + 1), CURRENT_CLIENT_LEVEL],
    ['非数字', 'abc', 0],
    ['小数', '1.5', 0],
    ['负数', '-1', 0],
    ['空值', '', 0],
    ['带空格', ' 1', 0],
  ];

  it.each(cases)('请求头%s时级别为 %i', async (_name, header, expected) => {
    const app = buildLevelApp();
    const response = await app.inject({
      method: 'GET',
      url: '/client-level',
      headers: header === undefined ? {} : { 'x-sesame-client-level': header },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ level: expected });
  });
});
