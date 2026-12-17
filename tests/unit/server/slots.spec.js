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

it('用逐分钟枚举独立复算一万组空档，覆盖半分钟边界和乱序占用', () => {
  let seed = 20261217;
  const random = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  for (let i = 0; i < 10000; i++) {
    const from = random(40) * MINUTE / 2;
    const until = from + (1 + random(360)) * MINUTE;
    const minutes = 1 + random(180);
    const blocks = Array.from({length: random(12)}, () => {
      const start_ts = (random(840) - 120) * MINUTE / 2;
      return { start_ts, end_ts: start_ts + (1 + random(180)) * MINUTE / 2 };
    });
    const expected = [];
    let previousFree = false;
    for (let t = Math.ceil(from / MINUTE) * MINUTE; t + minutes * MINUTE <= until; t += MINUTE) {
      const free = blocks.every(b => t >= b.end_ts || t + minutes * MINUTE <= b.start_ts);
      if (free && !previousFree) expected.push(t);
      previousFree = free;
    }
    expect(findOpenings(from, until, minutes, blocks)).toEqual(expected);
  }
});
