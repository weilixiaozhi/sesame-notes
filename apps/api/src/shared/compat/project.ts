import { projectAccountingPayload } from './accounting.js';
import { projectDayPayload } from './day.js';
import { projectFitnessPayload } from './fitness.js';
import { projectMemoPayload } from './memo.js';
import { projectPrivateBookPayload } from './private-book.js';
import { projectTransactionPayload } from './transaction.js';

/**
 * 把同步事件载荷投影到客户端能力级别。
 *
 * 每条变更（包含历史事件）在读取链路都经过这里，旧客户端不会收到发布后才引入的字段或标识；
 * 实体类型只用于选择领域投影模块，路由不承载领域字段判断。
 */
export function projectSyncPayload(entityType: string, payload: unknown, level: number): unknown {
  switch (entityType) {
    case 'memo_book':
    case 'memo_entry':
      return projectMemoPayload(entityType, payload, level);
    case 'transaction':
      return projectTransactionPayload(payload, level);
    case 'day_book':
    case 'day_event':
      return projectDayPayload(entityType, payload, level);
    case 'fitness_space':
      return projectPrivateBookPayload('fitness_space', payload as Record<string, unknown>, level);
    case 'fitness_template':
    case 'fitness_plan':
    case 'fitness_workout':
    case 'fitness_preferences':
      return projectFitnessPayload(entityType, payload, level);
    case 'ledger':
    case 'ledger_archive':
    case 'category':
    case 'recurring_transaction':
    case 'exchange_rate_override':
    case 'member':
      return projectAccountingPayload(entityType, payload, level);
  }
  // 数据库约束把实体类型限定在已知集合内，未知类型属于不变量被破坏。
  throw new Error(`未知同步实体类型：${entityType}`);
}
