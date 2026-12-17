import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright-core';
import { executablePath } from '../helpers/browser.js';
import { startTestServer } from '../helpers/server.js';
import { bookingContext, createApiClient, key, setClock } from '../helpers/client.js';

describe.skipIf(!executablePath)('弹性时段预约', () => {
  let server, browser, day;
  beforeAll(async () => {
    server = await startTestServer();
    browser = await chromium.launch({ executablePath, headless: true });
    const sys = createApiClient(server.base);
    const peer = createApiClient(server.base);
    await sys.login('s1');
    await peer.login('u02');
    const { today, dates } = await bookingContext(peer);
    day = dates[1].date;
    await setClock(sys, today + ' 08:00');
    const result = await peer.post('/reservations', {
      roomId: 'R1', seatId: 'R1-A01', date: day, start: '14:00', end: '14:30',
    }, { key: key() });
    expect(result.status).toBe(201);
  });
  afterAll(async () => {
    await browser?.close();
    await server?.close();
  });

  async function open(viewport) {
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(8000);
    await page.goto(server.base);
    await page.locator('.demo-btns button').first().click();
    await page.locator('.floor-wrap, .empty').first().waitFor();
    await page.locator('.toolbar-card select').nth(1).selectOption(day);
    await page.getByRole('button', {name: '弹性时段'}).click();
    await page.getByLabel(/最早开始/).fill('14:00');
    await page.getByLabel(/最晚结束/).fill('18:00');
    await page.getByLabel(/连续时长/).fill('120');
    await page.getByLabel('必须有可用插座').check();
    await page.getByRole('button', {name:'靠窗优先'}).click();
    return page;
  }

  it('更改条件清除选择，切回固定时段可重新使用座位图，手机页面不横向溢出', async () => {
    const page = await open({width:390, height:844});
    try {
      await page.getByRole('button', {name:'查找方案'}).click();
      await page.locator('.booking-option button').first().click();
      await page.locator('aside .check input').check();
      expect(await page.getByRole('button', {name:'确认预约'}).isEnabled()).toBe(true);
      expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
      await page.getByLabel(/连续时长/).fill('90');
      expect(await page.locator('.booking-option').count()).toBe(0);
      expect(await page.locator('aside .check input').isChecked()).toBe(false);
      expect(await page.getByRole('button', {name:'确认预约'}).isEnabled()).toBe(false);
      await page.getByRole('button', {name:'固定时段'}).click();
      await page.getByRole('button', {name:'查询座位'}).click();
      await page.locator('.seat').first().waitFor();
    } finally { await page.close(); }
  });

  it('分别记住两种模式的输入，切换后必须重新查询并确认', async () => {
    const page = await open({width:1280,height:900});
    try {
      await page.getByRole('button', {name:'固定时段'}).click();
      await page.getByLabel(/开始时间/).fill('10:00');
      await page.getByLabel(/结束时间/).fill('11:00');
      await page.getByRole('button', {name:'弹性时段'}).click();
      expect(await page.getByLabel(/最早开始/).inputValue()).toBe('14:00');
      expect(await page.getByLabel(/最晚结束/).inputValue()).toBe('18:00');
      expect(await page.getByLabel(/连续时长/).inputValue()).toBe('120');
      await page.getByRole('button', {name:'查找方案'}).click();
      await page.locator('.booking-option button').first().click();
      await page.locator('aside.card .check input').check();
      await page.getByRole('button', {name:'固定时段'}).click();
      expect(await page.getByLabel(/开始时间/).inputValue()).toBe('10:00');
      expect(await page.getByLabel(/结束时间/).inputValue()).toBe('11:00');
      expect(await page.locator('aside.card .check input').isChecked()).toBe(false);
      expect(await page.getByRole('button', {name:'确认预约'}).isEnabled()).toBe(false);
    } finally { await page.close(); }
  });

  it('迟到的弹性结果不能覆盖已切换的固定时段', async () => {
    const page = await open({width:1280,height:900});
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    try {
      const pattern = '**/api/availability?*durationMinutes=*';
      await page.route(pattern, async route => {
        const response = await route.fetch();
        await hold;
        await route.fulfill({ response });
      });
      const pending = page.waitForRequest(pattern);
      await page.getByRole('button', {name:'查找方案'}).click();
      await pending;
      await page.getByRole('button', {name:'固定时段'}).click();
      await page.getByRole('button', {name:'查询座位'}).click();
      await page.locator('.seat').first().waitFor();
      const done = page.waitForResponse(pattern);
      release();
      await (await done).finished();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      expect(await page.locator('.seat').count()).toBe(16);
      expect(await page.locator('.booking-option').count()).toBe(0);
    } finally { release(); await page.close(); }
  });

  it('四小时范围中选择两小时的方案，提交内容、确认页与我的预约一致', async () => {
    const page = await open({width:1280,height:900});
    try {
      await page.getByRole('button', {name:'查找方案'}).click();
      await page.getByRole('button', {name:'选择 A01 14:30—16:30'}).click();
      expect(await page.locator('aside.card').innerText()).toContain('14:30 — 16:30');
      await page.locator('aside .check input').check();
      const posted = page.waitForResponse(r => r.url().endsWith('/api/reservations') && r.request().method() === 'POST');
      await page.getByRole('button', {name:'确认预约'}).click();
      const response = await posted;
      expect(response.status()).toBe(201);
      expect(response.request().postDataJSON()).toMatchObject({
        date:day, seatId:'R1-A01', start:'14:30', end:'16:30', needPower:true,
      });
      const { reservation } = await response.json();
      await page.getByRole('heading', {name:'预约成功'}).waitFor();
      expect(await page.locator('.modal').innerText()).toContain('16:30');
      expect(await page.locator('.modal').innerText()).toContain(reservation.id);
      await page.getByRole('button', {name:'查看我的预约'}).click();
      const record = page.locator('article.record').filter({hasText:'A01'}).filter({hasText:'14:30'});
      await record.waitFor();
      expect(await record.innerText()).toContain('16:30');
      const detail = page.waitForResponse(r => r.url().endsWith('/api/reservations/' + reservation.id));
      await record.getByRole('button', {name:'详情'}).click();
      expect((await detail).status()).toBe(200);
      await page.getByRole('heading', {name:'预约详情'}).waitFor();
      expect(await page.locator('.modal').innerText()).toContain('2 小时');
    } finally { await page.close(); }
  });
});
