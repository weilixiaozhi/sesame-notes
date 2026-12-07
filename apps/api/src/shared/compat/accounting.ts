/** 账本领域实体类型：账本、归档、分类、周期规则、汇率覆盖与成员。 */
export type AccountingEntityType =
  'ledger' | 'ledger_archive' | 'category' | 'recurring_transaction' | 'exchange_rate_override' | 'member';

/** 投影账本领域载荷；当前协议字段对所有能力级别可见，原样返回。 */
export function projectAccountingPayload(entityType: AccountingEntityType, payload: unknown, _level: number): unknown {
  return payload;
}
