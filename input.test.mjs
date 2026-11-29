import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readInput } from './input.mjs';

async function withCopy(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'workshop-input-'));
  try {
    await cp('fixtures', dir, { recursive: true });
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('原始声明和业务记录可原样读取', async () => {
  const { source, records } = await readInput();
  assert.deepEqual(source, await readFile('fixtures/program.txt'));
  assert.deepEqual(records, JSON.parse(await readFile('fixtures/records.json', 'utf8')));
});

test('交换目录迁移后可按指定位置读取并核对原始字节', async () => {
  await withCopy(async dir => assert.deepEqual(await readInput(dir), await readInput()));
});

test('可识别源稿或记录中未同步到清单的变更', async () => {
  await withCopy(async dir => {
    await appendFile(join(dir, 'records.json'), '\n');
    await assert.rejects(readInput(dir), /records.json/);
  });
  await withCopy(async dir => {
    await appendFile(join(dir, 'program.txt'), '\n');
    await assert.rejects(readInput(dir), /program.txt/);
  });
});
