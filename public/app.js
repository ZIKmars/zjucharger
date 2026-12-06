(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  let currentState = null;
  let pendingConfirmAction = null;
  let busy = false;

  // 全校 5 校区 + 空间高德地图状态
  let zjuData = null;
  let activeCampus = '紫金港校区';
  let activeZjuFilter = 'all';
  let searchQuery = '';
  let inspectedStation = null;
  let highlightedDev = '';
  let selectedSocket = null; // { devaddress, deviceName, port, isOffline }
  let fallbackReserveTarget = null; // { devaddress, deviceName, port, amountMode }

  let amapInstance = null;
  let amapMarkers = [];
  let amapSdkPromise = null;
  let isDarkMap = true;

  const RESULT_META = {
    success: { label: '续充成功', cls: 'ok' },
    dry_run: { label: '检测就绪', cls: 'ok' },
    no_record: { label: '无需续充', cls: 'warn' },
    already: { label: '今日已充', cls: 'ok' },
    port_busy: { label: '端口占用', cls: 'warn' },
    balance_low: { label: '余额不足', cls: 'err' },
    error: { label: '执行失败', cls: 'err' },
  };

  const TRIGGER_LABELS = {
    auto: '06:05 自动',
    reserve: '06:05 预约',
    direct: '点选插座',
    manual: '手动续充',
    force: '强制原口',
    detect: '仅检测',
  };

  function formatAmountLabel(amt) {
    if (amt === '100') return '1 元';
    if (amt === '200') return '2 元';
    return '按余额充满';
  }

  function extractDevAddress(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const paramMatch = s.match(/devaddress=(\d{6,14})/i) || s.match(/devid=(\d{6,14})/i);
    if (paramMatch) return paramMatch[1];
    if (/^\d{6,14}$/.test(s)) return s;
    const numMatch = s.match(/\b(\d{6,14})\b/) || s.match(/(?:^|\D)(\d{6,14})(?!\d)/);
    return numMatch ? numMatch[1] : '';
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatTs(ms) {
    if (!ms) return '—';
    const d = new Date(Number(ms) + 8 * 3600 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      method: options.method || 'GET',
      headers: options.body ? { 'Content-Type': 'application/json' } : {},
      body: options.body ? JSON.stringify(options.body) : undefined,
      credentials: 'same-origin',
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (res.status === 401 && !path.startsWith('/api/auth/')) {
      showGate();
      throw new Error(data.error || '登录已过期，请重新输入口令');
    }
    return { status: res.status, data };
  }

  /* ==================== 门禁与主舱视图切换 ==================== */
  function switchGateTab(tab) {
    document.querySelectorAll('#gate-tabs .seg-item').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.tab === tab);
    });
    $('bind-form').hidden = tab !== 'bind';
    $('login-form').hidden = tab !== 'login';
    $('bind-err').textContent = '';
    $('login-err').textContent = '';
  }

  function showGate(defaultTab) {
    $('app').hidden = true;
    $('gate').hidden = false;
    const savedEid = localStorage.getItem('np_eid') || '';
    if (savedEid) $('login-eid').value = savedEid;
    switchGateTab(defaultTab || (savedEid ? 'login' : 'bind'));
  }

  function showApp() {
    $('gate').hidden = true;
    $('app').hidden = false;
  }

  function switchDockTab(tab) {
    document.querySelectorAll('#dock-tabs .seg-item').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.dtab === tab);
    });
    $('view-stations').hidden = tab !== 'stations';
    $('view-charge').hidden = tab !== 'charge';
    $('view-logs').hidden = tab !== 'logs';
    // 手机端点击标签时自动从收起态展开抽屉
    $('dock').classList.remove('is-peek');
    $('grabber-hint').textContent = '收起面板看大图';
  }

  /* ==================== 渲染个人状态与 HUD ==================== */
  function renderDashboard(st) {
    currentState = st;
    const { account, settings, scheduler, device, myPort, month, runs, records } = st;

    localStorage.setItem('np_eid', account.employeeId);

    const balStr = (account.balance / 100).toFixed(2);
    $('hud-balance').textContent = `¥${balStr}`;
    $('balance-val').textContent = balStr;
    $('user-name-label').textContent = `${account.name} · 账户余额`;
    $('user-badge').textContent = `#${account.areaId}-${account.employeeId}`;

    $('stat-count').textContent = String(month.count);
    $('stat-kwh').textContent = month.kwh.toFixed(1);
    $('stat-cost').textContent = `¥${month.cost.toFixed(2)}`;

    // 顶部 HUD 状态与告警条
    const warnings = [];
    if (!settings.autoEnabled) {
      warnings.push('自动续充当前已关闭，早上 06:05 不会自动恢复充电');
    }
    if (account.balance < 100) {
      warnings.push('账户余额不足 ¥1.00，06:05 自动续充将无法下单，请先在微信充值');
    }
    if (settings.autoEnabled && !scheduler.succeededToday && scheduler.state === 'exhausted') {
      warnings.push(`今日自动续充已重试 ${scheduler.attempts} 次仍未成功：${scheduler.lastMessage || '请检查插座状态或手动续充'}`);
    }
    if (
      settings.autoEnabled &&
      !scheduler.succeededToday &&
      scheduler.state === 'done' &&
      scheduler.lastResult === 'balance_low' &&
      account.balance >= 100
    ) {
      warnings.push(`今日自动续充未启动：${scheduler.lastMessage || '账户余额不足，请先在微信充值'}`);
    }
    const alertEl = $('alert-banner');
    if (warnings.length) {
      alertEl.textContent = warnings.join(' ');
      alertEl.hidden = false;
      $('hud-dot').classList.add('warn');
    } else {
      alertEl.hidden = true;
      $('hud-dot').classList.remove('warn');
    }

    // 06:05 调度状态文案
    $('toggle-auto').checked = settings.autoEnabled;
    if (!settings.autoEnabled) {
      $('hud-status').textContent = '06:05 自动已关';
      $('sched-headline').textContent = '每日自动续充已暂停';
      $('sched-sub').textContent = '开启右侧开关后，每天 06:05 自动检测昨晚断电并恢复';
    } else if (scheduler.succeededToday) {
      $('hud-status').textContent = '今日已自动续充';
      $('sched-headline').textContent = '今日已自动恢复充电';
      $('sched-sub').textContent = scheduler.lastMessage || '防重锁生效，今日不再重复扣费';
    } else if (scheduler.state === 'exhausted') {
      $('hud-status').textContent = '今日自动未成功';
      $('hud-dot').classList.add('warn');
      $('sched-headline').textContent = `今日自动重试未成功（已试 ${scheduler.attempts}/${scheduler.maxAttempts} 次）`;
      $('sched-sub').textContent = scheduler.lastMessage || '请检查充电器与插座状态，或点击下方手动续充';
    } else if (scheduler.state === 'running') {
      $('hud-status').textContent = `自动巡检中 ${scheduler.attempts}/${scheduler.maxAttempts}`;
      $('sched-headline').textContent = `正在执行今日第 ${scheduler.attempts}/${scheduler.maxAttempts} 次自动续充`;
      $('sched-sub').textContent = scheduler.lastMessage || '正在呼叫充电桩主控器并等待硬件响应…';
    } else if (scheduler.state === 'done' && scheduler.lastResult) {
      if (scheduler.lastResult === 'balance_low' || scheduler.lastResult === 'error') {
        $('hud-dot').classList.add('warn');
      }
      $('hud-status').textContent = `06:05 值守 · ${RESULT_META[scheduler.lastResult]?.label || '已巡检'}`;
      $('sched-headline').textContent = `今日巡检完成（${RESULT_META[scheduler.lastResult]?.label || scheduler.lastResult}）`;
      $('sched-sub').textContent = scheduler.lastMessage || '明早 06:05 继续准点值守';
    } else if (scheduler.state === 'pending' && scheduler.attempts > 0) {
      $('hud-status').textContent = `重试中 ${scheduler.attempts}/${scheduler.maxAttempts}`;
      $('sched-headline').textContent = `等待重试中（已试 ${scheduler.attempts}/${scheduler.maxAttempts} 次）`;
      $('sched-sub').textContent = scheduler.lastMessage || '每 5 分钟自动重试';
    } else {
      $('hud-status').textContent = `每日 ${settings.autoTime} 值守中`;
      $('sched-headline').textContent = `每日 ${settings.autoTime} 自动续充已开启`;
      $('sched-sub').textContent = scheduler.cronScheduleDesc;
    }

    // 06:05 来电自动充单次预约状态卡与 HUD 徽标
    const resv = st.reservation || null;
    if (resv) {
      const portPad = String(resv.port).padStart(2, '0');
      const cleanDay = String(resv.targetDay || '').replace(/-/g, '');
      const dayLabel =
        cleanDay.length >= 8 ? `${cleanDay.slice(4, 6)}-${cleanDay.slice(6, 8)}` : String(resv.targetDay || '');
      $('reserve-title').textContent = `${resv.deviceName}（#${resv.devaddress}）· ${portPad} 号口`;
      $('reserve-sub').textContent = `${formatAmountLabel(resv.amountMode)} · ${dayLabel} 06:05 自动通电`;
      $('reserve-panel').hidden = false;
      if (!scheduler.succeededToday) {
        $('hud-status').textContent = `已预约 06:05 · #${resv.port}口`;
      }
    } else {
      $('reserve-panel').hidden = true;
    }

    // 上次使用的充电桩快捷查看按钮 & 桩号直查栏常用桩铭牌
    if (device && device.address) {
      const portPart = myPort ? `${myPort}口` : `${device.portSize}口`;
      $('my-last-summary').innerHTML = `<span class="last-port-name">${escapeHtml(device.name)}</span><span class="mono-badge">#${escapeHtml(device.address)} · ${escapeHtml(portPart)}</span><span class="last-port-free">空 ${Number(device.free) || 0}/${Number(device.portSize) || 0}</span>`;
      $('btn-jump-my-station').hidden = false;
      $('btn-quick-dev').textContent = `常用桩 #${device.address} · ${portPart}${device.name ? ` · ${device.name}` : ''}`;
      $('quick-dev-row').hidden = false;
    } else {
      $('btn-jump-my-station').hidden = true;
      $('quick-dev-row').hidden = true;
    }

    // 规则与金额
    $('window-desc').textContent = `${settings.windowStart} – ${settings.windowEnd}`;
    document.querySelectorAll('#mode-seg .seg-item').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.mode === settings.matchMode);
    });
    document.querySelectorAll('#amount-seg .seg-item').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.amount === settings.amountMode);
    });

    $('set-win-start').value = settings.windowStart;
    $('set-win-end').value = settings.windowEnd;

    // 执行记录与账单
    if (!runs || !runs.length) {
      $('runs-list').innerHTML = '<div class="empty-state">暂无自动或手动执行日志</div>';
    } else {
      $('runs-list').innerHTML = runs
        .map((r) => {
          const meta = RESULT_META[r.result] || { label: r.result, cls: 'warn' };
          const trig = TRIGGER_LABELS[r.trigger_type] || r.trigger_type;
          const loc = r.devaddress ? ` · ${r.devaddress} #${r.port}` : '';
          return `<div class="item-row">
            <div class="item-top">
              <span>${escapeHtml(trig + loc)}</span>
              <span class="status-pill ${meta.cls === 'ok' ? '' : meta.cls}">${escapeHtml(meta.label)}</span>
            </div>
            <div class="item-sub">
              <span>${escapeHtml(r.message)}</span>
              <span>${formatTs(r.ts)}</span>
            </div>
          </div>`;
        })
        .join('');
    }

    if (!records || !records.length) {
      $('bills-list').innerHTML = '<div class="empty-state">本月暂无尼普顿充电账单</div>';
    } else {
      $('bills-list').innerHTML = records
        .map((r) => {
          const isOff = r.endType === 39;
          return `<div class="item-row">
            <div class="item-top">
              <span class="mono-badge">#${escapeHtml(r.devaddress)} · ${escapeHtml(r.port)}口</span>
              <span class="status-pill ${isOff ? 'warn' : ''}">${escapeHtml(r.endTypeLabel)} · ¥${r.cost.toFixed(2)}</span>
            </div>
            <div class="item-sub">
              <span>${escapeHtml(r.beginLabel)}</span>
              <span>${r.minutes} 分钟 · ${r.kwh} 度</span>
            </div>
          </div>`;
        })
        .join('');
    }

    if (zjuData) renderZjuList();
  }

  /* ==================== 全画幅暗黑高德地图与全校点位透视 ==================== */
  async function ensureAmapSdk() {
    if (window.AMap) return window.AMap;
    if (amapSdkPromise) return amapSdkPromise;
    amapSdkPromise = (async () => {
      const { data } = await api('/api/map-config');
      if (!data.ok || !data.enabled || !data.key) {
        throw new Error('高德地图 Key 未配置');
      }
      if (data.securityJsCode) {
        window._AMapSecurityConfig = { securityJsCode: data.securityJsCode };
      }
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = `https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(data.key)}`;
        s.async = true;
        s.onload = resolve;
        s.onerror = () => reject(new Error('高德地图 SDK 加载失败'));
        document.head.appendChild(s);
      });
      return window.AMap;
    })();
    return amapSdkPromise;
  }

  function getCampusStations() {
    if (!zjuData) return [];
    if (activeCampus === 'ALL') return zjuData.stations;
    return zjuData.stations.filter((s) => s.campus === activeCampus);
  }

  function isMyStation(s) {
    const myDev = currentState?.device?.address;
    return Boolean(myDev && s.devids && s.devids.includes(String(myDev)));
  }

  function getMapFitPadding() {
    if (window.innerWidth >= 880) {
      return [80, 48, 48, 440]; // top, right, bottom, left (避开左侧 400px 侧栏面板)
    }
    const isPeek = $('dock').classList.contains('is-peek');
    return [112, 32, isPeek ? 128 : Math.round(window.innerHeight * 0.64), 32];
  }

  async function renderAmapMarkers(list, { fit = true } = {}) {
    try {
      const AMap = await ensureAmapSdk();
      if (!amapInstance) {
        $('stage-fallback')?.remove();
        amapInstance = new AMap.Map('amap-stage', {
          zoom: 15.2,
          center: [120.085, 30.303],
          viewMode: '2D',
          mapStyle: isDarkMap ? 'amap://styles/dark' : 'amap://styles/normal',
        });
      }
      if (amapMarkers.length) {
        amapInstance.remove(amapMarkers);
        amapMarkers = [];
      }
      const withCoord = list.filter((s) => s.lat && s.lon);
      for (const s of withCoord) {
        const cls = !s.live ? 'static' : s.free >= 5 ? 'good' : s.free > 0 ? 'tight' : 'full';
        const activeCls = inspectedStation && inspectedStation.id === s.id ? 'is-active' : '';
        const label = s.live ? String(s.free) : '·';
        const marker = new AMap.Marker({
          position: [s.lon, s.lat],
          anchor: 'center',
          title: s.name,
          extData: s.id,
          zIndex: s.id === inspectedStation?.id ? 140 : s.live ? 100 + Math.min(30, s.free) : 60,
          content: `<div class="amap-orb ${cls} ${activeCls}">${label}</div>`,
        });
        marker.on('click', () => openStationInspector(s));
        amapMarkers.push(marker);
      }
      if (amapMarkers.length) {
        amapInstance.add(amapMarkers);
        if (fit) {
          amapInstance.setFitView(amapMarkers, false, getMapFitPadding());
        }
      }
    } catch (err) {
      const fb = $('stage-fallback');
      if (fb) fb.textContent = `底图暂不可用（${err.message}），左侧点位面板仍可实时寻桩充电`;
    }
  }

  function renderCampusPills() {
    if (!zjuData) return;
    const totalFree = zjuData.campuses.reduce((n, c) => n + c.free, 0);
    const pills = [
      ...zjuData.campuses.map((c) => ({
        key: c.name,
        label: c.name.replace(/校区$/, ''),
        sub: c.total > 0 ? String(c.free) : `${c.stations}`,
      })),
      { key: 'ALL', label: '全校', sub: String(totalFree) },
    ];

    $('campus-pills').innerHTML = pills
      .map(
        (p) => `<button type="button" class="campus-pill ${activeCampus === p.key ? 'is-active' : ''}" data-campus="${escapeHtml(p.key)}">
          ${escapeHtml(p.label)}<em>${escapeHtml(p.sub)}</em>
        </button>`
      )
      .join('');

    $('campus-pills').querySelectorAll('.campus-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeCampus = btn.dataset.campus;
        closeStationInspector({ renderMap: false });
        renderCampusPills();
        const list = getCampusStations();
        renderZjuList();
        renderAmapMarkers(list, { fit: true });
      });
    });
  }

  function renderZjuList() {
    const campusList = getCampusStations();
    const freeCountTotal = campusList.reduce((n, s) => n + (s.live ? s.free : 0), 0);
    $('tab-free-badge').textContent = freeCountTotal ? `${freeCountTotal}空` : '';

    const withFree = campusList.filter((s) => s.live && s.free > 0);
    const neptuneOnly = campusList.filter((s) => s.provider === 'neptune' && s.devids.length > 0);
    const full = campusList.filter((s) => s.live && s.free === 0);

    $('zju-c-all').textContent = String(campusList.length);
    $('zju-c-free').textContent = String(withFree.length);
    $('zju-c-nep').textContent = String(neptuneOnly.length);
    $('zju-c-full').textContent = String(full.length);

    let filtered =
      activeZjuFilter === 'free'
        ? withFree
        : activeZjuFilter === 'neptune'
          ? neptuneOnly
          : activeZjuFilter === 'full'
            ? full
            : campusList;

    const q = searchQuery.trim().toLowerCase();
    if (q) {
      filtered = filtered.filter(
        (s) => s.name.toLowerCase().includes(q) || s.provider.toLowerCase().includes(q) || s.devids.some((d) => d.includes(q))
      );
    }

    // 把用户上次充电所在的站点置顶
    const sorted = [...filtered].sort((a, b) => Number(isMyStation(b)) - Number(isMyStation(a)));

    if (!sorted.length) {
      $('zju-list').innerHTML = '<div class="empty-state">没有找到匹配的充电站点</div>';
      return;
    }

    $('zju-list').innerHTML = sorted
      .map((s) => {
        const mine = isMyStation(s);
        const canInspectSockets = s.provider === 'neptune' && s.devids.length > 0;
        const cls = !s.live ? 'static' : s.free >= 5 ? 'good' : s.free > 0 ? 'tight' : 'full';
        const pct = s.live && s.total > 0 ? Math.min(100, Math.round((s.free / s.total) * 100)) : 0;

        return `<button type="button" class="station-card ${mine ? 'is-mine' : ''}" data-sid="${escapeHtml(s.id)}">
          <div class="st-top">
            <div class="st-title-wrap">
              <strong>${escapeHtml(s.short || s.name)}</strong>
              <div class="st-badges">
                ${mine ? '<span class="micro-tag mine">上次充电</span>' : ''}
                ${
                  canInspectSockets
                    ? s.devids.length === 1
                      ? `<span class="mono-badge">#${escapeHtml(s.devids[0])} · ${s.total || 12}口</span>`
                      : `<span class="micro-tag">尼普顿 · ${s.devids.length} 台主控器</span>`
                    : `<span>${escapeHtml(s.provider || '充电点')}</span>`
                }
              </div>
            </div>
            <div class="st-count ${cls}">
              ${s.live ? `<b>${s.free}</b><span>/${s.total}</span>` : '<b>静态点</b>'}
            </div>
          </div>
          ${s.live ? `<div class="st-meter ${cls}"><i style="width:${pct}%"></i></div>` : ''}
        </button>`;
      })
      .join('');

    $('zju-list').querySelectorAll('.station-card').forEach((card) => {
      card.addEventListener('click', () => {
        const st = campusList.find((x) => x.id === card.dataset.sid);
        if (st) openStationInspector(st);
      });
    });
  }

  /* ==================== 单站深入透视：每台主控器单口状态 & 直接点选充电 ==================== */
  async function lookupDeviceByCode(rawInput) {
    const devId = extractDevAddress(rawInput);
    if (!devId) {
      $('devid-err').textContent = '请输入 6～14 位充电桩号（如 50959128）或粘贴扫码链接';
      $('devid-err').hidden = false;
      $('devid-input').focus?.();
      return;
    }
    $('devid-err').textContent = '';
    $('devid-err').hidden = true;

    const matched = zjuData?.stations?.find((s) => s.devids && s.devids.includes(devId));
    if (matched) {
      await openStationInspector(matched, { highlightDev: devId });
    } else {
      await openStationInspector({
        id: 'dev-' + devId,
        name: '尼普顿设备 #' + devId,
        campus: '桩号直查',
        provider: 'neptune',
        live: true,
        free: 0,
        total: 12,
        devids: [devId],
        lat: null,
        lon: null,
      });
    }
  }

  async function openStationInspector(station, options = {}) {
    inspectedStation = station;
    highlightedDev = options.highlightDev ? String(options.highlightDev) : '';
    selectedSocket = null;
    $('socket-action-box').hidden = true;

    switchDockTab('stations');
    $('stations-overview').hidden = true;
    $('station-inspector').hidden = false;

    const providerLabel = station.provider === 'neptune' ? '尼普顿' : station.provider || '充电站';
    $('insp-campus').textContent = `${station.campus} · ${providerLabel}`;
    $('insp-name').textContent = station.name;
    $('insp-free').textContent = station.live ? String(station.free) : '—';
    $('insp-total').textContent = station.live ? `/ ${station.total} 空闲` : '静态点位';

    if (station.lat && station.lon) {
      $('insp-nav-link').href = `https://uri.amap.com/marker?position=${station.lon},${station.lat}&name=${encodeURIComponent(station.name)}`;
      $('insp-nav-link').hidden = false;
      if (amapInstance) {
        // 地图平滑偏移中心，避开悬浮面板遮挡
        amapInstance.setZoomAndCenter(17.2, [station.lon, station.lat]);
      }
    } else {
      $('insp-nav-link').hidden = true;
    }

    renderAmapMarkers(getCampusStations(), { fit: false });
    await loadStationSockets(station, { highlightDev: highlightedDev });
  }

  function closeStationInspector({ renderMap = true } = {}) {
    inspectedStation = null;
    highlightedDev = '';
    selectedSocket = null;
    $('station-inspector').hidden = true;
    $('stations-overview').hidden = false;
    if (renderMap && zjuData) {
      renderAmapMarkers(getCampusStations(), { fit: false });
    }
  }

  async function loadStationSockets(station, options = {}) {
    const stack = $('controllers-stack');
    const reloadBtn = $('btn-reload-ports');
    const targetDev = options.highlightDev || highlightedDev || '';

    if (station.provider !== 'neptune' || !station.devids || !station.devids.length) {
      stack.innerHTML = `<div class="empty-state">该站点服务商为“${escapeHtml(station.provider || '其他')}”，暂不支持在线选口，可点击右上角“高德导航”前往现场扫码</div>`;
      return;
    }

    reloadBtn.disabled = true;
    stack.innerHTML = `<div class="empty-state">正在读取 ${station.devids.length} 台主控器的插座状态…</div>`;

    try {
      const { data } = await api(`/api/station/ports?devids=${encodeURIComponent(station.devids.join(','))}`);
      if (!data.ok) throw new Error(data.error || '查询插座失败');

      if (station.campus === '桩号直查' && data.controllers?.[0]?.ok && data.controllers[0].name) {
        station.name = data.controllers[0].name;
        $('insp-name').textContent = data.controllers[0].name;
      }

      // 用尼普顿实时直连汇总更新顶部空闲数字
      if (data.totals && data.totals.total > 0) {
        $('insp-free').textContent = String(data.totals.free);
        $('insp-total').textContent = `/ ${data.totals.total} 空闲`;
      }

      const myDev = String(currentState?.device?.address || '');
      const myPort = Number(currentState?.myPort || 0);

      const orderedControllers = targetDev
        ? [...data.controllers].sort((a, b) => Number(b.address === targetDev) - Number(a.address === targetDev))
        : data.controllers;

      stack.innerHTML = orderedControllers
        .map((c, idx) => {
          const isHighlighted = targetDev && c.address === targetDev;
          if (!c.ok) {
            return `<div class="ctrl-card ${isHighlighted ? 'is-highlighted' : ''}">
              <div class="ctrl-head">
                <div class="ctrl-title-line">
                  <strong>主控器 ${idx + 1}</strong>
                  <span class="mono-badge">#${escapeHtml(c.address)}</span>
                </div>
                <span class="ctrl-free-pill none">离线</span>
              </div>
            </div>`;
          }

          const nightTag =
            c.isWorkTime === 0
              ? '<span class="ctrl-night-tag">夜间暂停时段 · 可直连强开或预约</span>'
              : '';

          const tiles = c.ports
            .map((p) => {
              const isMine = c.address === myDev && p.port === myPort;
              const isOffline = String(p.code) === '4';
              const isFree = p.key === 'free' || String(p.code) === '0';
              const canSelect = isFree || isOffline;
              const tileCls = isOffline ? 'offline' : p.key;
              return `<button type="button" class="socket-tile ${tileCls} ${isMine ? 'is-mine' : ''}"
                data-dev="${escapeHtml(c.address)}"
                data-devname="${escapeHtml(c.name)}"
                data-port="${p.port}"
                data-offline="${isOffline ? '1' : '0'}"
                data-free="${canSelect ? '1' : '0'}"
                ${canSelect ? '' : 'disabled'}>
                <b>${String(p.port).padStart(2, '0')}</b>
                <span>${escapeHtml(p.label)}</span>
              </button>`;
            })
            .join('');

          return `<div class="ctrl-card ${isHighlighted ? 'is-highlighted' : ''}">
            <div class="ctrl-head">
              <div class="ctrl-title-group">
                <div class="ctrl-title-line">
                  <strong>${escapeHtml(c.name || `主控器 ${idx + 1}`)}</strong>
                  <span class="mono-badge">#${escapeHtml(c.address)} · ${c.portSize}口</span>
                </div>
                ${nightTag}
              </div>
              <span class="ctrl-free-pill ${c.free > 0 ? '' : 'none'}">空 ${c.free}/${c.portSize}</span>
            </div>
            <div class="sockets-grid">${tiles}</div>
          </div>`;
        })
        .join('');

      stack.querySelectorAll('.socket-tile.free, .socket-tile.offline').forEach((tile) => {
        tile.addEventListener('click', () => {
          stack.querySelectorAll('.socket-tile.is-selected').forEach((el) => el.classList.remove('is-selected'));
          tile.classList.add('is-selected');
          selectedSocket = {
            devaddress: tile.dataset.dev,
            deviceName: tile.dataset.devname,
            port: tile.dataset.port,
            isOffline: tile.dataset.offline === '1',
          };
          $('sel-socket-eyebrow').textContent = selectedSocket.isOffline
            ? '已选离线插座（夜间可强开或预约 06:05）'
            : '已选空闲插座';
          $('sel-socket-title').textContent = `${selectedSocket.deviceName}（#${selectedSocket.devaddress}）· ${String(selectedSocket.port).padStart(2, '0')} 号口`;
          $('copy-dev-label').textContent = '复制编号';
          $('socket-action-box').hidden = false;
        });
      });
    } catch (err) {
      stack.innerHTML = `<div class="empty-state">读取主控器状态失败：${escapeHtml(err.message)}</div>`;
    } finally {
      reloadBtn.disabled = false;
    }
  }

  async function loadZjuStations({ force = false } = {}) {
    try {
      const { data } = await api(`/api/zju/stations${force ? '?force=1' : ''}`);
      if (!data.ok) throw new Error(data.error || '加载失败');
      zjuData = data;
      renderCampusPills();
      renderZjuList();
      await renderAmapMarkers(getCampusStations(), { fit: !amapInstance });
    } catch (err) {
      $('zju-list').innerHTML = `<div class="empty-state">加载五校区信号失败：${escapeHtml(err.message)}</div>`;
    }
  }

  /* ==================== 检测、续充与点选插座下单 ==================== */
  function renderExecutionFeedback(res) {
    const stepper = $('stepper');
    const verdict = $('verdict');

    if (res.steps && res.steps.length) {
      stepper.innerHTML = res.steps
        .map(
          (s) => `<div class="step-row ${s.level || 'info'}">
            <i class="step-dot"></i>
            <span class="step-time">${escapeHtml(s.t)}</span>
            <span>${escapeHtml(s.msg)}</span>
          </div>`
        )
        .join('');
      stepper.hidden = false;
    } else {
      stepper.hidden = true;
    }

    const meta = RESULT_META[res.result] || { cls: res.ok ? 'ok' : 'err' };
    verdict.className = `verdict ${meta.cls}`;
    verdict.textContent = res.message || (res.ok ? '操作完成' : '执行失败');
    verdict.hidden = false;

    if (!res.ok && res.canReserve && res.target) {
      fallbackReserveTarget = res.target;
      const portPad = String(res.target.port).padStart(2, '0');
      $('btn-fallback-reserve').textContent = `转为 06:05 来电自动充（锁定 #${res.target.devaddress} · ${portPad} 号口，仅当日一次）`;
      $('btn-fallback-reserve').hidden = false;
      $('verdict-actions').hidden = false;
    } else {
      fallbackReserveTarget = null;
      $('btn-fallback-reserve').hidden = true;
      $('verdict-actions').hidden = true;
    }
  }

  async function submitReservation(target) {
    if (!target || !target.devaddress || !target.port || busy) return;
    busy = true;
    switchDockTab('charge');

    const fallbackBtn = $('btn-fallback-reserve');
    const directResvBtn = $('btn-reserve-direct');
    fallbackBtn.disabled = true;
    directResvBtn.disabled = true;

    try {
      const { data } = await api('/api/reserve', {
        method: 'POST',
        body: {
          devaddress: target.devaddress,
          port: target.port,
          amountMode: target.amountMode || 'all',
          deviceName: target.deviceName || '',
        },
      });
      if (!data.ok) throw new Error(data.error || '预约失败');

      fallbackReserveTarget = null;
      fallbackBtn.hidden = true;
      $('verdict-actions').hidden = true;

      const resolvedName = target.deviceName || data.reservation?.deviceName || `设备 ${target.devaddress}`;
      const resolvedPort = target.port || data.reservation?.port;
      const verdict = $('verdict');
      verdict.className = 'verdict ok';
      verdict.textContent = `已锁定 ${resolvedName} · ${resolvedPort} 号口，06:05 恢复供电后将自动为你启动充电（仅生效一次）`;
      verdict.hidden = false;

      await refreshAll();
    } catch (err) {
      const verdict = $('verdict');
      verdict.className = 'verdict err';
      verdict.textContent = err.message || '预约失败';
      verdict.hidden = false;
    } finally {
      busy = false;
      fallbackBtn.disabled = false;
      directResvBtn.disabled = false;
    }
  }

  async function cancelReservation() {
    if (busy) return;
    busy = true;
    const cancelBtn = $('btn-cancel-reserve');
    cancelBtn.disabled = true;
    try {
      const { data } = await api('/api/reserve', { method: 'DELETE' });
      if (!data.ok) throw new Error(data.error || '取消预约失败');
      $('reserve-panel').hidden = true;
      const verdict = $('verdict');
      verdict.className = 'verdict warn';
      verdict.textContent = '已取消 06:05 来电自动充预约';
      verdict.hidden = false;
      await refreshAll();
    } catch (err) {
      const verdict = $('verdict');
      verdict.className = 'verdict err';
      verdict.textContent = err.message || '取消预约失败';
      verdict.hidden = false;
    } finally {
      busy = false;
      cancelBtn.disabled = false;
    }
  }

  async function runAction({ dryRun = false, force = false, direct = null, amountMode = null }) {
    if (busy) return;
    busy = true;
    $('btn-charge').disabled = true;
    $('btn-detect').disabled = true;
    $('btn-force').disabled = true;
    $('btn-pick-socket').disabled = true;
    $('btn-direct-charge').disabled = true;
    $('btn-reserve-direct').disabled = true;

    // 若从点选插座触发，自动切到续充面板查看实时握手进度
    switchDockTab('charge');

    fallbackReserveTarget = null;
    $('btn-fallback-reserve').hidden = true;
    $('verdict-actions').hidden = true;

    const verdict = $('verdict');
    verdict.className = 'verdict warn';
    verdict.textContent = dryRun
      ? '正在查询账户与昨晚断电记录…'
      : '正在呼叫充电桩 4G 主控器并等待硬件握手确认（约 6～25 秒），请稍候…';
    verdict.hidden = false;
    $('stepper').hidden = true;

    try {
      const chosenAmt =
        amountMode || document.querySelector('#amount-seg .seg-item.is-active')?.dataset.amount || 'all';
      const endpoint = dryRun ? '/api/detect' : '/api/charge';
      const body = { force: Boolean(force), amountMode: chosenAmt };
      if (direct) {
        body.devaddress = direct.devaddress;
        body.port = direct.port;
      }
      const { data } = await api(endpoint, { method: 'POST', body });
      renderExecutionFeedback(data);
      if (!dryRun) {
        await refreshAll();
        if (inspectedStation) loadStationSockets(inspectedStation, { highlightDev: highlightedDev });
      }
    } catch (err) {
      renderExecutionFeedback({ ok: false, result: 'error', message: err.message, steps: [] });
    } finally {
      busy = false;
      $('btn-charge').disabled = false;
      $('btn-detect').disabled = false;
      $('btn-force').disabled = false;
      $('btn-pick-socket').disabled = false;
      $('btn-direct-charge').disabled = false;
      $('btn-reserve-direct').disabled = false;
    }
  }

  async function refreshAll() {
    const btn = $('btn-refresh');
    btn.classList.add('spin');
    try {
      const [{ data }] = await Promise.all([api('/api/state'), loadZjuStations({ force: true })]);
      if (data.ok) renderDashboard(data);
    } catch (err) {
      $('alert-banner').textContent = `同步失败：${err.message}`;
      $('alert-banner').hidden = false;
    } finally {
      btn.classList.remove('spin');
    }
  }

  function openConfirm(title, desc, onConfirm) {
    $('confirm-title').textContent = title;
    $('confirm-desc').textContent = desc;
    pendingConfirmAction = onConfirm;
    $('confirm-modal').hidden = false;
  }

  function closeConfirm() {
    $('confirm-modal').hidden = true;
    pendingConfirmAction = null;
  }

  async function saveSettingsPatch(patch) {
    const { data } = await api('/api/settings', { method: 'POST', body: patch });
    if (data.ok && currentState) {
      currentState.settings = { ...currentState.settings, ...data.settings };
      renderDashboard(currentState);
    }
    return data;
  }

  /* ==================== 事件绑定 ==================== */
  function bindEvents() {
    // 门禁标签切换
    document.querySelectorAll('#gate-tabs .seg-item').forEach((btn) => {
      btn.addEventListener('click', () => switchGateTab(btn.dataset.tab));
    });

    $('bind-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('bind-submit');
      $('bind-err').textContent = '';
      btn.disabled = true;
      try {
        const { data } = await api('/api/auth/bind', {
          method: 'POST',
          body: {
            link: $('bind-link').value,
            pin: $('bind-pin').value,
            inviteCode: $('bind-invite').value,
          },
        });
        if (!data.ok) throw new Error(data.error || '绑定失败');
        $('bind-link').value = '';
        $('bind-pin').value = '';
        showApp();
        await refreshAll();
      } catch (err) {
        $('bind-err').textContent = err.message;
      } finally {
        btn.disabled = false;
      }
    });

    $('login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('login-submit');
      $('login-err').textContent = '';
      btn.disabled = true;
      try {
        const { data } = await api('/api/auth/login', {
          method: 'POST',
          body: { employeeId: $('login-eid').value, pin: $('login-pin').value },
        });
        if (!data.ok) throw new Error(data.error || '登录失败');
        $('login-pin').value = '';
        showApp();
        await refreshAll();
      } catch (err) {
        $('login-err').textContent = err.message;
      } finally {
        btn.disabled = false;
      }
    });

    // HUD 与主控舱导航
    $('hud-account-btn').addEventListener('click', () => switchDockTab('charge'));
    document.querySelectorAll('#dock-tabs .seg-item').forEach((btn) => {
      btn.addEventListener('click', () => switchDockTab(btn.dataset.dtab));
    });

    // 手机端底部抽屉收起/展开看大地图
    $('dock-grabber').addEventListener('click', () => {
      const isPeek = $('dock').classList.toggle('is-peek');
      $('grabber-hint').textContent = isPeek ? '展开点位与续充面板' : '收起面板看大图';
    });

    // 地图控制
    $('btn-map-style').addEventListener('click', () => {
      isDarkMap = !isDarkMap;
      if (amapInstance) {
        amapInstance.setMapStyle(isDarkMap ? 'amap://styles/dark' : 'amap://styles/normal');
      }
    });
    $('btn-map-fit').addEventListener('click', () => {
      if (amapInstance && amapMarkers.length) {
        amapInstance.setFitView(amapMarkers, false, getMapFitPadding());
      }
    });
    $('btn-refresh').addEventListener('click', refreshAll);

    // 点位搜索、8位桩号直查、筛选与单站插座透视
    $('station-search').addEventListener('input', (e) => {
      searchQuery = e.target.value || '';
      renderZjuList();
    });
    $('station-search').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const val = String($('station-search').value || '').trim();
        if (/^\d{6,14}$/.test(val)) {
          e.preventDefault();
          lookupDeviceByCode(val);
        }
      }
    });

    $('devid-input').addEventListener('input', () => {
      $('devid-err').hidden = true;
    });
    $('devid-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        lookupDeviceByCode($('devid-input').value);
      }
    });
    $('btn-lookup-dev').addEventListener('click', () => {
      lookupDeviceByCode($('devid-input').value);
    });
    $('btn-quick-dev').addEventListener('click', () => {
      const myDev = String(currentState?.device?.address || '');
      if (myDev) lookupDeviceByCode(myDev);
    });

    document.querySelectorAll('#zju-filter .pill-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeZjuFilter = btn.dataset.f;
        document.querySelectorAll('#zju-filter .pill-chip').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.f === activeZjuFilter);
        });
        renderZjuList();
      });
    });

    $('btn-back-list').addEventListener('click', () => closeStationInspector());
    $('btn-reload-ports').addEventListener('click', () => {
      if (inspectedStation) loadStationSockets(inspectedStation, { highlightDev: highlightedDev });
    });

    // 点选空闲插座后的金额切换、复制设备号、直接启动充电
    document.querySelectorAll('#direct-amount-seg .seg-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#direct-amount-seg .seg-item').forEach((b) => {
          b.classList.toggle('is-active', b === btn);
        });
      });
    });
    $('btn-copy-dev').addEventListener('click', async () => {
      if (!selectedSocket?.devaddress) return;
      try {
        await navigator.clipboard.writeText(selectedSocket.devaddress);
        $('copy-dev-label').textContent = '已复制';
        setTimeout(() => ($('copy-dev-label').textContent = '复制编号'), 1400);
      } catch {
        $('copy-dev-label').textContent = selectedSocket.devaddress;
      }
    });
    $('btn-direct-charge').addEventListener('click', () => {
      if (!selectedSocket) return;
      const amt = document.querySelector('#direct-amount-seg .seg-item.is-active')?.dataset.amt || 'all';
      const amtLabel = amt === '100' ? '1 元' : amt === '200' ? '2 元' : '按余额充满（最长 8 小时）';
      openConfirm(
        '确认在此插座启动充电？',
        `即将向“${selectedSocket.deviceName}（#${selectedSocket.devaddress}）· ${selectedSocket.port} 号物理口”下发“${amtLabel}”充电指令。请确认电瓶车充电器已插好在该号插座上。`,
        () => runAction({ dryRun: false, direct: selectedSocket, amountMode: amt })
      );
    });
    $('btn-reserve-direct').addEventListener('click', () => {
      if (!selectedSocket) return;
      const amt = document.querySelector('#direct-amount-seg .seg-item.is-active')?.dataset.amt || 'all';
      const amtLabel = amt === '100' ? '1 元' : amt === '200' ? '2 元' : '按余额充满（最长 8 小时）';
      openConfirm(
        '确认预约 06:05 来电自动充？',
        `将锁定“${selectedSocket.deviceName}（#${selectedSocket.devaddress}）· ${selectedSocket.port} 号物理口”，在 06:05 桩体恢复供电后自动以“${amtLabel}”启动充电（仅生效一次）。请确认充电器已插好在该口。`,
        () =>
          submitReservation({
            devaddress: selectedSocket.devaddress,
            deviceName: selectedSocket.deviceName,
            port: selectedSocket.port,
            amountMode: amt,
          })
      );
    });

    // 从续充页一键跳到上次使用的站点/控制器看单口
    $('btn-jump-my-station').addEventListener('click', () => {
      const myDev = String(currentState?.device?.address || '');
      if (!myDev) return;
      const matched = zjuData?.stations?.find((s) => s.devids && s.devids.includes(myDev));
      if (matched) {
        openStationInspector(matched);
      } else {
        openStationInspector({
          id: `my-${myDev}`,
          name: currentState.device.name || `设备 ${myDev}`,
          campus: '我的常用桩',
          provider: 'neptune',
          live: true,
          free: currentState.device.free,
          total: currentState.device.portSize,
          devids: [myDev],
          lat: null,
          lon: null,
        });
      }
    });

    // 06:05 自动续充中心控件
    $('toggle-auto').addEventListener('change', (e) => saveSettingsPatch({ autoEnabled: e.target.checked }));
    document.querySelectorAll('#mode-seg .seg-item').forEach((btn) => {
      btn.addEventListener('click', () => saveSettingsPatch({ matchMode: btn.dataset.mode }));
    });
    document.querySelectorAll('#amount-seg .seg-item').forEach((btn) => {
      btn.addEventListener('click', () => saveSettingsPatch({ amountMode: btn.dataset.amount }));
    });

    $('btn-detect').addEventListener('click', () => runAction({ dryRun: true }));
    $('btn-pick-socket').addEventListener('click', () => {
      closeStationInspector({ renderMap: false });
      switchDockTab('stations');
      $('devid-err').hidden = true;
      $('devid-input').focus?.();
    });
    $('btn-fallback-reserve').addEventListener('click', () => {
      if (fallbackReserveTarget) {
        submitReservation({ ...fallbackReserveTarget });
      }
    });
    $('btn-cancel-reserve').addEventListener('click', () => {
      cancelReservation();
    });
    $('btn-charge').addEventListener('click', () => {
      const amt = document.querySelector('#amount-seg .seg-item.is-active')?.dataset.amount || 'all';
      const amtDesc = amt === '100' ? '1 元' : amt === '200' ? '2 元' : '按余额充满（最长 8 小时）';
      openConfirm(
        '确认检测并立即续充？',
        `系统将先检查昨晚是否存在断电中断记录且原插座当前空闲，确认无误后以“${amtDesc}”恢复充电。`,
        () => runAction({ dryRun: false, force: false })
      );
    });
    $('btn-force').addEventListener('click', () => {
      const portInfo =
        currentState?.device && currentState?.myPort
          ? `${currentState.device.name} · ${currentState.myPort} 号物理口`
          : '最近一次充电使用的设备与端口';
      openConfirm(
        '确认强制在原端口启动充电？',
        `将跳过昨晚断电时间窗口检查，直接在“${portInfo}”（需当前空闲）启动充电。请确认充电器已插好在该插座上。`,
        () => runAction({ dryRun: false, force: true })
      );
    });

    $('confirm-close').addEventListener('click', closeConfirm);
    $('confirm-cancel').addEventListener('click', closeConfirm);
    $('confirm-ok').addEventListener('click', () => {
      const fn = pendingConfirmAction;
      closeConfirm();
      if (fn) fn();
    });

    // 记录与账单切换
    document.querySelectorAll('#log-tabs .seg-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.ltab;
        document.querySelectorAll('#log-tabs .seg-item').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.ltab === tab);
        });
        $('runs-list').hidden = tab !== 'runs';
        $('bills-list').hidden = tab !== 'bills';
      });
    });

    // 设置模态框
    $('btn-settings').addEventListener('click', () => {
      $('settings-msg').textContent = '';
      $('set-new-pin').value = '';
      $('settings-modal').hidden = false;
    });
    $('settings-close').addEventListener('click', () => {
      $('settings-modal').hidden = true;
    });
    $('settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const data = await saveSettingsPatch({
        windowStart: $('set-win-start').value,
        windowEnd: $('set-win-end').value,
        newPin: $('set-new-pin').value,
      });
      if (!data.ok) {
        $('settings-msg').textContent = data.error || '保存失败';
        return;
      }
      $('settings-modal').hidden = true;
    });
    $('btn-rebind').addEventListener('click', () => {
      $('settings-modal').hidden = true;
      showGate('bind');
    });
    $('btn-logout').addEventListener('click', async () => {
      await api('/api/auth/logout', { method: 'POST' });
      $('settings-modal').hidden = true;
      showGate('login');
    });
    $('btn-delete-account').addEventListener('click', () => {
      $('settings-modal').hidden = true;
      openConfirm(
        '确认删除账号与保存的凭证？',
        '删除后，已加密保存的 openId、续充偏好与执行日志将立即清除，次日起不再自动续充。',
        async () => {
          await api('/api/account', { method: 'DELETE' });
          localStorage.removeItem('np_eid');
          showGate('bind');
        }
      );
    });

    window.addEventListener('resize', () => {
      if (amapInstance) amapInstance.resize();
    });
  }

  async function boot() {
    bindEvents();
    try {
      const { data } = await api('/api/auth/session');
      if (data.inviteRequired) $('invite-wrap').hidden = false;
      if (data.authenticated) {
        showApp();
        const [{ data: stData }] = await Promise.all([api('/api/state'), loadZjuStations()]);
        if (stData.ok) renderDashboard(stData);
      } else {
        showGate();
      }
    } catch {
      showGate();
    }
  }

  boot();
})();
