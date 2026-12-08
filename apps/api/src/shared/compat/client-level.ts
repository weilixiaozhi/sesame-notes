import type { FastifyInstance, FastifyRequest } from 'fastify';

/**
 * 当前服务端能识别的最高客户端能力级别；未来版本递增，旧客户端始终是 0。
 *
 * 级别 2 引入普通笔记的手动顺序键：旧客户端读取时投影为空、写入时保留云端顺序。
 */
export const CURRENT_CLIENT_LEVEL = 2;

const CLIENT_LEVEL_HEADER = 'x-sesame-client-level';

declare module 'fastify' {
  interface FastifyRequest {
    clientLevel: number;
  }
}

/**
 * 注册客户端能力级别解析：所有路由在 onRequest 阶段拿到规范化级别。
 *
 * 请求头缺失或非法时按 0（本次发布前的旧客户端）处理；合法整数按当前级别钳制，
 * 未来客户端不会因为级别更高而落入旧客户端分支。
 *
 * 服务端实际采纳的级别回显到同名响应头：客户端据此判断能否上报稳定标识。
 * 旧服务端没有该响应头，客户端按 0 处理；回显发生在 onRequest，错误响应同样携带。
 */
export function registerClientLevel(app: FastifyInstance): void {
  app.decorateRequest('clientLevel', 0);
  app.addHook('onRequest', async (request, reply) => {
    request.clientLevel = parseClientLevel(request.headers[CLIENT_LEVEL_HEADER]);
    reply.header(CLIENT_LEVEL_HEADER, `${request.clientLevel}`);
  });
}

/** 读取当前请求的能力级别；未经钩子处理的请求保持默认的旧客户端级别。 */
export function requestClientLevel(request: FastifyRequest): number {
  return request.clientLevel;
}

/** 只接受十进制整数，其余输入一律视为旧客户端；超出当前级别时按当前级别钳制。 */
function parseClientLevel(value: string | string[] | undefined): number {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return 0;
  const level = Number.parseInt(value, 10);
  return Number.isSafeInteger(level) ? Math.min(level, CURRENT_CLIENT_LEVEL) : 0;
}
