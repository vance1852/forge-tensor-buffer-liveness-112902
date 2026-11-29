import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';

test("取消和实际读完之间有另一请求到来。", async () => {
  const { records } = await readInput();
  assert.ok(records.events[1].at<records.events[2].at && records.events[2].at<records.events[3].at);
  assert.ok(records.devices.small.bytes<records.devices.large.bytes);
});
