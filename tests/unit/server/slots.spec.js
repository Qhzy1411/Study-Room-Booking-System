import { expect, it } from 'vitest';
import { MINUTE } from '../../../server/time.js';
import { findOpenings } from '../../../server/services/slots.js';

const block = (a, b) => ({ start_ts: a * MINUTE, end_ts: b * MINUTE });
const openings = (...blocks) => findOpenings(0, 240 * MINUTE, 60, blocks).map(t => t / MINUTE);

it('首尾相邻可订，窗口末尾刚好容纳一段也可订', () => {
  expect(openings(block(-20, 0), block(60, 180), block(240, 250))).toEqual([0, 180]);
});

it('乱序、嵌套和重叠的占用合并后不产生虚假空隙', () => {
  expect(openings(block(50, 90), block(10, 20), block(-10, 60))).toEqual([90]);
});

it('几段零散时间不能拼成一次连续自习', () => {
  expect(openings(block(59, 70), block(100, 120), block(175, 181))).toEqual([]);
});

it('当前时间和释放时刻向上取整到可提交的分钟', () => {
  expect(findOpenings(1, 240 * MINUTE, 60, [block(80, 99.2)])).toEqual([MINUTE, 100 * MINUTE]);
});
