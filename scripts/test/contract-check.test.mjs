import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRepositoryContract } from '../check/contract-check.mjs';
import { findContractBreakingChanges } from '../lib/contract-compatibility.mjs';

/** 最小真实 OpenAPI 结构使请求和响应的兼容方向都能被独立验证。 */
function contract(
  request = { type: 'string', maxLength: 64 },
  response = { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
) {
  return {
    openapi: '3.0.3',
    info: { version: '1.0.0' },
    components: { schemas: { Result: response } },
    paths: {
      '/items': {
        get: {
          operationId: 'getItems',
          parameters: [{ in: 'query', name: 'cursor', schema: request }],
          responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Result' } } } } },
        },
      },
    },
  };
}

test('兼容门禁允许输入放宽、文案变化和新增可选字段', () => {
  const baseline = contract();
  const candidate = contract({ type: 'string', maxLength: 256 });
  candidate.paths['/items'].get.summary = '读取列表';
  candidate.components.schemas.Result.properties.name = { type: 'string' };
  assert.deepEqual(findContractBreakingChanges(baseline, candidate), []);
});

test('兼容门禁拒绝输入范围缩窄、新增必填参数和删除操作', () => {
  assert.match(
    findContractBreakingChanges(contract(), contract({ type: 'string', maxLength: 32 })).join('\n'),
    /maxLength/,
  );
  const required = contract();
  required.paths['/items'].get.parameters.push({
    in: 'query',
    name: 'tenant',
    required: true,
    schema: { type: 'string' },
  });
  assert.match(findContractBreakingChanges(contract(), required).join('\n'), /新增必填参数/);
  assert.match(findContractBreakingChanges(contract(), { paths: {} }).join('\n'), /操作被删除/);
});

test('兼容门禁沿引用追踪响应变化，拒绝类型变化和丢失必需字段', () => {
  assert.match(
    findContractBreakingChanges(
      contract(),
      contract(undefined, { type: 'object', properties: { id: { type: 'string' } } }),
    ).join('\n'),
    /必需字段/,
  );
  assert.match(
    findContractBreakingChanges(
      contract(),
      contract(undefined, { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } }),
    ).join('\n'),
    /类型/,
  );
});

test('兼容门禁区分请求与响应枚举的扩大方向', () => {
  const narrow = { type: 'string', enum: ['one'] };
  const wide = { type: 'string', enum: ['one', 'two'] };
  assert.deepEqual(findContractBreakingChanges(contract(narrow), contract(wide)), []);
  assert.match(findContractBreakingChanges(contract(wide), contract(narrow)).join('\n'), /枚举/);
  assert.match(findContractBreakingChanges(contract(undefined, narrow), contract(undefined, wide)).join('\n'), /枚举/);
  assert.deepEqual(findContractBreakingChanges(contract(undefined, wide), contract(undefined, narrow)), []);
});

test('兼容门禁允许请求对象新增可选字段，拒绝新增必填字段', () => {
  const base = contract({
    type: 'object',
    required: ['member_id', 'amount'],
    properties: {
      member_id: { type: 'string' },
      amount: { type: 'string' },
    },
  });
  const optional = contract({
    type: 'object',
    required: ['member_id', 'amount'],
    properties: {
      member_id: { type: 'string' },
      amount: { type: 'string' },
      id: { type: 'string', pattern: '^[0-9a-f-]+$' },
    },
  });
  assert.deepEqual(findContractBreakingChanges(base, optional), []);
  const required = contract({
    type: 'object',
    required: ['member_id', 'amount', 'id'],
    properties: {
      member_id: { type: 'string' },
      amount: { type: 'string' },
      id: { type: 'string' },
    },
  });
  assert.match(findContractBreakingChanges(base, required).join('\n'), /缺少必需字段 id/);
});

test('兼容门禁拒绝响应新增不兼容联合分支及无法解析的引用', () => {
  const narrow = { anyOf: [{ type: 'string' }, { type: 'null' }] };
  const wide = { anyOf: [{ type: 'string' }, { type: 'null' }, { type: 'integer' }] };
  assert.match(
    findContractBreakingChanges(contract(undefined, narrow), contract(undefined, wide)).join('\n'),
    /联合类型/,
  );
  const broken = contract();
  broken.components.schemas = {};
  assert.throws(() => findContractBreakingChanges(contract(), broken), /历史契约兼容性分析失败/);
});

test('兼容门禁按自有属性检查特殊字段，不能把对象原型当作 schema', () => {
  try {
    const closed = { type: 'object', additionalProperties: false, properties: {} };
    for (const name of ['constructor', 'toString', '__proto__']) {
      const named = { ...closed, properties: Object.fromEntries([[name, { type: 'string' }]]) };
      assert.match(
        findContractBreakingChanges(contract(named), contract(closed)).join('\n'),
        /字段 .* 被禁止/,
        `删除请求字段 ${name} 必须拒绝`,
      );
      assert.match(
        findContractBreakingChanges(contract(undefined, closed), contract(undefined, named)).join('\n'),
        /字段 .* 被禁止/,
        `封闭响应新增字段 ${name} 必须拒绝`,
      );
      const unresolved = contract();
      unresolved.paths['/items'].get.responses[200].content['application/json'].schema.$ref =
        `#/components/schemas/${name}`;
      assert.throws(() => findContractBreakingChanges(contract(), unresolved), /历史契约兼容性分析失败/);
    }
  } catch (cause) {
    throw new Error('特殊属性名的契约边界回归失败', { cause });
  }
});

/** 从嵌套错误中保留完整诊断，便于确认校验失败的具体原因。 */
function baselineErrorMessages(error) {
  const messages = [];
  for (let current = error; current; current = current.cause) messages.push(current.message);
  return messages.join('\n');
}

/** 创建仅含契约文件的磁盘夹具，所有文件及清理范围固定在根目录 Temp。 */
function baselineFixture(t) {
  const temp = resolve(dirname(fileURLToPath(import.meta.url)), '../../Temp');
  try {
    mkdirSync(temp, { recursive: true });
    const root = mkdtempSync(join(temp, 'contract-baseline-'));
    t.after(() => {
      try {
        const target = resolve(root);
        if (!target.startsWith(`${temp}${sep}`)) throw new Error('契约测试临时目录超出范围');
        rmSync(target, { recursive: true, force: true });
      } catch (cause) {
        throw new Error('契约测试临时目录清理失败', { cause });
      }
    });
    const directory = join(root, 'packages/api-contract');
    mkdirSync(directory, { recursive: true });
    const { entry, content } = writeBaselineSnapshot(root, contract());
    const manifest = { schemaVersion: 2, snapshots: [entry] };
    const metadata = join(directory, 'compatibility-baseline.json');
    writeFileSync(metadata, JSON.stringify(manifest));
    writeFileSync(join(directory, 'openapi.json'), content);
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ version: entry.version }));
    return { root, directory, entry, content, manifest, metadata, snapshot: join(root, entry.path) };
  } catch (cause) {
    throw new Error('契约快照测试夹具创建失败', { cause });
  }
}

/** 独立快照的内容、版本和摘要均来自同一份明确的接口定义。 */
function writeBaselineSnapshot(root, document, path = 'packages/api-contract/compatibility-baseline.openapi.json') {
  try {
    const content = `${JSON.stringify(document)}\n`;
    const entry = {
      id: `supported-${document.info.version}`,
      version: document.info.version,
      status: 'supported',
      path,
      sha256: createHash('sha256').update(content).digest('hex'),
      review: '测试中的独立审阅快照',
    };
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    return { entry, content };
  } catch (cause) {
    throw new Error('契约快照测试文件写入失败', { cause });
  }
}

test('支持快照全部参加仓库门禁，追加新基线仍保留旧客户端约定', (t) => {
  try {
    const { root, directory, metadata } = baselineFixture(t);
    const older = writeBaselineSnapshot(root, contract({ type: 'string', maxLength: 128 }));
    const newerDocument = contract({ type: 'string', maxLength: 64 });
    newerDocument.info.version = '2.0.0';
    const newer = writeBaselineSnapshot(root, newerDocument, 'packages/api-contract/releases/2.0.0.openapi.json');
    newer.entry.status = 'released';
    const artifactPath = join(directory, 'openapi.json');
    writeFileSync(artifactPath, newer.content);
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ version: newer.entry.version }));
    // 不兼容快照放在首位和末位都必须失败，避免检查器只验证其中一份。
    for (const snapshots of [
      [older.entry, newer.entry],
      [newer.entry, older.entry],
    ]) {
      writeFileSync(metadata, JSON.stringify({ schemaVersion: 2, snapshots }));
      assert.throws(
        () => checkRepositoryContract(root, () => newer.content),
        (error) =>
          /supported-1\.0\.0/.test(baselineErrorMessages(error)) && /maxLength/.test(baselineErrorMessages(error)),
      );
    }
    assert.equal(readFileSync(artifactPath, 'utf8'), newer.content);
    assert.equal(readFileSync(join(root, older.entry.path), 'utf8'), older.content);
    newerDocument.paths['/items'].get.parameters[0].schema.maxLength = 128;
    const compatible = `${JSON.stringify(newerDocument)}\n`;
    writeFileSync(artifactPath, compatible);
    assert.deepEqual(
      checkRepositoryContract(root, () => compatible),
      [newer.entry.id, older.entry.id],
    );
  } catch (cause) {
    throw new Error('多份受支持契约快照门禁测试失败', { cause });
  }
});

test('认证输入放宽允许匿名或增加候选方案，新增认证要求和收紧scope仍拒绝', () => {
  try {
    const baseline = contract();
    baseline.components.securitySchemes = {
      bearer: { type: 'http', scheme: 'bearer' },
      oauth: { type: 'oauth2', flows: {} },
    };
    baseline.paths['/items'].get.security = [{ bearer: [] }];
    const candidate = structuredClone(baseline);
    candidate.paths['/items'].get.security = [];
    assert.deepEqual(findContractBreakingChanges(baseline, candidate), [], '公开接口仍接受原Bearer请求');
    assert.match(findContractBreakingChanges(candidate, baseline).join('\n'), /安全要求收紧/);
    candidate.paths['/items'].get.security = [{ oauth: ['read'] }, { bearer: [] }];
    assert.deepEqual(findContractBreakingChanges(baseline, candidate), []);
    baseline.paths['/items'].get.security = [{ oauth: ['read', 'write'] }];
    candidate.paths['/items'].get.security = [{ oauth: ['read'] }];
    assert.deepEqual(findContractBreakingChanges(baseline, candidate), []);
    assert.match(findContractBreakingChanges(candidate, baseline).join('\n'), /安全要求收紧/);
    candidate.paths['/items'].get.security = [{ oauth: ['read'], bearer: [] }];
    assert.match(findContractBreakingChanges(baseline, candidate).join('\n'), /安全要求收紧/);
    candidate.paths['/items'].get.security = [];
    delete candidate.components.securitySchemes.bearer;
    assert.match(findContractBreakingChanges(baseline, candidate).join('\n'), /已有认证方式变化/);
  } catch (cause) {
    throw new Error('认证兼容方向回归失败', { cause });
  }
});
