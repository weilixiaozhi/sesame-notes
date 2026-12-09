import { expect, it } from 'vitest';

import { refreshRejectionReason } from './auth.js';

const generation = '11111111-1111-4111-8111-111111111111';
const now = new Date('2026-12-09T00:00:00.000Z');

type StoredState = NonNullable<Parameters<typeof refreshRejectionReason>[0]['stored']>;

/** 构造一份可用的令牌状态，用例只覆盖需要变化的字段。 */
function state(overrides: Partial<StoredState> = {}): StoredState {
  return {
    authGeneration: generation,
    expiresAt: new Date('2026-12-20T00:00:00.000Z'),
    revokedAt: null,
    device: { revokedAt: null },
    user: { isEnabled: true },
    ...overrides,
  };
}

/** 同一个 401 在日志中必须能还原出唯一原因。 */
it('按优先级还原刷新令牌被拒绝的原因', () => {
  expect(refreshRejectionReason({ stored: null, authGeneration: generation, now })).toBe('not_found');
  expect(refreshRejectionReason({ stored: state({ authGeneration: 'other' }), authGeneration: generation, now })).toBe(
    'generation_mismatch',
  );
  expect(
    refreshRejectionReason({
      stored: state({ device: { revokedAt: now } }),
      authGeneration: generation,
      now,
    }),
  ).toBe('device_revoked');
  expect(
    refreshRejectionReason({
      stored: state({ user: { isEnabled: false } }),
      authGeneration: generation,
      now,
    }),
  ).toBe('user_disabled');
  const terminatedAt = new Date('2026-12-08T00:00:00.000Z');
  expect(
    refreshRejectionReason({
      stored: state({ revokedAt: terminatedAt, expiresAt: terminatedAt }),
      authGeneration: generation,
      now,
    }),
  ).toBe('terminated');
  expect(refreshRejectionReason({ stored: state({ expiresAt: now }), authGeneration: generation, now })).toBe(
    'expired',
  );
  expect(
    refreshRejectionReason({
      stored: state({ revokedAt: new Date('2026-12-08T00:00:00.000Z') }),
      authGeneration: generation,
      now,
    }),
  ).toBe('rotation_grace_exceeded');
  expect(refreshRejectionReason({ stored: state(), authGeneration: generation, now })).toBe('unusable');
});
