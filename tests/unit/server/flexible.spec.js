import { DatabaseSync } from 'node:sqlite';
import { beforeAll, afterAll, expect, it } from 'vitest';
import { startTestServer } from '../../helpers/server.js';
import { createApiClient, bookingContext, key, setClock } from '../../helpers/client.js';
import { at, addDaysLocal } from '../../../server/time.js';

let server, db, me, peer, manager, today, date;

beforeAll(async () => {
  server = await startTestServer({ env: { TICK_INTERVAL_MS: '60000' } });
  db = new DatabaseSync(server.dbPath);
  const sys = createApiClient(server.base);
  me = createApiClient(server.base);
  peer = createApiClient(server.base);
  manager = createApiClient(server.base);
  await Promise.all([sys.login('s1'), me.login('u01'), peer.login('u02'), manager.login('m1')]);
  today = (await bookingContext(me)).today;
  await setClock(sys, today + ' 10:10');
  date = addDaysLocal(today, 1);
  // 只留三张正常插座座位和一张故障座位，便于逐个核对候选。
  db.exec("UPDATE seats SET archived=1 WHERE room_id='R1' AND code NOT IN ('A01','A02','A03','A06')");
});

afterAll(async () => {
  db?.close();
  await server?.close();
});

function search(params = {}, client = me) {
  const query = new URLSearchParams({
    roomId: 'R1', date, start: '14:00', end: '18:00', durationMinutes: '120',
    needPower: 'true', preference: 'window', ...params,
  });
  return client.get('/availability?' + query);
}

function book(client, seatId, start, end, day = date) {
  return client.post('/reservations', { roomId: 'R1', seatId, date: day, start, end, needPower: true }, { key: key() });
}

it('固定时段无座时，一次弹性查询找到三段完整空档，查询不占座或扣额度', async () => {
  expect((await book(peer, 'R1-A01', '14:00', '14:30')).status).toBe(201);
  for (const [seat, end] of [['A02', '15:00'], ['A03', '16:00']]) {
    db.prepare(`INSERT INTO suspensions
      (id,room_id,seat_id,start_ts,end_ts,reason,status,impact_hash,created_by,created_at)
      VALUES (?, 'R1', ?, ?, ?, '检修', 'active', 'test', 'M1', ?)`)
      .run(seat, 'R1-' + seat, at(date, '14:00'), at(date, end), at(today, '09:00'));
  }
  const fixed = await me.get(`/availability?roomId=R1&date=${date}&start=14:00&end=16:00&needPower=true`);
  expect(fixed.json.recommendations).toEqual([]);
  const { status, json } = await search();
  expect(status).toBe(200);
  expect(json.recommendations.map(s => [s.code, s.start, s.end])).toEqual([
    ['A01', '14:30', '16:30'], ['A02', '15:00', '17:00'], ['A03', '16:00', '18:00'],
  ]);
  expect(JSON.stringify(json)).not.toMatch(/"(userId|userName|username|displayName|reservationId)"/);
  expect((await search()).json.quota).toEqual(fixed.json.quota);
  expect((await search({end: '16:00'})).json.recommendations).toEqual([]);
  expect((await search({end: '16:00', needPower: 'false'})).json.recommendations[0].code).toBe('A06');
});

it('限定开放时间，兼顾本人跨场地预约，实际只扣选定时长', async () => {
  const day = addDaysLocal(today, 2);
  const res = await me.post('/reservations', {
    roomId: 'R2', seatId: 'R2-B01', date: day, start: '09:00', end: '10:00',
  }, {key: key()});
  expect(res.status).toBe(201);
  const {json} = await search({date: day, start:'07:00', end:'12:00'});
  expect(json.recommendations).toHaveLength(3);
  expect(json.recommendations.every(s => s.start === '10:00' && s.end === '12:00')).toBe(true);
  const s = json.recommendations[0];
  expect((await book(me, s.id, s.start, s.end, day)).status).toBe(201);
  const after = (await search({date: day})).json;
  expect(after.quota.usedMinutes).toBe(180);
  expect(after.emptyReason).toContain('60 分钟');
  expect(after.recommendations).toEqual([]);
});

it('推荐不锁座，提交前被抢先预约时返回冲突', async () => {
  const day = addDaysLocal(today, 3);
  const { id, start, end } = (await search({date:day})).json.recommendations[0];
  expect((await book(peer, id, start, end, day)).status).toBe(201);
  expect((await book(me, id, start, end, day)).status).toBe(409);
  expect((await search({date:day})).json.quota.usedCount).toBe(0);
});

it('拒绝非学生、非法时长、跨日和超出预约窗口的请求', async () => {
  for (const durationMinutes of ['0', '-1', '29', '60.5', '241', '', '1e2']) {
    expect((await search({durationMinutes})).status).toBe(400);
  }
  expect((await search({end:'01:00'})).status).toBe(400);
  expect((await search({date:addDaysLocal(today, 7)})).status).toBe(400);
  expect((await search({}, manager)).status).toBe(403);
});

it('当天已过去的时间、闭馆时间均不可用，临近闭馆允许刚好结束', async () => {
  expect((await search({date:today, start:'08:00', end:'10:00'})).json.recommendations).toEqual([]);
  const day = addDaysLocal(today, 4);
  const result = await search({date:day, start:'20:00', end:'23:00'});
  expect(result.json.recommendations[0]).toMatchObject({start:'20:00', end:'22:00'});
  expect((await search({date:day, start:'20:01', end:'23:00'})).json.recommendations).toEqual([]);
});

it('无排班、场地限制和用完次数时不推荐，条件解除后可以再查', async () => {
  const day = addDaysLocal(today, 5);
  const student = createApiClient(server.base);
  const user = await student.login('u03');
  db.prepare(`INSERT INTO limits(id,user_id,room_scope,start_ts,end_ts,reason,created_by,created_at)
    VALUES('flex-limit',?,'R1',?,?,'测试限制','S1',?)`).run(user.id, at(today,'08:00'), at(day,'22:00'), at(today,'08:00'));
  const restricted = (await search({date:day}, student)).json;
  expect(restricted.restricted).toBe(true);
  expect(restricted.recommendations).toEqual([]);
  db.prepare("UPDATE limits SET revoked_at=? WHERE id='flex-limit'").run(at(today,'10:10'));
  for (const h of ['08','09','10','11']) {
    const result = await book(student, 'R1-A01', h + ':00', h + ':30', day);
    expect(result.status).toBe(201);
  }
  const exhausted = (await search({date:day}, student)).json;
  expect(exhausted.quota.remainingMinutes).toBe(120);
  expect(exhausted.emptyReason).toContain('次数已用完');
  expect(exhausted.recommendations).toEqual([]);
  db.prepare("DELETE FROM open_plans WHERE date=? AND room_id='R1'").run(day);
  expect((await search({date:day})).json.emptyReason).toContain('没有开放计划');
});

it('同一起点沿用靠窗和入口距离排序，缺少插座记录时不保证供电', async () => {
  const day = addDaysLocal(today, 6);
  for (const preference of ['near', 'window']) {
    const fixed = await me.get(`/availability?roomId=R1&date=${day}&start=14:00&end=16:00&needPower=true&preference=${preference}&entrance=E`);
    const flex = await search({date:day, preference, entrance:'E'});
    expect(flex.json.recommendations.map(r => r.id)).toEqual(fixed.json.recommendations.map(r => r.id));
  }
  db.exec("DELETE FROM facilities WHERE seat_id='R1-A02' AND kind='power'");
  try {
    const result = await search({date:day});
    expect(result.json.recommendations.map(r => r.code)).toEqual(['A01', 'A03']);
  } finally {
    db.prepare("INSERT INTO facilities(seat_id,kind,status,updated_at) VALUES('R1-A02','power','normal',?)").run(at(today,'10:10'));
  }
});
