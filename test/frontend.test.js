import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const APP_JS_SOURCE = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

const INITIAL_HIDDEN_IDS = new Set([
  'gate',
  'invite-wrap',
  'login-form',
  'app',
  'alert-banner',
  'quick-dev-row',
  'devid-err',
  'station-inspector',
  'socket-action-box',
  'view-charge',
  'reserve-panel',
  'btn-jump-my-station',
  'stepper',
  'verdict',
  'verdict-actions',
  'btn-fallback-reserve',
  'view-logs',
  'bills-list',
  'confirm-modal',
  'settings-modal',
]);

function createClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...tokens) {
      for (const t of tokens) {
        if (t) set.add(t);
      }
    },
    remove(...tokens) {
      for (const t of tokens) {
        set.delete(t);
      }
    },
    contains(token) {
      return set.has(token);
    },
    toggle(token, force) {
      if (force === undefined) {
        if (set.has(token)) {
          set.delete(token);
          return false;
        }
        set.add(token);
        return true;
      }
      if (force) {
        set.add(token);
        return true;
      }
      set.delete(token);
      return false;
    },
    toArray() {
      return [...set];
    },
  };
}

function createStubElement(id = '', initialClasses = []) {
  const listeners = new Map();
  const classList = createClassList(initialClasses);
  let htmlValue = '';
  let parsedTiles = [];

  return {
    id,
    textContent: '',
    get innerHTML() {
      return htmlValue;
    },
    set innerHTML(val) {
      htmlValue = String(val || '');
      parsedTiles = [];
      if (id === 'controllers-stack') {
        const btnRegex = /<button\b([^>]*)>/g;
        let m;
        while ((m = btnRegex.exec(htmlValue)) !== null) {
          const attrs = m[1];
          const clsMatch = attrs.match(/class="([^"]*)"/);
          const classes = clsMatch ? clsMatch[1].trim().split(/\s+/).filter(Boolean) : [];
          const tile = createStubElement('', classes);
          tile.disabled = /\bdisabled\b/.test(attrs);
          for (const dm of attrs.matchAll(/data-([a-z0-9_-]+)="([^"]*)"/gi)) {
            tile.dataset[dm[1]] = dm[2];
          }
          parsedTiles.push(tile);
        }
      }
    },
    value: '',
    href: '',
    src: '',
    async: false,
    checked: false,
    disabled: false,
    hidden: INITIAL_HIDDEN_IDS.has(id),
    dataset: {},
    classList,
    get className() {
      return classList.toArray().join(' ');
    },
    set className(val) {
      for (const existing of classList.toArray()) classList.remove(existing);
      for (const tok of String(val || '').split(/\s+/).filter(Boolean)) {
        classList.add(tok);
      }
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    async dispatch(type, event = {}) {
      const list = listeners.get(type) || [];
      for (const fn of list) {
        await fn({ preventDefault() {}, target: this, ...event });
      }
    },
    querySelectorAll(sel) {
      if (id === 'controllers-stack' && parsedTiles.length) {
        if (sel === '.socket-tile.free, .socket-tile.offline') {
          return parsedTiles.filter((t) => t.classList.contains('free') || t.classList.contains('offline'));
        }
        if (sel === '.socket-tile.is-selected') {
          return parsedTiles.filter((t) => t.classList.contains('is-selected'));
        }
        return parsedTiles;
      }
      return [];
    },
    querySelector() {
      return null;
    },
    focus() {},
    remove() {},
  };
}

function makeBaseState(overrides = {}) {
  const base = {
    ok: true,
    now: '2026-12-05 07:00:00',
    account: {
      uid: 'u_test_1',
      name: '测试同学',
      areaId: '6',
      employeeId: '1063803',
      balance: 680,
    },
    settings: {
      autoEnabled: true,
      autoTime: '06:05',
      matchMode: 'smart',
      amountMode: 'all',
      windowStart: '22:00',
      windowEnd: '04:00',
    },
    scheduler: {
      today: '2026-12-05',
      state: 'idle',
      attempts: 0,
      maxAttempts: 9,
      lastAttemptAt: 0,
      lastSuccessDay: '',
      succeededToday: false,
      lastResult: '',
      lastMessage: '',
      cronScheduleDesc: '每天 06:05～06:55（每 5 分钟）+ 07:00～07:45 兜底补跑',
    },
    device: {
      address: '50559158',
      name: '紫金港白沙车棚',
      workTime: '06:00-24:00',
      portSize: 12,
      free: 4,
      busy: 8,
      fault: 0,
      price: 0.52,
      ports: [],
    },
    myPort: 5,
    latestRecord: null,
    reservation: null,
    month: {
      count: 6,
      minutes: 920,
      kwh: 3.4,
      cost: 1.77,
    },
    records: [],
    runs: [],
  };

  return {
    ...base,
    ...overrides,
    account: { ...base.account, ...(overrides.account || {}) },
    settings: { ...base.settings, ...(overrides.settings || {}) },
    scheduler: { ...base.scheduler, ...(overrides.scheduler || {}) },
    month: { ...base.month, ...(overrides.month || {}) },
  };
}

async function flushAsyncTurns(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function bootAppInVm(initialStateOverrides = {}, customHandlers = {}) {
  let statePayload = makeBaseState(initialStateOverrides);
  const apiCalls = [];

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      const initCls = id === 'hud-dot' ? ['status-dot'] : [];
      elements.set(id, createStubElement(id, initCls));
    }
    return elements.get(id);
  };

  const selectorLists = {
    '#gate-tabs .seg-item': [
      Object.assign(createStubElement('', ['seg-item', 'is-active']), { dataset: { tab: 'bind' } }),
      Object.assign(createStubElement('', ['seg-item']), { dataset: { tab: 'login' } }),
    ],
    '#dock-tabs .seg-item': [
      Object.assign(createStubElement('', ['seg-item', 'is-active']), { dataset: { dtab: 'stations' } }),
      Object.assign(createStubElement('', ['seg-item']), { dataset: { dtab: 'charge' } }),
      Object.assign(createStubElement('', ['seg-item']), { dataset: { dtab: 'logs' } }),
    ],
    '#mode-seg .seg-item': [
      Object.assign(createStubElement('', ['seg-item', 'is-active']), { dataset: { mode: 'smart' } }),
      Object.assign(createStubElement('', ['seg-item']), { dataset: { mode: 'strict' } }),
      Object.assign(createStubElement('', ['seg-item']), { dataset: { mode: 'loose' } }),
    ],
    '#amount-seg .seg-item': [
      Object.assign(createStubElement('', ['seg-item', 'is-active']), { dataset: { amount: 'all' } }),
      Object.assign(createStubElement('', ['seg-item']), { dataset: { amount: '200' } }),
      Object.assign(createStubElement('', ['seg-item']), { dataset: { amount: '100' } }),
    ],
    '#direct-amount-seg .seg-item': [
      Object.assign(createStubElement('', ['seg-item', 'is-active']), { dataset: { amt: 'all' } }),
      Object.assign(createStubElement('', ['seg-item']), { dataset: { amt: '200' } }),
      Object.assign(createStubElement('', ['seg-item']), { dataset: { amt: '100' } }),
    ],
    '#zju-filter .pill-chip': [
      Object.assign(createStubElement('', ['pill-chip', 'is-active']), { dataset: { f: 'all' } }),
    ],
    '#log-tabs .seg-item': [
      Object.assign(createStubElement('', ['seg-item', 'is-active']), { dataset: { ltab: 'runs' } }),
      Object.assign(createStubElement('', ['seg-item']), { dataset: { ltab: 'bills' } }),
    ],
  };

  const document = {
    getElementById: getEl,
    querySelectorAll(sel) {
      return selectorLists[sel] || [];
    },
    querySelector(sel) {
      if (sel === '#amount-seg .seg-item.is-active') {
        return selectorLists['#amount-seg .seg-item'].find((el) => el.classList.contains('is-active')) || null;
      }
      if (sel === '#direct-amount-seg .seg-item.is-active') {
        return selectorLists['#direct-amount-seg .seg-item'].find((el) => el.classList.contains('is-active')) || null;
      }
      return null;
    },
    createElement(tag) {
      return createStubElement(tag);
    },
    head: {
      appendChild() {},
    },
  };

  const storageMap = new Map();
  const localStorage = {
    getItem(k) {
      return storageMap.has(k) ? storageMap.get(k) : null;
    },
    setItem(k, v) {
      storageMap.set(String(k), String(v));
    },
    removeItem(k) {
      storageMap.delete(String(k));
    },
  };

  const windowObj = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
  };

  const jsonResponse = (payload, status = 200) => ({
    status,
    ok: status >= 200 && status < 300,
    async json() {
      return payload;
    },
  });

  const fetchImpl = async (path, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    const parsedBody = options.body ? JSON.parse(options.body) : undefined;
    apiCalls.push({ path: String(path), method, body: parsedBody });

    const cleanPath = String(path).split('?')[0];
    if (typeof customHandlers[cleanPath] === 'function') {
      const customRes = await customHandlers[cleanPath]({
        path: String(path),
        method,
        body: parsedBody,
        getState: () => statePayload,
        setState: (overrides) => {
          statePayload = makeBaseState(overrides);
        },
      });
      if (customRes !== undefined) {
        return jsonResponse(customRes.payload ?? customRes, customRes.status ?? 200);
      }
    }
    if (cleanPath === '/api/auth/session') {
      return jsonResponse({ ok: true, authenticated: true, inviteRequired: false });
    }
    if (cleanPath === '/api/state') {
      return jsonResponse(statePayload);
    }
    if (cleanPath === '/api/zju/stations') {
      return jsonResponse({
        ok: true,
        campuses: [{ name: '紫金港校区', free: 4, total: 12, stations: 1 }],
        stations: [
          {
            id: 'st-1',
            name: '紫金港白沙车棚',
            short: '白沙车棚',
            campus: '紫金港校区',
            provider: 'neptune',
            live: true,
            free: 4,
            total: 12,
            devids: ['50559158'],
            lat: null,
            lon: null,
          },
        ],
      });
    }
    if (cleanPath === '/api/map-config') {
      return jsonResponse({ ok: false, enabled: false });
    }
    return jsonResponse({ ok: false, error: `Unhandled path: ${path}` }, 404);
  };

  const context = vm.createContext({
    document,
    window: windowObj,
    localStorage,
    navigator: { clipboard: { writeText: async () => {} } },
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Promise,
    Error,
    encodeURIComponent,
  });

  vm.runInContext(APP_JS_SOURCE, context, { filename: 'public/app.js' });
  await flushAsyncTurns();

  return {
    $: getEl,
    localStorage,
    apiCalls,
    setState(nextOverrides) {
      statePayload = makeBaseState(nextOverrides);
    },
    async refreshWithState(nextOverrides) {
      statePayload = makeBaseState(nextOverrides);
      await getEl('btn-refresh').dispatch('click');
      await flushAsyncTurns();
    },
  };
}

test('renderDashboard surfaces exhausted auto-charge state in HUD, alert banner, and schedule panel', async () => {
  const lastMessage = '启动充电未成功：请插好充电器或者本插座故障';
  const { $ } = await bootAppInVm({
    scheduler: {
      state: 'exhausted',
      attempts: 9,
      maxAttempts: 9,
      succeededToday: false,
      lastResult: 'error',
      lastMessage,
    },
  });

  assert.equal($('hud-status').textContent, '今日自动未成功');
  assert.equal($('hud-dot').classList.contains('warn'), true, '#hud-dot must carry warn class when exhausted');
  assert.equal($('alert-banner').hidden, false, '#alert-banner must be visible when exhausted');
  assert.ok(
    $('alert-banner').textContent.includes(`今日自动续充已重试 9 次仍未成功：${lastMessage}`),
    `expected alert-banner to include exhausted message, got: ${$('alert-banner').textContent}`
  );
  assert.equal($('sched-headline').textContent, '今日自动重试未成功（已试 9/9 次）');
  assert.equal($('sched-sub').textContent, lastMessage);
});

test('renderDashboard surfaces running auto-charge inspection progress in HUD and schedule headline', async () => {
  const { $ } = await bootAppInVm({
    scheduler: {
      state: 'running',
      attempts: 2,
      maxAttempts: 9,
      succeededToday: false,
      lastResult: '',
      lastMessage: '',
    },
  });

  assert.equal($('hud-status').textContent, '自动巡检中 2/9');
  assert.equal($('sched-headline').textContent, '正在执行今日第 2/9 次自动续充');
  assert.equal($('sched-sub').textContent, '正在呼叫充电桩主控器并等待硬件响应…');
  assert.equal($('alert-banner').hidden, true);
  assert.equal($('hud-dot').classList.contains('warn'), false);
});

test('renderDashboard warns on station balance_low even when wallet balance >= 100 cents', async () => {
  const lowMsg = '账户余额不足（未达该设备预扣门槛），请先在微信充值';
  const { $ } = await bootAppInVm({
    account: { balance: 150 }, // 150 cents >= 100 cents, but below station yk=200 threshold
    scheduler: {
      state: 'done',
      attempts: 1,
      maxAttempts: 9,
      succeededToday: false,
      lastResult: 'balance_low',
      lastMessage: lowMsg,
    },
  });

  assert.equal($('alert-banner').hidden, false, '#alert-banner should show station balance_low warning');
  assert.equal($('alert-banner').textContent, `今日自动续充未启动：${lowMsg}`);
  assert.equal($('hud-dot').classList.contains('warn'), true, '#hud-dot should have warn class on balance_low');
  assert.equal($('hud-status').textContent, '06:05 值守 · 余额不足');
  assert.equal($('sched-headline').textContent, '今日巡检完成（余额不足）');
  assert.equal($('sched-sub').textContent, lowMsg);
});

test('renderDashboard keeps alert banner hidden and hud-dot green on normal idle and succeededToday states', async () => {
  const { $, refreshWithState } = await bootAppInVm({
    account: { balance: 680 },
    scheduler: {
      state: 'idle',
      attempts: 0,
      maxAttempts: 9,
      succeededToday: false,
      lastResult: '',
      lastMessage: '',
    },
  });

  assert.equal($('alert-banner').hidden, true);
  assert.equal($('hud-dot').classList.contains('warn'), false);
  assert.equal($('hud-status').textContent, '每日 06:05 值守中');
  assert.equal($('sched-headline').textContent, '每日 06:05 自动续充已开启');

  // Transition via exhausted -> succeededToday to verify warn class and alert banner reset cleanly
  await refreshWithState({
    account: { balance: 680 },
    scheduler: {
      state: 'exhausted',
      attempts: 9,
      maxAttempts: 9,
      succeededToday: false,
      lastResult: 'error',
      lastMessage: '主控器未响应',
    },
  });
  assert.equal($('alert-banner').hidden, false);
  assert.equal($('hud-dot').classList.contains('warn'), true);

  await refreshWithState({
    account: { balance: 680 },
    scheduler: {
      state: 'done',
      attempts: 1,
      maxAttempts: 9,
      succeededToday: true,
      lastSuccessDay: '2026-12-05',
      lastResult: 'success',
      lastMessage: '已恢复充电：紫金港白沙车棚 · 5 号口',
    },
  });
  assert.equal($('alert-banner').hidden, true, 'succeededToday should hide alert banner');
  assert.equal($('hud-dot').classList.contains('warn'), false, 'succeededToday should clear warn dot');
  assert.equal($('hud-status').textContent, '今日已自动续充');
  assert.equal($('sched-headline').textContent, '今日已自动恢复充电');
});

test('renderDashboard handles done/error warn dot and pending retry status cleanly', async () => {
  const { $, refreshWithState } = await bootAppInVm({
    scheduler: {
      state: 'done',
      attempts: 1,
      maxAttempts: 9,
      succeededToday: false,
      lastResult: 'error',
      lastMessage: '物理端口超出设备范围',
    },
  });

  assert.equal($('hud-dot').classList.contains('warn'), true, 'done + error should mark hud-dot warn');
  assert.equal($('hud-status').textContent, '06:05 值守 · 执行失败');
  assert.equal($('sched-headline').textContent, '今日巡检完成（执行失败）');

  await refreshWithState({
    scheduler: {
      state: 'pending',
      attempts: 3,
      maxAttempts: 9,
      succeededToday: false,
      lastResult: 'port_busy',
      lastMessage: '5 号口当前充电中，暂不可续充',
    },
  });
  assert.equal($('hud-dot').classList.contains('warn'), false);
  assert.equal($('hud-status').textContent, '重试中 3/9');
  assert.equal($('sched-headline').textContent, '等待重试中（已试 3/9 次）');
  assert.equal($('sched-sub').textContent, '5 号口当前充电中，暂不可续充');
});

test('active reservation in /api/state renders #reserve-panel, updates #hud-status, and #btn-cancel-reserve calls DELETE /api/reserve', async () => {
  let deleteCalled = 0;
  const { $, apiCalls } = await bootAppInVm(
    {
      reservation: {
        targetDay: '20261206',
        devaddress: '50959128',
        deviceName: '紫金港玉湖',
        port: '3',
        amountMode: 'all',
        createdAt: 1765000000000,
      },
      runs: [
        {
          ts: 1765000000000,
          trigger_type: 'reserve',
          result: 'success',
          message: '06:05 预约充电成功',
          devaddress: '50959128',
          port: '3',
        },
      ],
    },
    {
      '/api/reserve': ({ method, setState }) => {
        if (method === 'DELETE') {
          deleteCalled += 1;
          setState({ reservation: null });
          return { ok: true, reservation: null };
        }
        return { payload: { ok: false, error: 'unexpected method' }, status: 405 };
      },
    }
  );

  assert.equal($('reserve-panel').hidden, false, '#reserve-panel must be visible when reservation is active');
  assert.equal($('reserve-title').textContent, '紫金港玉湖（#50959128）· 03 号口');
  assert.equal($('reserve-sub').textContent, '按余额充满 · 12-06 06:05 自动通电');
  assert.equal($('hud-status').textContent, '已预约 06:05 · #3口');
  assert.ok($('runs-list').innerHTML.includes('06:05 预约 · 50959128 #3'));

  await $('btn-cancel-reserve').dispatch('click');
  await flushAsyncTurns();

  assert.equal(deleteCalled, 1, 'clicking #btn-cancel-reserve must send DELETE /api/reserve');
  assert.ok(apiCalls.some((c) => c.path === '/api/reserve' && c.method === 'DELETE'));
  assert.equal($('reserve-panel').hidden, true, '#reserve-panel must hide after cancellation');
  assert.equal($('hud-status').textContent, '每日 06:05 值守中');
});

test('8-digit pile lookup in #devid-input calls /api/station/ports?devids=50959128, opens #station-inspector, and renders night/offline ports', async () => {
  const { $, apiCalls } = await bootAppInVm(
    {},
    {
      '/api/station/ports': ({ path }) => {
        assert.equal(path, '/api/station/ports?devids=50959128');
        return {
          ok: true,
          totals: { free: 1, busy: 0, fault: 2, total: 3 },
          controllers: [
            {
              ok: true,
              address: '50959128',
              name: '紫金港玉湖东棚',
              isWorkTime: 0,
              portSize: 3,
              free: 1,
              ports: [
                { port: 1, code: '0', key: 'free', label: '空闲' },
                { port: 2, code: '4', key: 'fault', label: '离线' },
                { port: 3, code: '3', key: 'fault', label: '故障' },
              ],
            },
          ],
        };
      },
    }
  );

  // Switch via #btn-pick-socket from charge tab first
  await $('btn-pick-socket').dispatch('click');
  assert.equal($('view-stations').hidden, false);
  assert.equal($('stations-overview').hidden, false);

  $('devid-input').value = '50959128';
  await $('btn-lookup-dev').dispatch('click');
  await flushAsyncTurns();

  assert.ok(
    apiCalls.some((c) => c.path === '/api/station/ports?devids=50959128' && c.method === 'GET'),
    'expected GET /api/station/ports?devids=50959128'
  );
  assert.equal($('station-inspector').hidden, false, '#station-inspector should be open');
  assert.equal($('stations-overview').hidden, true, '#stations-overview should be hidden');
  assert.equal($('insp-name').textContent, '紫金港玉湖东棚', 'direct lookup should update shed name from controller');

  const stackHtml = $('controllers-stack').innerHTML;
  assert.ok(stackHtml.includes('夜间暂停时段 · 可直连强开或预约'), 'should render night pause tag when isWorkTime === 0');
  assert.match(stackHtml, /class="socket-tile offline\s*"[^>]*data-port="2"(?![^>]*disabled)/, 'offline code=4 port must be selectable');
  assert.match(stackHtml, /class="socket-tile fault\s*"[^>]*data-port="3"[^>]*disabled/, 'hardware fault code=3 port must stay disabled');
});

test('when /api/charge returns canReserve=true with target, #btn-fallback-reserve appears and clicking it posts to /api/reserve', async () => {
  const target = {
    devaddress: '50959128',
    deviceName: '紫金港玉湖',
    port: '3',
    amountMode: 'all',
  };

  let reservedBody = null;
  const { $, apiCalls } = await bootAppInVm(
    {},
    {
      '/api/charge': () => ({
        ok: false,
        result: 'error',
        canReserve: true,
        message: '启动充电未成功：设备无响应（夜间可能断电拉闸）',
        steps: [{ t: '00:18:02', step: 'charge', level: 'fail', msg: '设备无响应' }],
        target,
      }),
      '/api/reserve': ({ method, body, setState }) => {
        assert.equal(method, 'POST');
        reservedBody = body;
        const reservation = {
          targetDay: '20261206',
          devaddress: body.devaddress,
          deviceName: body.deviceName,
          port: body.port,
          amountMode: body.amountMode,
          createdAt: 1765000001000,
        };
        setState({ reservation });
        return { ok: true, reservation };
      },
    }
  );

  // Trigger manual charge -> confirm modal -> confirm ok
  await $('btn-charge').dispatch('click');
  assert.equal($('confirm-modal').hidden, false);
  await $('confirm-ok').dispatch('click');
  await flushAsyncTurns();

  assert.equal($('verdict').hidden, false);
  assert.ok($('verdict').classList.contains('err'));
  assert.equal($('verdict-actions').hidden, false);
  assert.equal($('btn-fallback-reserve').hidden, false, '#btn-fallback-reserve must be visible when canReserve is true');
  assert.equal(
    $('btn-fallback-reserve').textContent,
    '转为 06:05 来电自动充（锁定 #50959128 · 03 号口，仅当日一次）'
  );

  // Click fallback CTA to convert to 06:05 reservation
  await $('btn-fallback-reserve').dispatch('click');
  await flushAsyncTurns();

  assert.deepEqual(reservedBody, {
    devaddress: '50959128',
    port: '3',
    amountMode: 'all',
    deviceName: '紫金港玉湖',
  });
  assert.ok(apiCalls.some((c) => c.path === '/api/reserve' && c.method === 'POST'));
  assert.equal($('btn-fallback-reserve').hidden, true, '#btn-fallback-reserve should hide after reserving');
  assert.ok($('verdict').classList.contains('ok'));
  assert.equal(
    $('verdict').textContent,
    '已锁定 紫金港玉湖 · 3 号口，06:05 恢复供电后将自动为你启动充电（仅生效一次）'
  );
  assert.equal($('reserve-panel').hidden, false, 'refreshAll should surface active reservation panel');
  assert.equal($('hud-status').textContent, '已预约 06:05 · #3口');
});

test('QR link extraction, #station-search Enter lookup, and offline socket selection -> #btn-reserve-direct flow', async () => {
  let postedReserve = null;
  const { $, apiCalls } = await bootAppInVm(
    {},
    {
      '/api/station/ports': ({ path }) => {
        const dev = path.split('devids=')[1];
        return {
          ok: true,
          totals: { free: 0, busy: 0, fault: 2, total: 2 },
          controllers: [
            {
              ok: true,
              address: dev,
              name: '紫金港丹青北棚',
              isWorkTime: 0,
              portSize: 2,
              free: 0,
              ports: [
                { port: 6, code: '4', key: 'fault', label: '离线' },
                { port: 7, code: '1', key: 'busy', label: '充电中' },
              ],
            },
          ],
        };
      },
      '/api/reserve': ({ method, body, setState }) => {
        assert.equal(method, 'POST');
        postedReserve = body;
        const reservation = {
          targetDay: '20261206',
          devaddress: body.devaddress,
          deviceName: body.deviceName,
          port: body.port,
          amountMode: body.amountMode,
          createdAt: 1765000002000,
        };
        setState({ reservation });
        return { ok: true, reservation };
      },
    }
  );

  // 1. Paste full Neptune QR URL with employeeId & devaddress into #devid-input
  $('devid-input').value = 'https://www.szlzxn.cn/wx/indexn.html?employeeId=1063803&devaddress=50881234';
  await $('btn-lookup-dev').dispatch('click');
  await flushAsyncTurns();
  assert.ok(apiCalls.some((c) => c.path === '/api/station/ports?devids=50881234'));

  // 2. Select offline socket #06 and reserve for 06:05 via #btn-reserve-direct
  const selectableTiles = $('controllers-stack').querySelectorAll('.socket-tile.free, .socket-tile.offline');
  assert.equal(selectableTiles.length, 1);
  assert.equal(selectableTiles[0].dataset.port, '6');

  await selectableTiles[0].dispatch('click');
  assert.equal($('socket-action-box').hidden, false);
  assert.equal($('sel-socket-title').textContent, '紫金港丹青北棚（#50881234）· 06 号口');

  await $('btn-reserve-direct').dispatch('click');
  assert.equal($('confirm-modal').hidden, false);
  assert.equal($('confirm-title').textContent, '确认预约 06:05 来电自动充？');

  await $('confirm-ok').dispatch('click');
  await flushAsyncTurns();

  assert.deepEqual(postedReserve, {
    devaddress: '50881234',
    port: '6',
    amountMode: 'all',
    deviceName: '紫金港丹青北棚',
  });
  assert.equal($('view-charge').hidden, false, 'should switch to #view-charge after reserving');
  assert.equal($('verdict').textContent, '已锁定 紫金港丹青北棚 · 6 号口，06:05 恢复供电后将自动为你启动充电（仅生效一次）');

  // 3. Pure 8-digit number in #station-search + Enter triggers direct lookup
  $('station-search').value = '50559158';
  await $('station-search').dispatch('keydown', { key: 'Enter' });
  await flushAsyncTurns();
  assert.ok(apiCalls.some((c) => c.path === '/api/station/ports?devids=50559158'));
});

test('Unslop redline invariants: zero ambient blobs, gradients, exclamation marks, or synthetic font weights', async () => {
  const indexHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const styleCss = fs.readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  const iconSvg = fs.readFileSync(new URL('../public/icon.svg', import.meta.url), 'utf8');

  assert.match(indexHtml, /<html lang="zh-Hans">/);
  assert.match(indexHtml, /Noto\+Sans\+SC:wght@400;500;700/);
  assert.match(indexHtml, /JetBrains\+Mono:wght@400;500/);
  assert.equal(indexHtml.includes('gate-ambient'), false, 'index.html must not contain .gate-ambient');
  assert.equal(indexHtml.includes('telemetry-glow'), false, 'index.html must not contain .telemetry-glow');
  assert.equal(/\bclass="[^"]*\beyebrow\b/.test(indexHtml), false, 'index.html must not contain .eyebrow class');
  assert.equal(styleCss.includes('.eyebrow'), false, 'style.css must not contain .eyebrow selector');
  assert.equal(indexHtml.includes('！'), false, 'index.html must not contain full-width exclamation marks');
  assert.equal(APP_JS_SOURCE.includes('！'), false, 'app.js must not contain full-width exclamation marks');

  assert.equal(styleCss.includes('gate-ambient'), false, 'style.css must not contain .gate-ambient');
  assert.equal(styleCss.includes('telemetry-glow'), false, 'style.css must not contain .telemetry-glow');
  assert.equal(/linear-gradient|radial-gradient/i.test(styleCss), false, 'style.css must not contain gradients');
  assert.equal(/transition\s*:\s*all\b/i.test(styleCss), false, 'style.css must not use transition: all');
  assert.equal(styleCss.includes('999px'), false, 'style.css must not overuse 999px pill radii');
  assert.match(styleCss, /line-break:\s*strict/);
  assert.match(styleCss, /text-wrap:\s*balance/);

  const weights = [...styleCss.matchAll(/font-weight:\s*(\d+)/g)].map((m) => m[1]);
  assert.ok(weights.length > 0);
  for (const w of weights) {
    assert.ok(['400', '500', '700'].includes(w), `unexpected synthetic font-weight: ${w}`);
  }

  assert.equal(/linearGradient/i.test(iconSvg), false, 'icon.svg must be flat without gradients');

  const { $ } = await bootAppInVm({
    account: { balance: 50 },
    settings: { autoEnabled: false },
    records: [
      {
        devaddress: '50959128',
        port: '4',
        endType: 39,
        endTypeLabel: '断电中断',
        cost: 0.65,
        beginLabel: '12-05 23:10',
        minutes: 170,
        kwh: 1.2,
      },
    ],
  });
  assert.equal($('user-name-label').textContent, '测试同学 · 账户余额');
  assert.equal($('alert-banner').textContent.includes('。'), false, 'short single-sentence warnings omit trailing period');
  assert.ok($('bills-list').innerHTML.includes('#50959128 · 4口'));
});
