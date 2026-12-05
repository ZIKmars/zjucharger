import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import {
  encryptSecret,
  decryptSecret,
  hashPin,
  verifyPin,
  signSession,
  verifySession,
} from '../src/crypto.js';
import {
  parseNeptuneLink,
  getPortStatus,
  isPortFree,
  buildChargeParams,
  NeptuneClient,
  DEFAULT_CONFIRM_ATTEMPTS,
  bjToTs,
} from '../src/neptune.js';
import {
  computeDetectionWindow,
  pickPowerOffRecord,
  bindUserByLink,
  loginUserByPin,
  executeUserCharge,
  runScheduledAutoCharge,
  buildUserDashboardState,
  withCronLease,
} from '../src/service.js';

const TEST_MASTER_KEY = 'unit-test-master-secret-key-at-least-32-bytes';

test('AES-256-GCM encrypts and decrypts openId without leaking plaintext', async () => {
  const openId = 'ouis3uAbCdEfGhIjKlMnOpQrVkPU';
  const enc1 = await encryptSecret(openId, TEST_MASTER_KEY);
  const enc2 = await encryptSecret(openId, TEST_MASTER_KEY);

  assert.notEqual(enc1, enc2, 'random IV should produce distinct ciphertexts');
  assert.ok(!enc1.includes(openId), 'ciphertext must never contain plaintext openId');
  assert.equal(await decryptSecret(enc1, TEST_MASTER_KEY), openId);
  await assert.rejects(() => decryptSecret(enc1, 'wrong-master-key-at-least-16-chars'));
});

test('PBKDF2 PIN hash and HMAC session token verification', async () => {
  const hash = await hashPin('412607', 5000);
  assert.equal(await verifyPin('412607', hash), true);
  assert.equal(await verifyPin('123456', hash), false);

  const token = await signSession('u_abc123', TEST_MASTER_KEY, 60);
  assert.equal(await verifySession(token, TEST_MASTER_KEY), 'u_abc123');
  assert.equal(await verifySession(token + 'tamper', TEST_MASTER_KEY), null);
});

test('parseNeptuneLink handles messy chat text and hash URLs', () => {
  const raw =
    '给你我的链接：\nhttp://www.szlzxn.cn/wx/indexn.html?openId=ouis3u1234567890abcdef123456&areaid=6&employeeId=1063803#/pkg2/pages/mine\n谢谢！';
  const parsed = parseNeptuneLink(raw);
  assert.deepEqual(parsed, {
    openId: 'ouis3u1234567890abcdef123456',
    areaId: '6',
    employeeId: '1063803',
  });

  assert.throws(() => parseNeptuneLink('https://www.szlzxn.cn/wx/indexn.html?areaid=6'), /openId/);
});

test('1-based physical port maps to portstatur[N - 1] including port 12', () => {
  // 只有第 12 号物理口（下标 11）空闲，第 5 号口在充，第 6 号口空闲
  const portstatur = '111110111110';
  assert.equal(getPortStatus(portstatur, 1), '1');
  assert.equal(isPortFree(portstatur, 5), false, '5号物理口(下标4)正在充电');
  assert.equal(isPortFree(portstatur, 6), true, '6号物理口(下标5)空闲');
  assert.equal(isPortFree(portstatur, 12), true, '12号物理口(下标11)空闲，不能越界');
  assert.equal(getPortStatus(portstatur, 0), null);
  assert.equal(getPortStatus(portstatur, 13), null);
});

test('buildChargeParams handles measure=1/2/0 and keeps physical port unchanged', () => {
  assert.equal(DEFAULT_CONFIRM_ATTEMPTS, 12);

  // measure 缺省或为 1（电量计量模式，浙大 devtypeid=40 默认）
  const params = buildChargeParams({
    devaddress: '50559158',
    port: '12',
    beforemoney: 699,
    deviceInfo: {},
    areaId: 6,
    openId: 'test-open-id',
    amountMode: 'all',
  });
  assert.equal(params.money, 7);
  assert.equal(params.yuan7, 0);
  assert.equal(params.beforemoney, 699);
  assert.equal(params.port, '12');

  const paramsOneYuan = buildChargeParams({
    devaddress: '60459130',
    port: '05',
    beforemoney: 699,
    deviceInfo: { measure: 1 },
    areaId: 6,
    openId: 'test-open-id',
    amountMode: '100',
  });
  assert.equal(paramsOneYuan.money, 7);
  assert.equal(paramsOneYuan.yuan7, 1);
  assert.equal(paramsOneYuan.beforemoney, 699);
  assert.equal(paramsOneYuan.port, '5');

  const paramsTwoYuan = buildChargeParams({
    devaddress: '60459130',
    port: '08',
    beforemoney: 699,
    deviceInfo: { measure: '1' },
    areaId: 6,
    openId: 'test-open-id',
    amountMode: '200',
  });
  assert.equal(paramsTwoYuan.money, 7);
  assert.equal(paramsTwoYuan.yuan7, 2);

  const paramsNumericCents = buildChargeParams({
    devaddress: '60459130',
    port: '1',
    beforemoney: 699,
    deviceInfo: { measure: 1 },
    areaId: 6,
    openId: 'test-open-id',
    amountMode: 300,
  });
  assert.equal(paramsNumericCents.money, 7);
  assert.equal(paramsNumericCents.yuan7, 3);

  const paramsNumericYuan = buildChargeParams({
    devaddress: '60459130',
    port: '1',
    beforemoney: 699,
    deviceInfo: { measure: 1 },
    areaId: 6,
    openId: 'test-open-id',
    amountMode: 5,
  });
  assert.equal(paramsNumericYuan.money, 7);
  assert.equal(paramsNumericYuan.yuan7, 5);

  // measure = 2 (mergeMeterage)
  assert.deepEqual(
    pickMoneyYuan7(buildChargeParams({ devaddress: '1', port: '1', beforemoney: 500, deviceInfo: { measure: 2 }, areaId: 6, openId: 'o', amountMode: 'all' })),
    { money: 5, yuan7: 59 }
  );
  assert.deepEqual(
    pickMoneyYuan7(buildChargeParams({ devaddress: '1', port: '1', beforemoney: 500, deviceInfo: { measure: 2 }, areaId: 6, openId: 'o', amountMode: '100' })),
    { money: 1, yuan7: 59 }
  );
  assert.deepEqual(
    pickMoneyYuan7(buildChargeParams({ devaddress: '1', port: '1', beforemoney: 500, deviceInfo: { measure: 2 }, areaId: 6, openId: 'o', amountMode: '200' })),
    { money: 2, yuan7: 59 }
  );

  // measure = 0 (dollarCharge)
  assert.deepEqual(
    pickMoneyYuan7(buildChargeParams({ devaddress: '1', port: '1', beforemoney: 500, deviceInfo: { measure: 0 }, areaId: 6, openId: 'o', amountMode: 'all' })),
    { money: 7, yuan7: 0 }
  );
  assert.deepEqual(
    pickMoneyYuan7(buildChargeParams({ devaddress: '1', port: '1', beforemoney: 500, deviceInfo: { measure: 0 }, areaId: 6, openId: 'o', amountMode: '100' })),
    { money: 1, yuan7: 0 }
  );
  assert.deepEqual(
    pickMoneyYuan7(buildChargeParams({ devaddress: '1', port: '1', beforemoney: 500, deviceInfo: { measure: 0 }, areaId: 6, openId: 'o', amountMode: '200' })),
    { money: 2, yuan7: 0 }
  );
});

function pickMoneyYuan7(p) {
  return { money: p.money, yuan7: p.yuan7 };
}

test('beginCharge polls with same msgflag until 4G hardware responds', async () => {
  const calls = [];
  let confirmRound = 0;

  const fakeFetch = async (url, init) => {
    const body = new URLSearchParams(String(init.body));
    calls.push({ url, params: Object.fromEntries(body.entries()) });

    if (!body.has('msgflag')) {
      return new Response(JSON.stringify({ success: true, obj: 'FLAG_9988' }));
    }
    confirmRound += 1;
    if (confirmRound < 3) {
      return new Response(JSON.stringify({ success: false, msg: '设备无响应' }));
    }
    return new Response(JSON.stringify({ success: true, msg: '启动成功' }));
  };

  const client = new NeptuneClient({
    openId: 'ouis3u1234567890abcdef123456',
    areaId: '6',
    employeeId: '1063803',
    fetchImpl: fakeFetch,
    sleepImpl: async () => {},
  });

  const res = await client.beginCharge({
    devaddress: '50559158',
    port: '12',
    beforemoney: 699,
    deviceInfo: {},
    amountMode: 'all',
  });

  assert.equal(res.success, true);
  assert.equal(res.attempts, 3);
  assert.equal(calls.length, 4, '1 initial + 3 confirmation calls');
  assert.equal(calls[1].params.msgflag, 'FLAG_9988');
  assert.equal(calls[3].params.msgflag, 'FLAG_9988');
});

test('pickPowerOffRecord smart mode catches midnight power-off mislabeled as endtype=1', () => {
  const winStart = bjToTs(2026, 11, 27, 22, 0);
  const winEnd = bjToTs(2026, 11, 28, 4, 0);

  const logs = [
    // 00:06 被断电切断，仅充 77 分钟，但平台标成 endtype=1（正常结束）
    {
      devaddress: '50559158',
      devport: 5,
      begindt: '20261127224900',
      enddt: bjToTs(2026, 11, 28, 0, 6),
      chargetime: 77,
      endtype: 1,
    },
    // 23:10 充满自停（endtype=2），不应误判为断电
    {
      devaddress: '50559158',
      devport: 3,
      begindt: '20261127180000',
      enddt: bjToTs(2026, 11, 27, 23, 10),
      chargetime: 310,
      endtype: 2,
    },
  ];

  const strictHit = pickPowerOffRecord(logs, winStart, winEnd, 'strict');
  assert.equal(strictHit.record, null, 'strict 模式会漏掉 endtype=1 的凌晨断电');

  const smartHit = pickPowerOffRecord(logs, winStart, winEnd, 'smart');
  assert.ok(smartHit.record, 'smart 模式应命中 00:06 的未充满中断记录');
  assert.equal(smartHit.record.devport, 5);
});

/** 用 Node 内置 SQLite 模拟 Cloudflare D1 接口，验证真实 SQL 语句与多用户隔离 */
function createMockD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));

  function makeStmt(sql, boundArgs = []) {
    return {
      bind(...args) {
        return makeStmt(sql, args);
      },
      async first() {
        const stmt = sqlite.prepare(sql);
        return stmt.get(...boundArgs) ?? null;
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        return { results: stmt.all(...boundArgs) };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...boundArgs);
        return { success: true, meta: { changes: Number(info.changes) } };
      },
    };
  }

  return {
    prepare: (sql) => makeStmt(sql),
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
}

test('End-to-end multi-user D1 bind, anti-spoofing, 06:05 cron, and anti-duplicate lock', async () => {
  const db = createMockD1();
  const chargeOrders = [];

  const fakeNeptuneFetch = async (url, init) => {
    const body = new URLSearchParams(String(init.body));
    if (url.endsWith('/wxn/getUserInfo')) {
      const oid = body.get('openId');
      if (oid === 'openId_user_A_valid_1234567890') {
        return new Response(
          JSON.stringify({
            success: true,
            obj: { employeeid: '100001', areaid: 6, nickname: '张三', readyaccountmoney: 850 },
          })
        );
      }
      if (oid === 'openId_user_B_valid_1234567890') {
        return new Response(
          JSON.stringify({
            success: true,
            obj: { employeeid: '100002', areaid: 6, nickname: '李四', readyaccountmoney: 500 },
          })
        );
      }
      // 伪造/错配的 openId 返回另一个人的 employeeid
      return new Response(
        JSON.stringify({
          success: true,
          obj: { employeeid: '999999', areaid: 6, nickname: '陌生人', readyaccountmoney: 200 },
        })
      );
    }

    if (url.endsWith('/wxn/getChargeLog')) {
      const eid = body.get('employeeid');
      if (eid === '100001') {
        return new Response(
          JSON.stringify({
            success: true,
            obj: [
              {
                devaddress: '50559158',
                devport: 12, // 专门测试 12 号物理端口
                begindt: '20261127225000',
                enddt: bjToTs(2026, 11, 28, 0, 5),
                chargetime: 75,
                eleconsum: 260,
                consumemoney: 30,
                endtype: 1, // 平台误标为正常结束的凌晨断电
              },
            ],
          })
        );
      }
      return new Response(JSON.stringify({ success: true, obj: [] }));
    }

    if (url.endsWith('/wxn/getDeviceInfo')) {
      return new Response(
        JSON.stringify({
          success: true,
          obj: {
            devaddress: '50559158',
            devdescript: '紫金港A座车棚',
            portSize: 12,
            portstatur: '111111111110', // 前 11 个全满，唯独 12 号口空闲
            workTime: '06:00-24:00',
          },
        })
      );
    }

    if (url.endsWith('/wxn/isChargeing')) {
      return new Response(JSON.stringify({ success: true, obj: null }));
    }

    if (url.endsWith('/wxn/beginCharge')) {
      if (!body.has('msgflag')) {
        return new Response(JSON.stringify({ success: true, obj: 'MSG_OK_1' }));
      }
      chargeOrders.push(Object.fromEntries(body.entries()));
      return new Response(JSON.stringify({ success: true, msg: '充电成功' }));
    }

    throw new Error(`Unexpected URL: ${url}`);
  };

  // 1. 假 openId（与链接中 employeeId 不一致）必须被拒绝且不写库
  await assert.rejects(
    () =>
      bindUserByLink({
        db,
        masterKey: TEST_MASTER_KEY,
        rawLink: 'http://www.szlzxn.cn/wx/indexn.html?openId=fake_openId_000000000000000&areaid=6&employeeId=100001',
        pin: '123456',
        fetchImpl: fakeNeptuneFetch,
      }),
    /不一致/
  );

  // 2. 用户 A 与用户 B 各自绑定成功
  const userA = await bindUserByLink({
    db,
    masterKey: TEST_MASTER_KEY,
    rawLink: 'http://www.szlzxn.cn/wx/indexn.html?openId=openId_user_A_valid_1234567890&areaid=6&employeeId=100001',
    pin: '111111',
    fetchImpl: fakeNeptuneFetch,
  });
  const userB = await bindUserByLink({
    db,
    masterKey: TEST_MASTER_KEY,
    rawLink: 'http://www.szlzxn.cn/wx/indexn.html?openId=openId_user_B_valid_1234567890&areaid=6&employeeId=100002',
    pin: '222222',
    fetchImpl: fakeNeptuneFetch,
  });

  // 3. 口令隔离校验：A 的口令不能登录 B
  await assert.rejects(() => loginUserByPin({ db, employeeId: '100002', pin: '111111' }));
  const loggedA = await loginUserByPin({ db, employeeId: '100001', pin: '111111' });
  assert.equal(loggedA.uid, userA.uid);

  // 4. 早上 06:05 Cron 自动续充：A 命中 12 号口成功下单 1 次，B 无断电记录跳过
  const cron0605 = bjToTs(2026, 11, 28, 6, 5);
  const cronRes1 = await runScheduledAutoCharge({
    db,
    masterKey: TEST_MASTER_KEY,
    nowMs: cron0605,
    fetchImpl: fakeNeptuneFetch,
    sleepImpl: async () => {},
  });
  assert.equal(cronRes1.processed, 2);
  assert.equal(chargeOrders.length, 1);
  assert.equal(chargeOrders[0].port, '12');
  assert.equal(chargeOrders[0].money, '7');
  assert.equal(chargeOrders[0].beforemoney, '850');

  // 5. 早上 06:10 第二轮 Cron 触发：由于当天防重锁生效，绝不重复给 A 下第二单
  const cron0610 = bjToTs(2026, 11, 28, 6, 10);
  const cronRes2 = await runScheduledAutoCharge({
    db,
    masterKey: TEST_MASTER_KEY,
    nowMs: cron0610,
    fetchImpl: fakeNeptuneFetch,
    sleepImpl: async () => {},
  });
  assert.equal(cronRes2.processed, 0);
  assert.equal(chargeOrders.length, 1, '当天不得重复扣费下单');

  // 6. 数据隔离校验：B 的控制台看不到 A 的记录与设备
  const rowB = await db.prepare('SELECT * FROM users WHERE uid = ?').bind(userB.uid).first();
  const stateB = await buildUserDashboardState({
    db,
    userRow: rowB,
    masterKey: TEST_MASTER_KEY,
    fetchImpl: fakeNeptuneFetch,
  });
  assert.equal(stateB.account.employeeId, '100002');
  assert.equal(stateB.runs.length, 1);
  assert.equal(stateB.runs[0].result, 'no_record');
  assert.equal(stateB.scheduler.cronScheduleDesc, '每天 06:05～06:55（每 5 分钟）+ 07:00～07:45 兜底补跑');
});

test('getActiveCharge normalizes null, array, and object responses; beginCharge stops on fatal errors and maps 02 to balance_low', async () => {
  // 1) getActiveCharge 响应形态归一化
  const mkClient = (payload) =>
    new NeptuneClient({
      openId: 'ouis3u1234567890abcdef123456',
      areaId: '6',
      fetchImpl: async () => new Response(JSON.stringify(payload)),
      sleepImpl: async () => {},
    });

  assert.equal(await mkClient({ success: true, obj: null }).getActiveCharge(), null);
  assert.equal(await mkClient({ success: true, obj: [] }).getActiveCharge(), null);
  assert.deepEqual(
    await mkClient({ success: true, obj: [{ devaddress: '50559158', devport: 5 }] }).getActiveCharge(),
    { devaddress: '50559158', devport: 5 }
  );
  assert.deepEqual(
    await mkClient({ success: true, obj: { devaddress: '60459130', devport: '03' } }).getActiveCharge(),
    { devaddress: '60459130', devport: '03' }
  );

  // 2) step1 返回 '02' -> 立即识别为 balance_low
  const step1LowClient = new NeptuneClient({
    openId: 'ouis3u1234567890abcdef123456',
    areaId: '6',
    fetchImpl: async () => new Response(JSON.stringify({ success: false, msg: '02' })),
    sleepImpl: async () => {},
  });
  const res02Step1 = await step1LowClient.beginCharge({
    devaddress: '60459130',
    port: '3',
    beforemoney: 150,
    deviceInfo: {},
  });
  assert.equal(res02Step1.success, false);
  assert.equal(res02Step1.code, 'balance_low');
  assert.equal(res02Step1.stage, 1);
  assert.equal(res02Step1.attempts, 0);
  assert.match(res02Step1.msg, /预扣门槛/);

  // 3) step2 返回 '02' -> 立即停止轮询并标记 balance_low
  let calls02Step2 = 0;
  const step2LowClient = new NeptuneClient({
    openId: 'ouis3u1234567890abcdef123456',
    areaId: '6',
    fetchImpl: async (_url, init) => {
      calls02Step2 += 1;
      const body = new URLSearchParams(String(init.body));
      if (!body.has('msgflag')) {
        return new Response(JSON.stringify({ success: true, obj: 'FLAG_02' }));
      }
      return new Response(JSON.stringify({ success: false, msg: ' 02 ' }));
    },
    sleepImpl: async () => {},
  });
  const res02Step2 = await step2LowClient.beginCharge({
    devaddress: '60459130',
    port: '3',
    beforemoney: 150,
    deviceInfo: {},
  });
  assert.equal(res02Step2.success, false);
  assert.equal(res02Step2.code, 'balance_low');
  assert.equal(res02Step2.stage, 2);
  assert.equal(res02Step2.attempts, 1);
  assert.equal(calls02Step2, 2);

  // 4) step2 返回确定性失败（如「系统异常！」）-> 第 1 次确认后立即终止，绝不傻等 12 次
  let fatalCalls = 0;
  const fatalClient = new NeptuneClient({
    openId: 'ouis3u1234567890abcdef123456',
    areaId: '6',
    fetchImpl: async (_url, init) => {
      fatalCalls += 1;
      const body = new URLSearchParams(String(init.body));
      if (!body.has('msgflag')) {
        return new Response(JSON.stringify({ success: true, obj: 'FLAG_ERR' }));
      }
      return new Response(JSON.stringify({ success: false, msg: '系统异常！' }));
    },
    sleepImpl: async () => {},
  });
  const resFatal = await fatalClient.beginCharge({
    devaddress: '60459130',
    port: '3',
    beforemoney: 500,
    deviceInfo: {},
  });
  assert.equal(resFatal.success, false);
  assert.equal(resFatal.msg, '系统异常！');
  assert.equal(resFatal.attempts, 1);
  assert.equal(fatalCalls, 2, 'should break immediately on non-设备无响应 error');
});

test('computeDetectionWindow handles 00:00~04:00, degenerate 00:00~00:00, and 22:00~04:00', () => {
  const nowMs = bjToTs(2026, 12, 1, 6, 5);

  // 00:00 ~ 04:00 均在当天凌晨，不能误变成昨晚 22:00
  const earlyWin = computeDetectionWindow(nowMs, '00:00', '04:00');
  assert.equal(earlyWin.winStart, bjToTs(2026, 12, 1, 0, 0));
  assert.equal(earlyWin.winEnd, bjToTs(2026, 12, 1, 4, 0));

  // 00:30 ~ 04:00
  const earlyHalf = computeDetectionWindow(nowMs, '00:30', '04:00');
  assert.equal(earlyHalf.winStart, bjToTs(2026, 12, 1, 0, 30));
  assert.equal(earlyHalf.winEnd, bjToTs(2026, 12, 1, 4, 0));

  // 00:00 ~ 00:00 退化窗口回退为昨晚 22:00 ~ 今晨 04:00
  const degenWin = computeDetectionWindow(nowMs, '00:00', '00:00');
  assert.equal(degenWin.winStart, bjToTs(2026, 11, 30, 22, 0));
  assert.equal(degenWin.winEnd, bjToTs(2026, 12, 1, 4, 0));

  // 常规跨夜 22:00 ~ 04:00
  const stdWin = computeDetectionWindow(nowMs, '22:00', '04:00');
  assert.equal(stdWin.winStart, bjToTs(2026, 11, 30, 22, 0));
  assert.equal(stdWin.winEnd, bjToTs(2026, 12, 1, 4, 0));
});

test('Active-order skip, delayed-ACK recovery, 02 low-balance done state, and dryRun yuan7 preview', async () => {
  const db = createMockD1();
  let activeChargeState = null;
  let beginChargeMode = 'timeout'; // 'timeout' | '02' | 'ok'

  const fakeFetch = async (url, init) => {
    const body = new URLSearchParams(String(init.body));
    if (url.endsWith('/wxn/getUserInfo')) {
      return new Response(
        JSON.stringify({
          success: true,
          obj: { employeeid: '200001', areaid: 6, nickname: '王五', readyaccountmoney: 150 },
        })
      );
    }
    if (url.endsWith('/wxn/getChargeLog')) {
      return new Response(
        JSON.stringify({
          success: true,
          obj: [
            {
              devaddress: '60459130',
              devport: '03',
              begindt: '20261204225000',
              enddt: bjToTs(2026, 12, 5, 0, 8),
              chargetime: 78,
              eleconsum: 210,
              consumemoney: 30,
              endtype: 39,
            },
          ],
        })
      );
    }
    if (url.endsWith('/wxn/isChargeing')) {
      if (activeChargeState === 'throw') {
        throw new Error('transient network blip');
      }
      return new Response(JSON.stringify({ success: true, obj: activeChargeState }));
    }
    if (url.endsWith('/wxn/getDeviceInfo')) {
      return new Response(
        JSON.stringify({
          success: true,
          obj: {
            devaddress: '60459130',
            devdescript: '玉泉教七车棚',
            portSize: 12,
            portstatur: '000000000000',
            measure: 1,
          },
        })
      );
    }
    if (url.endsWith('/wxn/beginCharge')) {
      if (beginChargeMode === '02') {
        return new Response(JSON.stringify({ success: false, msg: '02' }));
      }
      if (!body.has('msgflag')) {
        return new Response(JSON.stringify({ success: true, obj: 'MSG_DELAY_1' }));
      }
      if (beginChargeMode === 'timeout') {
        // 模拟第 3 次轮询时硬件其实已启动成功，但接口回执仍报「设备无响应」
        activeChargeState = { devaddress: '60459130', devport: '03' };
        return new Response(JSON.stringify({ success: false, msg: '设备无响应' }));
      }
      return new Response(JSON.stringify({ success: true, msg: '充电成功' }));
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const bound = await bindUserByLink({
    db,
    masterKey: TEST_MASTER_KEY,
    rawLink: 'https://www.szlzxn.cn/wx/indexn.html?openId=openId_user_C_valid_1234567890&areaid=6&employeeId=200001',
    pin: '333333',
    fetchImpl: fakeFetch,
  });

  // 1) dryRun 预览文案准确展示 money=7, yuan7=1
  const userRow1 = await db.prepare('SELECT * FROM users WHERE uid = ?').bind(bound.uid).first();
  const dryRes = await executeUserCharge({
    db,
    userRow: userRow1,
    masterKey: TEST_MASTER_KEY,
    triggerType: 'detect',
    dryRun: true,
    amountModeOverride: '100',
    nowMs: bjToTs(2026, 12, 5, 6, 5),
    fetchImpl: fakeFetch,
    sleepImpl: async () => {},
  });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.result, 'dry_run');
  assert.match(dryRes.message, /money=7, yuan7=1/);

  // 2) 当 /wxn/isChargeing 已有在充订单时，直接返回 already 并跳过下单
  activeChargeState = { devaddress: '60459130', devport: '03' };
  const alreadyRes = await executeUserCharge({
    db,
    userRow: userRow1,
    masterKey: TEST_MASTER_KEY,
    triggerType: 'manual',
    nowMs: bjToTs(2026, 12, 5, 6, 5),
    fetchImpl: fakeFetch,
    sleepImpl: async () => {},
  });
  assert.equal(alreadyRes.ok, true);
  assert.equal(alreadyRes.result, 'already');
  assert.match(alreadyRes.message, /设备 60459130 · 3 号口/);

  // 3) 预扣门槛 '02' 在 Cron 下单次即置为 sched_state='done' + last_result='balance_low'，不重试 9 次
  activeChargeState = 'throw'; // 同时验证下单前 isChargeing 瞬时报错不会中断充电流程
  beginChargeMode = '02';
  const cronDay1 = bjToTs(2026, 12, 5, 6, 5);
  const cronLowRes = await runScheduledAutoCharge({
    db,
    masterKey: TEST_MASTER_KEY,
    nowMs: cronDay1,
    fetchImpl: fakeFetch,
    sleepImpl: async () => {},
  });
  assert.equal(cronLowRes.processed, 1);
  assert.equal(cronLowRes.summary[0].result, 'balance_low');
  const afterLow = await db.prepare('SELECT * FROM users WHERE uid = ?').bind(bound.uid).first();
  assert.equal(afterLow.sched_state, 'done');
  assert.equal(afterLow.last_result, 'balance_low');

  // 4) 硬件延迟回执恢复：beginCharge 全程「设备无响应」，但兜底 isChargeing 查到同设备在充 -> 记为 success
  await db
    .prepare("UPDATE users SET sched_day = '', sched_state = 'idle', sched_attempts = 0 WHERE uid = ?")
    .bind(bound.uid)
    .run();
  activeChargeState = null;
  beginChargeMode = 'timeout';
  const delayedRes = await runScheduledAutoCharge({
    db,
    masterKey: TEST_MASTER_KEY,
    nowMs: bjToTs(2026, 12, 5, 6, 15),
    fetchImpl: fakeFetch,
    sleepImpl: async () => {},
  });
  assert.equal(delayedRes.processed, 1);
  assert.equal(delayedRes.summary[0].result, 'success');
  const afterDelayed = await db.prepare('SELECT * FROM users WHERE uid = ?').bind(bound.uid).first();
  assert.equal(afterDelayed.sched_state, 'done');
  assert.equal(afterDelayed.last_success_day, '20261205');
});

test('1-subrequest auto no_record fast path, month-boundary terms, and 34-user Cron subrequest cap', async () => {
  const db = createMockD1();
  const calledEndpoints = [];

  const fakeFetch = async (url, init) => {
    const body = new URLSearchParams(String(init.body));
    const path = new URL(url).pathname;
    calledEndpoints.push({ path, params: Object.fromEntries(body.entries()) });

    if (path === '/wxn/getUserInfo') {
      const oid = body.get('openId') || '';
      const eid = oid.replace('openId_fast_user_', '').slice(0, 6);
      return new Response(
        JSON.stringify({
          success: true,
          obj: { employeeid: eid, areaid: 6, nickname: `U${eid}`, readyaccountmoney: 600 },
        })
      );
    }
    if (path === '/wxn/getChargeLog') {
      return new Response(JSON.stringify({ success: true, obj: [] }));
    }
    if (path === '/wxn/isChargeing') {
      return new Response(JSON.stringify({ success: true, obj: null }));
    }
    throw new Error(`Unexpected path: ${path}`);
  };

  // 创建 36 位开启自动续充的空闲用户
  for (let i = 1; i <= 36; i++) {
    const eid = String(300000 + i);
    const padOid = `openId_fast_user_${eid}_abcdefghij`;
    await bindUserByLink({
      db,
      masterKey: TEST_MASTER_KEY,
      rawLink: `https://www.szlzxn.cn/wx/indexn.html?openId=${padOid}&areaid=6&employeeId=${eid}`,
      pin: '654321',
      fetchImpl: fakeFetch,
    });
  }

  calledEndpoints.length = 0;

  // 在每月 2 号（2026-12-02 06:05，窗口 22:00~04:00 起点在 12-01，不跨月）：
  // 每位无记录用户仅产生 1 次 getChargeLog 请求，绝不调 getUserInfo 且不查 202611！
  const cronRes = await runScheduledAutoCharge({
    db,
    masterKey: TEST_MASTER_KEY,
    nowMs: bjToTs(2026, 12, 2, 6, 5),
    fetchImpl: fakeFetch,
    sleepImpl: async () => {},
  });

  assert.equal(cronRes.processed, 34, 'single Cron tick stops at MAX_CRON_SUBREQUESTS = 34');
  assert.equal(cronRes.subrequests, 34, '1 subrequest per idle user');
  assert.equal(calledEndpoints.length, 34);
  assert.ok(calledEndpoints.every((c) => c.path === '/wxn/getChargeLog' && c.params.term === '202612'));

  // 5 分钟后下一轮 Cron 无缝处理剩余 2 位用户
  calledEndpoints.length = 0;
  const cronResNext = await runScheduledAutoCharge({
    db,
    masterKey: TEST_MASTER_KEY,
    nowMs: bjToTs(2026, 12, 2, 6, 10),
    fetchImpl: fakeFetch,
    sleepImpl: async () => {},
  });
  assert.equal(cronResNext.processed, 2);
  assert.equal(cronResNext.subrequests, 2);

  // 验证月初 1 号（2026-12-01 06:05）跨月窗口 vs 凌晨同日窗口的账单月份查询：
  // u1 默认 22:00~04:00 跨入 11 月 -> 查 202612 + 202611（2 次）；u2 设为 00:00~04:00 仍在 12 月 1 日 -> 仅查 202612（1 次）
  const firstTwo = await db.prepare('SELECT * FROM users ORDER BY employee_id ASC LIMIT 2').all();
  await db.prepare("UPDATE users SET window_start = '00:00', window_end = '04:00' WHERE uid = ?").bind(firstTwo.results[1].uid).run();

  calledEndpoints.length = 0;
  await executeUserCharge({
    db,
    userRow: firstTwo.results[0],
    masterKey: TEST_MASTER_KEY,
    triggerType: 'auto',
    nowMs: bjToTs(2026, 12, 1, 6, 5),
    fetchImpl: fakeFetch,
    sleepImpl: async () => {},
  });
  assert.deepEqual(
    calledEndpoints.map((c) => c.params.term),
    ['202612', '202611']
  );

  calledEndpoints.length = 0;
  const rowEarly = await db.prepare('SELECT * FROM users WHERE uid = ?').bind(firstTwo.results[1].uid).first();
  await executeUserCharge({
    db,
    userRow: rowEarly,
    masterKey: TEST_MASTER_KEY,
    triggerType: 'auto',
    nowMs: bjToTs(2026, 12, 1, 6, 5),
    fetchImpl: fakeFetch,
    sleepImpl: async () => {},
  });
  assert.deepEqual(
    calledEndpoints.map((c) => c.params.term),
    ['202612']
  );
});

test('withCronLease only releases its own lease token and never clobbers a newer holder', async () => {
  const db = createMockD1();
  let releaseHolderA;
  const holderAGate = new Promise((resolve) => {
    releaseHolderA = resolve;
  });

  // 1) Holder A 在 t=1000s 获取租约（有效期至 1240.000）
  const promiseA = withCronLease(db, 1000, async () => {
    await holderAGate;
    return 'A_done';
  });

  // 给微任务一点时间让 A 完成 INSERT
  await new Promise((r) => setTimeout(r, 10));

  // 2) t=1100s 时租约未过期，并发请求被拒绝
  const contended = await withCronLease(db, 1100, async () => 'should_not_run');
  assert.deepEqual(contended, { skipped: true, reason: 'lease_held' });

  // 3) t=1250s（超过 240s 租期）时 A 仍卡住，Holder B 合法接管租约（有效期至 1490.000）
  let releaseHolderB;
  const holderBGate = new Promise((resolve) => {
    releaseHolderB = resolve;
  });
  const promiseB = withCronLease(db, 1250, async () => {
    await holderBGate;
    return 'B_done';
  });
  await new Promise((r) => setTimeout(r, 10));

  // 4) 此时 A 终于结束执行 finally —— 绝不能把 B 的 1490.000 租约清零！
  releaseHolderA();
  assert.equal(await promiseA, 'A_done');

  const leaseRowWhileBActive = await db.prepare("SELECT v FROM meta WHERE k = 'cron_lease'").first();
  assert.equal(leaseRowWhileBActive.v, '1490.000', 'Holder B lease must survive Holder A finally');

  // 第三方 C 在 t=1260s 尝试抢锁必须仍然被挡住
  const contendedC = await withCronLease(db, 1260, async () => 'C_should_not_run');
  assert.deepEqual(contendedC, { skipped: true, reason: 'lease_held' });

  // 5) B 正常完成后释放自己的租约
  releaseHolderB();
  assert.equal(await promiseB, 'B_done');
  const leaseRowAfterB = await db.prepare("SELECT v FROM meta WHERE k = 'cron_lease'").first();
  assert.equal(leaseRowAfterB.v, '0');
});
