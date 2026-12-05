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
  'station-inspector',
  'socket-action-box',
  'view-charge',
  'btn-jump-my-station',
  'stepper',
  'verdict',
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
  return {
    id,
    textContent: '',
    innerHTML: '',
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
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return null;
    },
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

async function bootAppInVm(initialStateOverrides = {}) {
  let statePayload = makeBaseState(initialStateOverrides);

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

  const fetchImpl = async (path) => {
    const cleanPath = String(path).split('?')[0];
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
