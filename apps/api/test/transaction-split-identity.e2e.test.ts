import { testFixtureDatabaseUrl } from './existing-test-database.js';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { PrismaClient, type Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../src/app.js';
import { loadTestApiConfig } from './test-api-config.js';
import { registeredMemberId } from '../src/modules/accounting/index.js';

const DATABASE_URL = testFixtureDatabaseUrl();

let prisma: PrismaClient;
let app: ReturnType<typeof buildApp>;

type Session = { token: string; userId: string; deviceId: string };
type Fixture = Session & { ledgerId: string; syncId: string; ownerMemberId: string; placeholderMemberId: string };

/** 发送真实 REST 请求；能力级别通过服务端同名请求头表达。 */
async function api(
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  options: { session?: Session; payload?: Record<string, unknown>; level?: number } = {},
) {
  try {
    return await app.inject({
      method,
      url: `/api/v1${path}`,
      headers: {
        ...(options.session ? { authorization: `Bearer ${options.session.token}` } : {}),
        ...(options.level === undefined ? {} : { 'x-sesame-client-level': String(options.level) }),
      },
      ...(options.payload ? { payload: options.payload } : {}),
    });
  } catch (error) {
    console.error('交易分摊标识测试请求失败', { method, path, error });
    throw error;
  }
}

/** 注册独立测试账号，避免共享固定手机号或身份。 */
async function registerUser(): Promise<Session> {
  const response = await api('POST', '/auth/register', {
    payload: {
      country_code: '+86',
      phone: `139${randomUUID().replace(/\D/g, '').slice(0, 8)}`,
      password: 'password-123456',
      device: { installation_id: randomUUID(), name: '分摊标识测试', platform: 'test' },
    },
  });
  expect(response.statusCode, response.body).toBe(201);
  const session = response.json<{ access_token: string; device_id: string; user: { user_id: string } }>();
  return { token: session.access_token, userId: session.user.user_id, deviceId: session.device_id };
}

/** 建立云端账本与一个占位成员，供分摊成员切换使用。 */
async function createFixture(): Promise<Fixture> {
  const session = await registerUser();
  const ledgerId = randomUUID();
  const ledger = await api('POST', '/ledgers', {
    session,
    payload: { id: ledgerId, name: '分摊标识账本', currency: 'CNY', aa_enabled: true },
  });
  expect(ledger.statusCode, ledger.body).toBe(201);
  const syncId = ledger.json<{ sync_id: string }>().sync_id;
  const placeholderMemberId = randomUUID();
  const member = await api('POST', '/sync/push', {
    session,
    payload: {
      device_id: session.deviceId,
      changes: [
        {
          mutation_id: randomUUID(),
          entity_type: 'member',
          entity_id: placeholderMemberId,
          ledger_id: ledgerId,
          sync_id: syncId,
          action: 'upsert',
          updated_at: '2026-09-01T00:00:00.000Z',
          payload: { display_name: '分摊成员' },
        },
      ],
    },
  });
  expect(member.statusCode, member.body).toBe(200);
  expect(member.json().outcomes[0].status).toBe('accepted');
  return {
    ...session,
    ledgerId,
    syncId,
    ownerMemberId: registeredMemberId(ledgerId, session.userId),
    placeholderMemberId,
  };
}

/** 构造一条交易同步变更，payload 由调用方决定是否携带分摊稳定 id。 */
function transactionChange(
  fixture: Fixture,
  transactionId: string,
  payload: Record<string, unknown>,
  baseRevision?: number,
) {
  return {
    device_id: fixture.deviceId,
    changes: [
      {
        mutation_id: randomUUID(),
        entity_type: 'transaction',
        entity_id: transactionId,
        ledger_id: fixture.ledgerId,
        sync_id: fixture.syncId,
        action: 'upsert',
        updated_at: '2026-09-01T00:00:00.000Z',
        ...(baseRevision === undefined ? {} : { base_revision: baseRevision }),
        payload,
      },
    ],
  };
}

/** 交易 payload 使用合法固定字段，金额、分摊与模式由调用方给出。 */
function transactionPayload(splits: Array<Record<string, unknown>>, amount = '100') {
  return {
    tx_type: 'expense',
    amount,
    happened_at: '2026-09-01T00:00:00.000Z',
    note: '分摊标识',
    category_id: null,
    currency_code: 'CNY',
    native_amount: amount,
    recurring_id: null,
    aa_mode: '2',
    splits,
    last_edited_at: null,
  };
}

/** 构造交易删除变更：墓碑载荷只携带版本信息。 */
function transactionDeletion(fixture: Fixture, transactionId: string, baseRevision: number) {
  return {
    device_id: fixture.deviceId,
    changes: [
      {
        mutation_id: randomUUID(),
        entity_type: 'transaction',
        entity_id: transactionId,
        ledger_id: fixture.ledgerId,
        sync_id: fixture.syncId,
        action: 'delete',
        updated_at: '2026-09-02T00:00:00.000Z',
        base_revision: baseRevision,
        payload: {},
      },
    ],
  };
}

/** 模拟分摊标识引入前写入的历史事件：事件快照的分摊只保留成员与金额。 */
async function stripHistoricalSplitIds(transactionId: string): Promise<void> {
  const events = await prisma.syncChange.findMany({
    where: { entityType: 'transaction', entityId: transactionId, action: 'upsert' },
  });
  for (const event of events) {
    const payload = event.payload as { splits?: Array<Record<string, unknown>> };
    if (!Array.isArray(payload.splits)) continue;
    await prisma.syncChange.update({
      where: { changeId: event.changeId },
      data: {
        payload: {
          ...payload,
          splits: payload.splits.map((split) => {
            const historical = { ...split };
            delete historical.id;
            return historical;
          }),
        } as unknown as Prisma.InputJsonObject,
      },
    });
  }
}

/** 读取交易当前分摊行，按成员排序保证断言稳定。 */
async function storedSplits(transactionId: string) {
  return prisma.transactionSplit.findMany({ where: { transactionId }, orderBy: { memberId: 'asc' } });
}

beforeAll(async () => {
  prisma = new PrismaClient({ datasourceUrl: DATABASE_URL });
  app = buildApp({
    logger: false,
    prisma,
    config: {
      ...loadTestApiConfig(),
      databaseUrl: DATABASE_URL,
      storagePath: resolve(import.meta.dirname, '../../../Temp/transaction-split-identity'),
      rateLimitMax: 1000,
      authRateLimitMax: 1000,
    },
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe('交易分摊稳定标识', () => {
  it('同步创建接受客户端分摊 id；REST 与 full 快照只在当前级别下发', async () => {
    const fixture = await createFixture();
    const transactionId = randomUUID();
    const clientSplitId = randomUUID();
    const push = await api('POST', '/sync/push', {
      session: fixture,
      level: 1,
      payload: transactionChange(
        fixture,
        transactionId,
        transactionPayload([{ id: clientSplitId, member_id: fixture.ownerMemberId, amount: '100' }]),
      ),
    });
    expect(push.statusCode, push.body).toBe(200);
    expect(push.json().outcomes[0].status).toBe('accepted');
    expect((await storedSplits(transactionId)).map((split) => split.id)).toEqual([clientSplitId]);

    const current = await api('GET', `/ledgers/${fixture.ledgerId}/transactions`, {
      session: fixture,
      level: 1,
    });
    expect(current.statusCode, current.body).toBe(200);
    expect(current.json().items[0].splits).toEqual([
      { id: clientSplitId, member_id: fixture.ownerMemberId, amount: '100' },
    ]);

    const legacy = await api('GET', `/ledgers/${fixture.ledgerId}/transactions`, { session: fixture });
    expect(legacy.statusCode, legacy.body).toBe(200);
    expect(legacy.json().items[0].splits).toEqual([{ member_id: fixture.ownerMemberId, amount: '100' }]);

    const full = await api('GET', `/sync/full?ledger_id=${fixture.ledgerId}`, { session: fixture, level: 1 });
    expect(full.statusCode, full.body).toBe(200);
    expect(full.json().transactions[0].splits[0].id).toBe(clientSplitId);
    const legacyFull = await api('GET', `/sync/full?ledger_id=${fixture.ledgerId}`, { session: fixture });
    expect(legacyFull.json().transactions[0].splits[0]).not.toHaveProperty('id');
  });

  it('REST 与同步共用合并规则：旧载荷按成员保留 id，新载荷按 id 删除与更新', async () => {
    const fixture = await createFixture();
    const transactionId = randomUUID();
    const ownerSplitId = randomUUID();
    const placeholderSplitId = randomUUID();
    const created = await api('POST', `/ledgers/${fixture.ledgerId}/transactions`, {
      session: fixture,
      level: 1,
      payload: {
        id: transactionId,
        tx_type: 'expense',
        amount: '100',
        happened_at: '2026-09-01T00:00:00.000Z',
        currency_code: 'CNY',
        native_amount: '100',
        aa_mode: '2',
        splits: [
          { id: ownerSplitId, member_id: fixture.ownerMemberId, amount: '60' },
          { id: placeholderSplitId, member_id: fixture.placeholderMemberId, amount: '40' },
        ],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().splits).toEqual(
      expect.arrayContaining([
        { id: ownerSplitId, member_id: fixture.ownerMemberId, amount: '60' },
        { id: placeholderSplitId, member_id: fixture.placeholderMemberId, amount: '40' },
      ]),
    );

    // 旧客户端没有分摊 id：按成员唯一键匹配，服务端 id 不得漂移。
    const legacyUpdate = await api('POST', '/sync/push', {
      session: fixture,
      payload: transactionChange(
        fixture,
        transactionId,
        transactionPayload([
          { member_id: fixture.ownerMemberId, amount: '70' },
          { member_id: fixture.placeholderMemberId, amount: '30' },
        ]),
        1,
      ),
    });
    expect(legacyUpdate.statusCode, legacyUpdate.body).toBe(200);
    expect(legacyUpdate.json().outcomes[0]).toMatchObject({ status: 'accepted', revision: 2 });
    const preserved = await storedSplits(transactionId);
    expect(Object.fromEntries(preserved.map((split) => [split.memberId, split.id]))).toEqual({
      [fixture.ownerMemberId]: ownerSplitId,
      [fixture.placeholderMemberId]: placeholderSplitId,
    });
    expect(preserved.map((split) => split.amount.toString()).sort()).toEqual(['30', '70']);

    // 新客户端按 id 合并：只提交 owner 行，占位成员行删除，金额更新。
    const currentUpdate = await api('POST', '/sync/push', {
      session: fixture,
      level: 1,
      payload: transactionChange(
        fixture,
        transactionId,
        transactionPayload([{ id: ownerSplitId, member_id: fixture.ownerMemberId, amount: '100' }]),
        2,
      ),
    });
    expect(currentUpdate.statusCode, currentUpdate.body).toBe(200);
    expect(currentUpdate.json().outcomes[0]).toMatchObject({ status: 'accepted', revision: 3 });
    const splits = await storedSplits(transactionId);
    expect(splits.map((split) => split.id)).toEqual([ownerSplitId]);
    expect(splits[0]!.amount.toString()).toBe('100');
  });

  it('REST 部分更新与同步更新写同一组分摊行', async () => {
    const fixture = await createFixture();
    const transactionId = randomUUID();
    const ownerSplitId = randomUUID();
    const create = await api('POST', `/ledgers/${fixture.ledgerId}/transactions`, {
      session: fixture,
      level: 1,
      payload: {
        id: transactionId,
        tx_type: 'expense',
        amount: '100',
        happened_at: '2026-09-01T00:00:00.000Z',
        currency_code: 'CNY',
        native_amount: '100',
        aa_mode: '2',
        splits: [{ id: ownerSplitId, member_id: fixture.ownerMemberId, amount: '100' }],
      },
    });
    expect(create.statusCode, create.body).toBe(201);

    const patch = await api('PATCH', `/ledgers/${fixture.ledgerId}/transactions/${transactionId}`, {
      session: fixture,
      level: 1,
      payload: {
        note: 'REST 更新',
        splits: [{ id: ownerSplitId, member_id: fixture.ownerMemberId, amount: '100' }],
        base_revision: 1,
      },
    });
    expect(patch.statusCode, patch.body).toBe(200);
    expect(patch.json().splits).toEqual([{ id: ownerSplitId, member_id: fixture.ownerMemberId, amount: '100' }]);

    const push = await api('POST', '/sync/push', {
      session: fixture,
      level: 1,
      payload: transactionChange(
        fixture,
        transactionId,
        {
          ...transactionPayload([{ id: ownerSplitId, member_id: fixture.ownerMemberId, amount: '80' }], '80'),
          note: '同步更新',
        },
        2,
      ),
    });
    expect(push.statusCode, push.body).toBe(200);
    expect(push.json().outcomes[0]).toMatchObject({ status: 'accepted', revision: 3 });
    const splits = await storedSplits(transactionId);
    expect(splits.map((split) => split.id)).toEqual([ownerSplitId]);
    expect(splits[0]!.amount.toString()).toBe('80');
    const updated = await prisma.transaction.findUniqueOrThrow({ where: { id: transactionId } });
    expect(updated.amount.toString()).toBe('80');
  });

  it('revision 冲突的 current_entity 同样按客户端级别投影分摊标识', async () => {
    const fixture = await createFixture();
    const transactionId = randomUUID();
    const clientSplitId = randomUUID();
    const push = await api('POST', '/sync/push', {
      session: fixture,
      level: 1,
      payload: transactionChange(
        fixture,
        transactionId,
        transactionPayload([{ id: clientSplitId, member_id: fixture.ownerMemberId, amount: '100' }]),
      ),
    });
    expect(push.statusCode, push.body).toBe(200);
    // 基线版本落后，云端拒绝本次更新并返回当前权威快照。
    const staleChange = transactionChange(
      fixture,
      transactionId,
      transactionPayload([{ id: clientSplitId, member_id: fixture.ownerMemberId, amount: '100' }]),
      0,
    );
    const current = await api('POST', '/sync/push', { session: fixture, level: 1, payload: staleChange });
    expect(current.statusCode, current.body).toBe(200);
    expect(current.json().outcomes[0]).toMatchObject({ status: 'conflict', current_revision: 1 });
    expect(current.json().outcomes[0].current_entity.splits[0].id).toBe(clientSplitId);

    const legacyChange = transactionChange(
      fixture,
      transactionId,
      transactionPayload([{ id: clientSplitId, member_id: fixture.ownerMemberId, amount: '100' }]),
      0,
    );
    const legacy = await api('POST', '/sync/push', { session: fixture, payload: legacyChange });
    expect(legacy.statusCode, legacy.body).toBe(200);
    expect(legacy.json().outcomes[0].status).toBe('conflict');
    expect(legacy.json().outcomes[0].current_entity.splits[0]).not.toHaveProperty('id');
  });

  it('改成员并为原成员新增行时两条分摊都落库，合计保持', async () => {
    const fixture = await createFixture();
    const transactionId = randomUUID();
    const ownerSplitId = randomUUID();
    const created = await api('POST', `/ledgers/${fixture.ledgerId}/transactions`, {
      session: fixture,
      level: 1,
      payload: {
        id: transactionId,
        tx_type: 'expense',
        amount: '100',
        happened_at: '2026-09-01T00:00:00.000Z',
        currency_code: 'CNY',
        native_amount: '100',
        aa_mode: '2',
        splits: [
          { id: ownerSplitId, member_id: fixture.ownerMemberId, amount: '60' },
          { id: randomUUID(), member_id: fixture.placeholderMemberId, amount: '40' },
        ],
      },
    });
    expect(created.statusCode, created.body).toBe(201);

    // 原成员行改挂到另一成员，同时为原成员新增一行；两条 incoming 合计仍为交易折算金额。
    const newOwnerSplitId = randomUUID();
    const push = await api('POST', '/sync/push', {
      session: fixture,
      level: 1,
      payload: transactionChange(
        fixture,
        transactionId,
        transactionPayload([
          { id: ownerSplitId, member_id: fixture.placeholderMemberId, amount: '40' },
          { id: newOwnerSplitId, member_id: fixture.ownerMemberId, amount: '60' },
        ]),
        1,
      ),
    });
    expect(push.statusCode, push.body).toBe(200);
    expect(push.json().outcomes[0]).toMatchObject({ status: 'accepted', revision: 2 });

    const splits = await storedSplits(transactionId);
    expect(splits).toHaveLength(2);
    expect(Object.fromEntries(splits.map((split) => [split.memberId, split.amount.toString()]))).toEqual({
      [fixture.ownerMemberId]: '60',
      [fixture.placeholderMemberId]: '40',
    });
    expect(splits.reduce((total, split) => total + Number(split.amount), 0)).toBe(100);
    // 改成员的已保存行保留稳定 id，原成员的新行采用客户端 id，两行身份不重复。
    expect(Object.fromEntries(splits.map((split) => [split.memberId, split.id]))).toEqual({
      [fixture.ownerMemberId]: newOwnerSplitId,
      [fixture.placeholderMemberId]: ownerSplitId,
    });
  });

  it('会破坏分摊合计的载荷被 4xx 拒绝，不写入任何分摊', async () => {
    const fixture = await createFixture();
    const transactionId = randomUUID();
    const ownerSplitId = randomUUID();
    const created = await api('POST', `/ledgers/${fixture.ledgerId}/transactions`, {
      session: fixture,
      level: 1,
      payload: {
        id: transactionId,
        tx_type: 'expense',
        amount: '100',
        happened_at: '2026-09-01T00:00:00.000Z',
        currency_code: 'CNY',
        native_amount: '100',
        aa_mode: '2',
        splits: [
          { id: ownerSplitId, member_id: fixture.ownerMemberId, amount: '60' },
          { id: randomUUID(), member_id: fixture.placeholderMemberId, amount: '40' },
        ],
      },
    });
    expect(created.statusCode, created.body).toBe(201);

    // 只提交其中一行会让合计变成 60；完整状态校验必须在写入前拒绝整条更新，不能进入分摊替换。
    const patch = await api('PATCH', `/ledgers/${fixture.ledgerId}/transactions/${transactionId}`, {
      session: fixture,
      level: 1,
      payload: {
        base_revision: 1,
        splits: [{ id: ownerSplitId, member_id: fixture.ownerMemberId, amount: '60' }],
      },
    });
    expect(patch.statusCode, patch.body).toBe(400);
    expect(patch.json()).toMatchObject({ code: 'AA_SPLIT_TOTAL_MISMATCH' });

    const stored = await prisma.transaction.findUniqueOrThrow({ where: { id: transactionId } });
    expect(stored.revision).toBe(1);
    const splits = await storedSplits(transactionId);
    expect(splits).toHaveLength(2);
    expect(splits.reduce((total, split) => total + Number(split.amount), 0)).toBe(100);
  });

  it('历史事件缺少分摊 id 时按权威分摊行批量回填，删除事件保持原样', async () => {
    const fixture = await createFixture();
    const firstId = randomUUID();
    const secondId = randomUUID();
    const firstSplitId = randomUUID();
    const secondSplitId = randomUUID();
    for (const [transactionId, splitId] of [
      [firstId, firstSplitId],
      [secondId, secondSplitId],
    ] as const) {
      const push = await api('POST', '/sync/push', {
        session: fixture,
        level: 1,
        payload: transactionChange(
          fixture,
          transactionId,
          transactionPayload([{ id: splitId, member_id: fixture.ownerMemberId, amount: '100' }]),
        ),
      });
      expect(push.statusCode, push.body).toBe(200);
      expect(push.json().outcomes[0].status).toBe('accepted');
      await stripHistoricalSplitIds(transactionId);
    }

    // 一批历史事件共用一次权威分摊查询，回填后当前客户端收到与完整快照一致的稳定身份。
    const findMany = vi.spyOn(prisma.transactionSplit, 'findMany');
    try {
      const current = await api('GET', '/sync/pull?since=0&limit=1000', { session: fixture, level: 1 });
      expect(current.statusCode, current.body).toBe(200);
      const upserts = current
        .json()
        .changes.filter(
          (change: { entity_type: string; action: string; entity_id: string }) =>
            change.entity_type === 'transaction' &&
            change.action === 'upsert' &&
            (change.entity_id === firstId || change.entity_id === secondId),
        );
      expect(
        upserts.map((change: { payload: { splits: Array<{ id: string }> } }) => change.payload.splits[0]!.id).sort(),
      ).toEqual([firstSplitId, secondSplitId].sort());
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(findMany.mock.calls[0]![0]).toMatchObject({
        where: { transactionId: { in: expect.arrayContaining([firstId, secondId]) } },
      });
    } finally {
      findMany.mockRestore();
    }

    // 发布前客户端仍只收到成员与金额，投影保持原有级别口径。
    const legacy = await api('GET', '/sync/pull?since=0&limit=1000', { session: fixture });
    expect(legacy.statusCode, legacy.body).toBe(200);
    expect(
      legacy
        .json()
        .changes.find(
          (change: { entity_id: string; action: string }) => change.entity_id === firstId && change.action === 'upsert',
        ).payload.splits,
    ).toEqual([{ member_id: fixture.ownerMemberId, amount: '100' }]);

    // 删除事件只保留墓碑版本信息，不因回填改写历史载荷。
    const deletion = await api('POST', '/sync/push', {
      session: fixture,
      payload: transactionDeletion(fixture, firstId, 1),
    });
    expect(deletion.statusCode, deletion.body).toBe(200);
    expect(deletion.json().outcomes[0]).toMatchObject({ status: 'accepted', revision: 2 });
    const afterDelete = await api('GET', '/sync/pull?since=0&limit=1000', { session: fixture, level: 1 });
    expect(afterDelete.statusCode, afterDelete.body).toBe(200);
    expect(
      afterDelete
        .json()
        .changes.find(
          (change: { entity_id: string; action: string }) => change.entity_id === firstId && change.action === 'delete',
        ).payload,
    ).toEqual({ revision: 2 });
  });
});
