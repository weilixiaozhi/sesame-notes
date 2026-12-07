/**
 * 判断客户端能力级别是否已经支持某个引入级别。
 *
 * 字段、标识或实体的引入级别不高于客户端级别时客户端能够理解；高于时属于未来内容，
 * 读取要投影掉、写入要保留云端值。
 */
export function supports(level: number, introducedAt: number): boolean {
  return level >= introducedAt;
}
