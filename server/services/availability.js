import { all, get } from '../db.js';
import { now } from '../clock.js';
import { badRequest, forbidden } from '../errors.js';
import { dateStr, fmt, parseDate, addDaysLocal, MINUTE, timeStr } from '../time.js';
import {
  ACTIVE_SQL,
  requireRoom,
  currentRule,
  overlappingSeatReservations,
  suspensionsForSeat,
  activeLimit,
  quotaUsage,
  toRuleDto,
  validateIntervalInput,
} from './shared.js';
import { findOpenings } from './slots.js';
import { computeRoute } from '../roommap.js';

function getRoomMap(roomId) {
  const row = get('SELECT * FROM room_maps WHERE room_id = ?', roomId);
  if (!row) return null;
  try {
    return JSON.parse(row.data);
  } catch {
    return null;
  }
}

function openPlanFor(roomId, date) {
  return get('SELECT * FROM open_plans WHERE room_id = ? AND date = ?', roomId, date);
}

function planDto(plan) {
  if (!plan) return null;
  const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
  return {
    date: plan.date,
    start: hhmm(plan.start_min),
    end: hhmm(plan.end_min),
    version: plan.version,
    note: plan.note,
  };
}

function suspensionSummary(rows) {
  if (!rows.length) return null;
  return {
    count: rows.length,
    reason: rows[0].reason,
    start: fmt(rows[0].start_ts),
    end: fmt(rows[0].end_ts),
  };
}

function roomSeats(roomId, map, entrance, missingPower) {
  const rows = all(
    `SELECT s.*, f.status AS power FROM seats s
       LEFT JOIN facilities f ON f.seat_id = s.id AND f.kind = 'power'
      WHERE s.room_id = ? AND s.archived = 0 ORDER BY s.code`, roomId,
  );
  return rows.map(seat => {
    const route = map ? computeRoute(map, seat.code, entrance) : null;
    return {
      id: seat.id, code: seat.code, nearWindow: !!seat.near_window,
      power: seat.power ?? missingPower, state: 'available', reason: null,
      distanceMeters: route?.available ? route.distanceMeters : null,
    };
  });
}

function rankSeats(candidates, preference) {
  return candidates.map(seat => {
    const priority = preference === 'window'
      ? (seat.nearWindow ? 0 : 1)
      : (seat.distanceMeters ?? Infinity);
    return { ...seat, score: [priority, seat.code] };
  }).sort((a, b) => a.score[0] - b.score[0] || a.code.localeCompare(b.code));
}

// 只取影响本次查询的时间段。本人在其他场地的预约也会占用本人的时间。
function busyIntervals(roomId, userId, from, until) {
  const rows = all(
    `SELECT s.seat_id, s.start_ts, s.end_ts, r.user_id = ? AS mine
       FROM reservation_segments s JOIN reservations r ON r.id = s.reservation_id
      WHERE (r.room_id = ? OR r.user_id = ?) AND r.status IN ${ACTIVE_SQL}
        AND s.closed_reason IS NULL AND s.start_ts < ? AND s.end_ts > ?
      UNION ALL
     SELECT seat_id, start_ts, end_ts, 0 FROM suspensions
      WHERE room_id = ? AND status = 'active' AND start_ts < ? AND end_ts > ?`,
    userId, roomId, userId, until, from, roomId, until, from,
  );
  const mine = [];
  const bySeat = new Map();
  for (const row of rows) {
    if (row.mine) mine.push(row);
    else {
      if (!bySeat.has(row.seat_id)) bySeat.set(row.seat_id, []);
      bySeat.get(row.seat_id).push(row);
    }
  }
  return seatId => mine.concat(bySeat.get(seatId) || []);
}

function flexibleOptions(base, user, interval, plan, map) {
  const { rule, quota, date, needPower, preference, room, durationMinutes: minutes, queryTime: ts } = base;
  const empty = emptyReason => ({ ...base, emptyReason });
  if (user.role !== 'student') throw forbidden('只有学生账号可以查询弹性时段');
  if (!Number.isInteger(minutes) || minutes < rule.minMinutes || minutes <= 0) {
    throw badRequest(`连续时长须为整数分钟，至少 ${rule.minMinutes} 分钟`);
  }
  if (minutes > interval.endMin - interval.startMin) throw badRequest('连续时长超出了所选时间范围');
  if (date < dateStr(ts) || date > addDaysLocal(dateStr(ts), rule.advanceDays - 1)) {
    throw badRequest('请选择预约窗口内的日期');
  }
  if (!plan) return empty('该日期没有开放计划，请选择其他日期或自习室。');
  if (base.restricted) return empty('当前有预约限制，暂不能预约。');
  if (quota.remainingCount < 1) return empty('当天预约次数已用完，请选择其他日期。');
  if (minutes > quota.remainingMinutes) return empty(`当天还可预约 ${quota.remainingMinutes} 分钟，请调整时长或日期。`);

  const from = Math.max(ts, interval.startTs, interval.dateTs + plan.start_min * MINUTE);
  const until = Math.min(interval.endTs, interval.dateTs + plan.end_min * MINUTE);
  if (from + minutes * MINUTE > until) return empty('所选范围内剩余开放时间不足，请调整时间或日期。');
  const seats = roomSeats(room.id, map, base.entrance, 'unknown');
  const busyFor = busyIntervals(room.id, user.id, from, until);
  const options = [];
  for (const seat of rankSeats(seats, preference)) {
    if (needPower && seat.power !== 'normal') continue;
    for (const start of findOpenings(from, until, minutes, busyFor(seat.id))) {
      options.push({ ...seat, start: timeStr(start), end: timeStr(start + minutes * MINUTE) });
    }
  }
  if (!options.length) {
    return empty(`暂时没有${needPower ? '插座正常且' : ''}可连续使用 ${minutes} 分钟的座位，请调整时间范围或时长。`);
  }
  // 同一开始时间保留偏好顺序，先给出不同起点，空余名额再补同一时间的其他座位。
  const byStart = (a, b) => a.start.localeCompare(b.start);
  const first = [], other = [];
  for (const option of options.sort(byStart)) {
    if (option.start === first.at(-1)?.start) other.push(option);
    else first.push(option);
  }
  base.recommendations = first.concat(other).slice(0, 3).sort(byStart).map((seat, i) => ({
    ...seat, rank: i + 1,
    recommendReason: seat.start === first[0].start ? '最早可约' : '可选方案',
  }));
  return base;
}

/**
 * 座位查询与推荐（FR-02、FR-03、FR-26）。
 * 必要条件先过滤；偏好只影响合格候选排序；无结果时不自动放宽。
 */
function queryAvailability(user, params) {
  const roomId = params.roomId || params.room;
  const room = requireRoom(roomId);
  const interval = validateIntervalInput(params);
  if (interval.error) throw badRequest(interval.error);
  const { startTs, endTs } = interval;
  const date = dateStr(interval.dateTs);
  const needPower = params.needPower === true || params.needPower === '1' || params.needPower === 'true';
  const entrance = params.entrance === 'E' ? 'E' : 'W';
  const preference = params.preference === 'window' ? 'window' : 'near';
  const ts = now();
  const rule = currentRule(ts);
  const map = getRoomMap(roomId);
  const plan = openPlanFor(roomId, date);

  const limit = activeLimit(user.id, roomId, ts);
  const quota = quotaUsage(user.id, date, rule);

  const base = {
    room: {
      id: room.id,
      name: room.name,
      building: room.building,
      floor: room.floor,
      description: room.description,
    },
    date,
    start: params.start,
    end: params.end,
    interval: { start: startTs, end: endTs, startText: fmt(startTs), endText: fmt(endTs) },
    queryTime: ts,
    queryTimeText: fmt(ts),
    dataUpdatedAt: map ? get('SELECT updated_at FROM room_maps WHERE room_id = ?', roomId)?.updated_at : null,
    mapVersion: map?.version ?? null,
    mapAvailable: !!map,
    open: !!plan,
    openPlan: planDto(plan),
    rule: toRuleDto(rule),
    quota: {
      ...quota,
      remainingCount: Math.max(0, quota.limitCount - quota.usedCount),
      remainingMinutes: Math.max(0, quota.limitMinutes - quota.usedMinutes),
    },
    restricted: !!limit,
    restriction: limit
      ? {
          id: limit.id,
          start: fmt(limit.start_ts),
          end: fmt(limit.end_ts),
          reason: limit.reason,
          scope: limit.room_scope === 'ALL' ? '全部场地' : limit.room_scope,
        }
      : null,
    needPower,
    entrance,
    preference,
    seats: [],
    recommendations: [],
    emptyReason: null,
  };

  if (params.durationMinutes !== undefined) {
    if (room.archived) throw badRequest('该自习室已归档，不能预约');
    if (typeof params.durationMinutes !== 'string' || !/^[0-9]{1,4}$/.test(params.durationMinutes)) {
      throw badRequest('请填写有效的连续时长（整数分钟）');
    }
    base.durationMinutes = Number(params.durationMinutes);
    return flexibleOptions(base, user, interval, plan, map);
  }

  const seats = roomSeats(roomId, plan ? map : null, entrance, 'normal');
  const candidates = [];
  for (const entry of seats) {
    if (!plan) {
      entry.state = 'closed';
      entry.reason = '当日无开放计划';
      base.seats.push(entry);
      continue;
    }

    if (startTs < plan.start_min * 60000 + parseDate(date) || endTs > parseDate(date) + plan.end_min * 60000) {
      entry.state = 'closed';
      entry.reason = `不在开放时段 ${planDto(plan).start}—${planDto(plan).end} 内`;
      base.seats.push(entry);
      continue;
    }

    const suspensions = suspensionsForSeat(entry.id, startTs, endTs);
    if (suspensions.length) {
      entry.state = 'suspended';
      entry.reason = `停用：${suspensions[0].reason}`;
      base.seats.push(entry);
      continue;
    }

    const occupied = overlappingSeatReservations(entry.id, startTs, endTs);
    if (occupied.length) {
      entry.state = 'occupied';
      entry.reason = '该时段已不可预约';
      base.seats.push(entry);
      continue;
    }

    if (needPower && entry.power !== 'normal') {
      entry.state = 'facility';
      entry.reason = '插座故障，不满足必要条件';
      base.seats.push(entry);
      continue;
    }

    const reasons = [];
    reasons.push(`覆盖 ${params.start}—${params.end} 完整时段`);
    reasons.push(`开放计划 ${planDto(plan).start}—${planDto(plan).end}`);
    reasons.push(entry.power === 'normal' ? '插座状态正常' : '该座位插座故障');
    if (entry.nearWindow) reasons.push('靠窗座位');
    if (entry.distanceMeters != null) {
      reasons.push(`距${entrance === 'W' ? '西' : '东'}入口约 ${entry.distanceMeters} 米`);
    }
    entry.reasons = reasons;
    candidates.push(entry);
    base.seats.push(entry);
  }

  if (!plan) {
    base.emptyReason = '所选日期该自习室没有开放计划，请选择其他日期或场地。';
    return base;
  }
  if (!candidates.length) {
    const reasons = [];
    if (needPower && base.seats.every((s) => s.power !== 'normal' || s.state === 'facility')) {
      reasons.push('没有同时满足插座条件的空闲座位');
    }
    if (base.seats.some((s) => s.state === 'suspended')) reasons.push('部分座位处于停用状态');
    if (base.seats.some((s) => s.state === 'occupied')) reasons.push('部分座位在该时段已被预约');
    base.emptyReason = reasons.length ? reasons.join('；') : '该时段没有可预约座位。';
    return base;
  }

  const scored = rankSeats(candidates, preference);
  const recommended = scored.slice(0, 3).map((seat, index) => ({
    ...seat,
    rank: index + 1,
    recommendReason:
      preference === 'window'
        ? (seat.nearWindow ? '靠窗优先' : '非靠窗')
        : (seat.distanceMeters != null ? `距${entrance === 'W' ? '西' : '东'}入口约 ${seat.distanceMeters} 米` : ''),
  }));

  base.recommendations = recommended;
  return base;
}

/** 预约页的日期范围（当日及未来 advanceDays-1 个当地日期） */
function bookingWindow(ts = now()) {
  const rule = currentRule(ts);
  const dates = [];
  const today = dateStr(ts);
  for (let i = 0; i < rule.advance_days; i += 1) {
    dates.push({ date: addDaysLocal(today, i) });
  }
  return { today, dates, rule: toRuleDto(rule) };
}

export { queryAvailability, getRoomMap, openPlanFor, planDto, bookingWindow };