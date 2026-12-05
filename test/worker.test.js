import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import worker from '../src/worker.js';
import { encryptSecret, hashPin, signSession } from '../src/crypto.js';
import { bjToTs } from '../src/neptune.js';

const TEST_MASTER_KEY = 'worker-unit-test-master-key-at-least-32-chars';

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

function createSpyCtx() {
  const waitUntilPromises = [];
  return {
    waitUntilPromises,
    ctx: {
      waitUntil(promise) {
        waitUntilPromises.push(promise);
      },
    },
  };
}

/**
 * Strip JSONC `//` line comments and `/* ... *\/` block comments safely
 * without corrupting `//` inside string literals (e.g. "https://www.szlzxn.cn").
 */
function parseJsonc(raw) {
  const withoutComments = raw.replace(
    /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match) => (match.startsWith('"') ? match : '')
  );
  return JSON.parse(withoutComments.replace(/,\s*([}\]])/g, '$1'));
}

test('worker.fetch GET /api/health returns 200 ok:true and never calls ctx.waitUntil', async () => {
  const db = createMockD1();
  await db.prepare("INSERT INTO meta (k, v) VALUES ('last_cron_at', '1764972300000')").run();

  const { ctx, waitUntilPromises } = createSpyCtx();
  const env = {
    DB: db,
    MASTER_KEY: TEST_MASTER_KEY,
    INVITE_CODE: 'ZJU2026',
  };

  const res = await worker.fetch(new Request('https://charge.zikmars.top/api/health'), env, ctx);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.inviteRequired, true);
  assert.equal(body.lastCronAt, 1764972300000);
  assert.equal(waitUntilPromises.length, 0, 'HTTP /api/health must never call ctx.waitUntil');
});

test('authenticated worker.fetch GET /api/map-config succeeds and never calls ctx.waitUntil', async () => {
  const uid = 'u_map_tester_01';
  const token = await signSession(uid, TEST_MASTER_KEY, 3600);

  // Minimal mock D1 returning the authenticated user row
  const minimalDb = {
    prepare(sql) {
      return {
        bind(boundUid) {
          return {
            async first() {
              if (sql.includes('FROM users WHERE uid = ?') && boundUid === uid) {
                return {
                  uid,
                  area_id: '6',
                  employee_id: '100088',
                  nickname: '测试同学',
                };
              }
              return null;
            },
          };
        },
      };
    },
  };

  const { ctx, waitUntilPromises } = createSpyCtx();
  const env = {
    DB: minimalDb,
    MASTER_KEY: TEST_MASTER_KEY,
    AMAP_KEY: 'amap-js-test-key',
    AMAP_SECURITY_CODE: 'amap-sec-code',
  };

  const req = new Request('https://charge.zikmars.top/api/map-config', {
    headers: {
      Cookie: `np_sess=${encodeURIComponent(token)}`,
    },
  });

  const res = await worker.fetch(req, env, ctx);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, {
    ok: true,
    enabled: true,
    key: 'amap-js-test-key',
    securityJsCode: 'amap-sec-code',
  });
  assert.equal(waitUntilPromises.length, 0, 'HTTP /api/map-config must never call ctx.waitUntil');
});

test('handleApi 502 error logs safe structured JSON without leaking secrets or calling ctx.waitUntil', async (t) => {
  const db = createMockD1();
  const uid = 'u_err_logger_01';
  const secretOpenId = 'ouis3uSecretOpenIdNeverLogMe123456';
  const secretPin = '839201';
  const openIdEnc = await encryptSecret(secretOpenId, TEST_MASTER_KEY);
  const pinHash = await hashPin(secretPin, 2000);
  const now = Date.now();

  await db
    .prepare(
      `INSERT INTO users (uid, area_id, employee_id, nickname, open_id_enc, pin_hash, created_at, updated_at)
       VALUES (?, '6', '100099', '日志测试', ?, ?, ?, ?)`
    )
    .bind(uid, openIdEnc, pinHash, now, now)
    .run();

  const token = await signSession(uid, TEST_MASTER_KEY, 3600);
  const errorLogs = [];
  t.mock.method(console, 'error', (...args) => {
    errorLogs.push(args.join(' '));
  });
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('upstream gateway timeout');
  });

  const { ctx, waitUntilPromises } = createSpyCtx();
  const req = new Request('https://charge.zikmars.top/api/state', {
    headers: {
      Cookie: `np_sess=${encodeURIComponent(token)}`,
    },
  });

  const res = await worker.fetch(req, { DB: db, MASTER_KEY: TEST_MASTER_KEY }, ctx);
  assert.equal(res.status, 502);
  assert.equal(waitUntilPromises.length, 0, 'HTTP /api/state must never call ctx.waitUntil');
  assert.equal(errorLogs.length, 1);

  const parsed = JSON.parse(errorLogs[0]);
  assert.equal(parsed.level, 'error');
  assert.equal(parsed.route, '/api/state');
  assert.equal(parsed.uid, uid);
  assert.match(parsed.error, /upstream gateway timeout/);

  // Ensure sensitive values never appear in logs
  for (const sensitive of [TEST_MASTER_KEY, secretOpenId, secretPin, token]) {
    assert.ok(!errorLogs[0].includes(sensitive), 'error log must never leak sensitive material');
  }
});

test('worker.scheduled passes a cleanly resolving promise to ctx.waitUntil and logs structured JSON', async (t) => {
  const db = createMockD1();
  const infoLogs = [];
  const errorLogs = [];

  t.mock.method(Date, 'now', () => bjToTs(2026, 12, 6, 6, 5));
  t.mock.method(console, 'log', (...args) => {
    infoLogs.push(args.join(' '));
  });
  t.mock.method(console, 'error', (...args) => {
    errorLogs.push(args.join(' '));
  });

  const { ctx, waitUntilPromises } = createSpyCtx();
  const env = {
    DB: db,
    MASTER_KEY: TEST_MASTER_KEY,
  };

  await worker.scheduled({ cron: '5 22 * * *' }, env, ctx);
  assert.equal(waitUntilPromises.length, 1, 'scheduled() must pass exactly 1 promise to ctx.waitUntil');
  assert.equal(typeof waitUntilPromises[0]?.then, 'function');

  await assert.doesNotReject(waitUntilPromises[0]);
  assert.equal(errorLogs.length, 0);
  assert.equal(infoLogs.length, 1);

  const logged = JSON.parse(infoLogs[0]);
  assert.equal(logged.level, 'info');
  assert.equal(logged.event, 'scheduled_auto_charge');
  assert.equal(logged.cron, '5 22 * * *');
  assert.equal(logged.skipped, false);
  assert.equal(logged.processed, 0);
});

test('worker.scheduled catches failures inside ctx.waitUntil without unhandled rejection', async (t) => {
  const errorLogs = [];
  t.mock.method(Date, 'now', () => bjToTs(2026, 12, 6, 6, 5));
  t.mock.method(console, 'error', (...args) => {
    errorLogs.push(args.join(' '));
  });

  const brokenDb = {
    prepare() {
      throw new Error('D1 lease query failed');
    },
  };
  const { ctx, waitUntilPromises } = createSpyCtx();

  await worker.scheduled({ cron: '5 22 * * *' }, { DB: brokenDb, MASTER_KEY: TEST_MASTER_KEY }, ctx);
  assert.equal(waitUntilPromises.length, 1);
  await assert.doesNotReject(waitUntilPromises[0]);

  assert.equal(errorLogs.length, 1);
  const logged = JSON.parse(errorLogs[0]);
  assert.deepEqual(logged, {
    level: 'error',
    event: 'scheduled_auto_charge_failed',
    cron: '5 22 * * *',
    error: 'D1 lease query failed',
  });
});

test('wrangler.jsonc enables Workers Observability + Traces and configures expanded morning Crons', () => {
  const raw = fs.readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const config = parseJsonc(raw);

  assert.equal(config.observability?.enabled, true);
  assert.equal(config.observability?.traces?.enabled, true);
  assert.equal(config.vars?.NEPTUNE_BASE_URL, 'https://www.szlzxn.cn');
  assert.deepEqual(config.triggers?.crons, [
    '5,10,15,20,25,30,35,40,45,50,55 22 * * *',
    '0,15,30,45 23 * * *',
  ]);
});
