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
  bjToTs,
} from '../src/neptune.js';
import {
  pickPowerOffRecord,
  bindUserByLink,
  loginUserByPin,
  runScheduledAutoCharge,
  buildUserDashboardState,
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

test('buildChargeParams sends money=7 for full balance while keeping physical port unchanged', () => {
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
  assert.equal(params.beforemoney, 699);
  assert.equal(params.port, '12');

  const paramsOneYuan = buildChargeParams({
    devaddress: '50559158',
    port: '05',
    beforemoney: 699,
    deviceInfo: {},
    areaId: 6,
    openId: 'test-open-id',
    amountMode: '100',
  });
  assert.equal(paramsOneYuan.money, 100);
  assert.equal(paramsOneYuan.beforemoney, 699);
  assert.equal(paramsOneYuan.port, '5');
});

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
});
