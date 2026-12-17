import { MINUTE } from '../time.js';

// 输入是毫秒时间戳。每段连续空闲只生成一个最早可行方案，不能拼接碎片。
export function findOpenings(from, until, minutes, blocks) {
  const starts = [];
  const duration = minutes * MINUTE;
  const nextMinute = ts => Math.ceil(ts / MINUTE) * MINUTE;
  let cursor = nextMinute(from);
  for (const { start_ts, end_ts } of [...blocks].sort((a, b) => a.start_ts - b.start_ts)) {
    if (start_ts >= until) break;
    if (end_ts <= cursor) continue;
    if (cursor + duration <= start_ts) starts.push(cursor);
    cursor = nextMinute(end_ts);
    if (cursor + duration > until) return starts;
  }
  if (cursor + duration <= until) starts.push(cursor);
  return starts;
}
