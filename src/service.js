/**
 * 多用户核心业务服务（检测、下单、状态面板、D1 定时调度）
 */

import {
  encryptSecret,
  decryptSecret,
  hashPin,
  verifyPin,
  randomUid,
} from './crypto.js';
import {
  NeptuneClient,
  DEFAULT_BASE_URL,
  DEFAULT_CONFIRM_ATTEMPTS,
  beijingNow,
  bjParts,
  bjStamp,
  bjDayStr,
  bjTerm,
  bjToTs,
  parseNeptuneLink,
  parseDevicePorts,
  getPortStatus,
  PORT_STATUS,
  normalizeRecord,
  buildChargeParams,
} from './neptune.js';

const MAX_CRON_SUBREQUESTS = 34; // 预留安全余量，严格低于 Cloudflare 免费版单次 50 subrequests 上限
const MAX_DAILY_AUTO_ATTEMPTS = 9; // 06:05~06:55(每5分钟) + 07:00~07:45(兜底补跑) 最多尝试 9 次
const MIN_RETRY_INTERVAL_MS = 4 * 60 * 1000; // 两次自动重试至少间隔 4 分钟
const CRON_LEASE_SEC = 240;

function centsToYuan(cents) {
  return `¥${(Number(cents || 0) / 100).toFixed(2)}`;
}

function hmBeijing(tsMs) {
  const p = bjParts(beijingNow(Number(tsMs)));
  return `${String(p.hh).padStart(2, '0')}:${String(p.mm).padStart(2, '0')}`;
}

/**
 * 计算断电检测时间窗口 [winStart, winEnd]
 * - 使用 Number.isFinite 解析时分，避免 00:xx 被 `|| 22` / `|| 4` 篡改
 * - 起止完全相同时（如 00:00~00:00）回退为默认 22:00~04:00
 * - 当起点在凌晨且早于终点（如 00:00~04:00）时，起止均取今天日期；否则跨午夜取昨晚~今晨
 */
export function computeDetectionWindow(nowMs = Date.now(), windowStart = '22:00', windowEnd = '04:00') {
  const [shPart, smPart] = String(windowStart || '22:00').split(':');
  const [ehPart, emPart] = String(windowEnd || '04:00').split(':');
  const shRaw = shPart !== undefined && shPart.trim() !== '' ? Number(shPart) : NaN;
  const smRaw = smPart !== undefined && smPart.trim() !== '' ? Number(smPart) : NaN;
  const ehRaw = ehPart !== undefined && ehPart.trim() !== '' ? Number(ehPart) : NaN;
  const emRaw = emPart !== undefined && emPart.trim() !== '' ? Number(emPart) : NaN;

  let sh = Number.isFinite(shRaw) ? shRaw : 22;
  let sm = Number.isFinite(smRaw) ? smRaw : 0;
  let eh = Number.isFinite(ehRaw) ? ehRaw : 4;
  let em = Number.isFinite(emRaw) ? emRaw : 0;

  if (sh === eh && sm === em) {
    sh = 22;
    sm = 0;
    eh = 4;
    em = 0;
  }

  const todayParts = bjParts(beijingNow(nowMs));
  const yestParts = bjParts(beijingNow(nowMs - 86400000));
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;

  if (startMin < endMin && sh < 12) {
    return {
      winStart: bjToTs(todayParts.y, todayParts.m, todayParts.d, sh, sm),
      winEnd: bjToTs(todayParts.y, todayParts.m, todayParts.d, eh, em),
    };
  }

  return {
    winStart: bjToTs(yestParts.y, yestParts.m, yestParts.d, sh, sm),
    winEnd: bjToTs(todayParts.y, todayParts.m, todayParts.d, eh, em),
  };
}

/**
 * 在时间窗口 [startTs, endTs] 内挑选昨晚断电中断的充电记录
 * - strict: 只认 endtype === 39
 * - smart : 优先 endtype === 39；否则排除主动/充满/故障结束（2,3,4），识别充电时长 >= minMinutes 且明显未充够上限的中断记录
 * - loose : 窗口内最新一条记录
 */
export function pickPowerOffRecord(
  logs,
  startTs,
  endTs,
  mode = 'smart',
  { minMinutes = 15, maxMinutes = 480 } = {}
) {
  const inWindow = (logs || [])
    .filter((r) => {
      const ts = Number(r.enddt);
      return Number.isFinite(ts) && ts > 0 && ts >= startTs && ts <= endTs;
    })
    .sort((a, b) => Number(b.enddt) - Number(a.enddt));

  if (!inWindow.length) {
    return { record: null, candidates: 0, mode, reason: '' };
  }

  const isExplicitPowerOff = (r) => Number(r.endtype) === 39;

  if (mode === 'strict') {
    const rec = inWindow.find(isExplicitPowerOff) || null;
    return {
      record: rec,
      candidates: inWindow.length,
      mode,
      reason: rec ? `${hmBeijing(rec.enddt)} 断电结束（结束码 39）` : '',
    };
  }

  if (mode === 'loose') {
    const rec = inWindow[0];
    return {
      record: rec,
      candidates: inWindow.length,
      mode,
      reason: `${hmBeijing(rec.enddt)} 结束（宽松模式匹配）`,
    };
  }

  // smart 模式（默认）
  const explicit = inWindow.find(isExplicitPowerOff);
  if (explicit) {
    return {
      record: explicit,
      candidates: inWindow.length,
      mode: 'smart',
      reason: `${hmBeijing(explicit.enddt)} 断电结束（结束码 39）`,
    };
  }

  const selfStopped = (r) => [2, 3, 4].includes(Number(r.endtype));
  const earlyCutoff = inWindow.find((r) => {
    const mins = Number(r.chargetime) || 0;
    return !selfStopped(r) && mins >= minMinutes && mins < maxMinutes * 0.9;
  });

  return {
    record: earlyCutoff || null,
    candidates: inWindow.length,
    mode: 'smart',
    reason: earlyCutoff
      ? `${hmBeijing(earlyCutoff.enddt)} 仅充 ${Number(earlyCutoff.chargetime)} 分钟即被切断（智能识别断电）`
      : '',
  };
}

export function summarizeDevice(info, devaddress) {
  const ports = parseDevicePorts(info.portstatur || '');
  const free = ports.filter((p) => p.key === 'free').length;
  const busy = ports.filter((p) => p.key === 'busy' || p.key === 'float').length;
  const fault = ports.filter((p) => p.key === 'fault').length;
  const efee = Number(info.efee) || 0;
  const eCharge = Number(info.eCharge) || 0;
  const serviceCharge = Number(info.serviceCharge) || 0;
  return {
    address: String(info.devaddress || devaddress),
    name: info.devdescript || `设备 ${devaddress}`,
    workTime: info.workTime || '06:00-24:00',
    isWorkTime: info.isWorkTime !== undefined && info.isWorkTime !== null ? Number(info.isWorkTime) : 1,
    portSize: Number(info.portSize) || ports.length,
    ports,
    free,
    busy,
    fault,
    price: Number(((efee || eCharge + serviceCharge) / 100).toFixed(2)),
  };
}

/**
 * 并行查询某个充电站下全部尼普顿主控器（最多 15 台）的实时单口状态
 */
export async function fetchStationControllers({
  devids = [],
  areaId = '6',
  baseUrl = DEFAULT_BASE_URL,
  fetchImpl = (...a) => globalThis.fetch(...a),
}) {
  const uniqueIds = [...new Set(devids.map((x) => String(x || '').trim()).filter((x) => /^\d{6,14}$/.test(x)))].slice(
    0,
    15
  );
  if (!uniqueIds.length) {
    return { ok: true, fetchedAt: Date.now(), controllers: [], totals: { free: 0, busy: 0, fault: 0, total: 0 } };
  }

  const settled = await Promise.allSettled(
    uniqueIds.map(async (dev) => {
      const body = new URLSearchParams({ areaId: String(areaId || '6'), devaddress: dev });
      const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/wxn/getDeviceInfo`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'User-Agent': 'Mozilla/5.0 MicroMessenger/8.0',
        },
        body,
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!json.success || !json.obj) throw new Error(json.msg || '查询失败');
      return { ok: true, ...summarizeDevice(json.obj, dev) };
    })
  );

  const controllers = settled.map((r, idx) => {
    const dev = uniqueIds[idx];
    if (r.status === 'fulfilled') return r.value;
    return {
      ok: false,
      address: dev,
      name: `设备 ${dev}`,
      error: String(r.reason?.message || r.reason),
      workTime: '',
      isWorkTime: 1,
      portSize: 0,
      free: 0,
      busy: 0,
      fault: 0,
      price: 0,
      ports: [],
    };
  });

  const totals = {
    free: controllers.reduce((n, c) => n + c.free, 0),
    busy: controllers.reduce((n, c) => n + c.busy, 0),
    fault: controllers.reduce((n, c) => n + c.fault, 0),
    total: controllers.reduce((n, c) => n + c.ports.length, 0),
  };

  return { ok: true, fetchedAt: Date.now(), controllers, totals };
}

/**
 * 粘贴尼普顿链接 -> 校验归属一致性 -> AES-256-GCM 加密入库（支持首次注册与本人更新链接/重置口令）
 */
export async function bindUserByLink({
  db,
  masterKey,
  baseUrl = DEFAULT_BASE_URL,
  rawLink,
  pin,
  inviteCode = '',
  requiredInviteCode = '',
  fetchImpl,
}) {
  const cleanPin = String(pin || '').trim();
  if (cleanPin.length < 6 || cleanPin.length > 24) {
    throw new Error('请设置 6～24 位的独立访问口令');
  }

  const parsed = parseNeptuneLink(rawLink);
  const existing = await db
    .prepare('SELECT uid FROM users WHERE area_id = ? AND employee_id = ?')
    .bind(parsed.areaId, parsed.employeeId)
    .first();

  // 邀请码仅在新用户首次绑定时要求（若服务端设置了 INVITE_CODE）
  const expectedInvite = String(requiredInviteCode || '').trim();
  if (!existing && expectedInvite && String(inviteCode || '').trim() !== expectedInvite) {
    throw new Error('邀请码不正确，请向分享网址给你的同学确认邀请码');
  }

  const client = new NeptuneClient({
    openId: parsed.openId,
    areaId: parsed.areaId,
    employeeId: parsed.employeeId,
    baseUrl,
    fetchImpl,
  });

  const userInfo = await client.getUserInfo();
  const realEid = String(userInfo.employeeid || '').trim();
  const realArea = String(userInfo.areaid || parsed.areaId).trim();

  // 核心安全校验：openId 反查出的 employeeid 必须与链接里的 employeeId 完全一致
  if (!realEid || realEid !== String(parsed.employeeId)) {
    throw new Error(
      `身份校验未通过：链接中的 openId 归属账号与用户编号（${parsed.employeeId}）不一致，请本人重新在「个人中心」获取完整链接`
    );
  }

  const balance = Number(userInfo.readyaccountmoney) || 0;
  const nickname = String(userInfo.nickname || `用户${realEid}`).trim();

  // 顺手读取最近一条充电记录，初始化常用桩位与端口（失败不阻断绑定）
  let lastDev = '';
  let lastPort = '';
  try {
    const logs = await client.getChargeLog(bjTerm(), realEid);
    if (logs.length > 0) {
      const sorted = [...logs].sort((a, b) => Number(b.enddt || 0) - Number(a.enddt || 0));
      lastDev = String(sorted[0].devaddress || '');
      const pNum = Number.parseInt(String(sorted[0].devport || ''), 10);
      lastPort = Number.isInteger(pNum) && pNum > 0 ? String(pNum) : '';
    }
  } catch {
    // 忽略非致命记录查询错误
  }

  const openIdEnc = await encryptSecret(parsed.openId, masterKey);
  const pinHash = await hashPin(cleanPin);
  const now = Date.now();
  const uid = existing?.uid || randomUid();

  await db
    .prepare(
      `INSERT INTO users (
         uid, area_id, employee_id, nickname, open_id_enc, pin_hash,
         auto_enabled, auto_time, match_mode, amount_mode, window_start, window_end,
         last_balance, last_devaddress, last_port, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 1, '06:05', 'smart', 'all', '22:00', '04:00', ?, ?, ?, ?, ?)
       ON CONFLICT(area_id, employee_id) DO UPDATE SET
         nickname = excluded.nickname,
         open_id_enc = excluded.open_id_enc,
         pin_hash = excluded.pin_hash,
         last_balance = excluded.last_balance,
         last_devaddress = CASE WHEN excluded.last_devaddress != '' THEN excluded.last_devaddress ELSE users.last_devaddress END,
         last_port = CASE WHEN excluded.last_port != '' THEN excluded.last_port ELSE users.last_port END,
         updated_at = excluded.updated_at`
    )
    .bind(uid, realArea, realEid, nickname, openIdEnc, pinHash, balance, lastDev, lastPort, now, now)
    .run();

  const saved = await db
    .prepare('SELECT uid, area_id, employee_id, nickname FROM users WHERE area_id = ? AND employee_id = ?')
    .bind(realArea, realEid)
    .first();

  return {
    uid: saved.uid,
    areaId: saved.area_id,
    employeeId: saved.employee_id,
    nickname: saved.nickname,
    balance,
    isUpdate: !!existing,
  };
}

export async function loginUserByPin({ db, employeeId, areaId = '6', pin }) {
  const eid = String(employeeId || '').trim().replace(/^\d+-/, (prefix) => {
    areaId = prefix.slice(0, -1);
    return '';
  });
  if (!eid || !/^\d+$/.test(eid)) {
    throw new Error('请输入有效的用户编号（例如 1063803 或 6-1063803）');
  }
  const cleanPin = String(pin || '').trim();
  if (!cleanPin) {
    throw new Error('请输入访问口令');
  }

  const user = await db
    .prepare('SELECT uid, area_id, employee_id, nickname, pin_hash FROM users WHERE area_id = ? AND employee_id = ?')
    .bind(String(areaId || '6'), eid)
    .first();

  if (!user) {
    throw new Error('未找到该用户编号，请先切换到「首次绑定」粘贴尼普顿链接接入');
  }

  const ok = await verifyPin(cleanPin, user.pin_hash);
  if (!ok) {
    throw new Error('访问口令错误（若忘记口令，可在「首次绑定 / 更新链接」重新粘贴本人尼普顿链接重置）');
  }

  return {
    uid: user.uid,
    areaId: user.area_id,
    employeeId: user.employee_id,
    nickname: user.nickname,
  };
}

async function appendRun(db, { uid, triggerType, result, message, devaddress = '', port = '', amountCents = 0, durationMs = 0 }) {
  await db
    .prepare(
      `INSERT INTO runs (uid, ts, trigger_type, result, message, devaddress, port, amount_cents, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(uid, Date.now(), triggerType, result, message, String(devaddress || ''), String(port || ''), Number(amountCents) || 0, Number(durationMs) || 0)
    .run();
}

/**
 * 计算下一次 06:05 早晨自动续充调度所属日期 YYYYMMDD（北京时间）
 * - 00:00 ~ 07:39（含凌晨断电后及早晨补跑窗口结束前）：取今日
 * - 07:40 ~ 23:59：取明日
 */
export function computeNextAutoDay(nowMs = Date.now()) {
  const bj = bjParts(beijingNow(nowMs));
  const minuteOfDay = bj.hh * 60 + bj.mm;
  if (minuteOfDay < 7 * 60 + 40) {
    return bjDayStr(nowMs, 0);
  }
  return bjDayStr(nowMs, 1);
}

/**
 * 保存用户单次 06:05 来电自动充预约（零 DDL 变更，存于 meta 表 key = 'reserve:' + uid）
 */
export async function saveUserReservation({
  db,
  userRow,
  devaddress,
  port,
  amountMode,
  deviceName,
  baseUrl = DEFAULT_BASE_URL,
  nowMs = Date.now(),
  fetchImpl,
}) {
  const cleanDev = String(devaddress || '').trim();
  if (!/^\d{6,14}$/.test(cleanDev)) {
    throw new Error('请输入有效的充电桩设备号（通常为 8 位数字）');
  }

  const rawPort = String(port ?? '').trim();
  const portNum = /^\d+$/.test(rawPort) ? Number.parseInt(rawPort, 10) : NaN;
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 24) {
    throw new Error('请选择有效的插座编号（1～24）');
  }

  const chosenAmt = ['all', '200', '100'].includes(amountMode) ? amountMode : (userRow?.amount_mode || 'all');

  let resolvedName = String(deviceName || '').trim();
  if (!resolvedName) {
    let devInfo = null;
    try {
      const client = new NeptuneClient({
        openId: '',
        areaId: userRow?.area_id || '6',
        employeeId: userRow?.employee_id || '',
        baseUrl,
        fetchImpl,
      });
      devInfo = await client.getDeviceInfo(cleanDev);
      if (devInfo?.devdescript) {
        resolvedName = String(devInfo.devdescript).trim();
      }
    } catch {
      // 网络抖动或设备离线时回退默认名称，不阻断夜间预约
    }
    if (devInfo?.portSize && portNum > Number(devInfo.portSize)) {
      throw new Error(`物理端口 ${portNum} 超出设备范围（共 ${devInfo.portSize} 口）`);
    }
  }

  const targetDay = computeNextAutoDay(nowMs);
  const reservation = {
    targetDay,
    devaddress: cleanDev,
    deviceName: resolvedName || `设备 ${cleanDev}`,
    port: String(portNum),
    amountMode: chosenAmt,
    createdAt: nowMs,
  };

  await db
    .prepare('INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = ?2')
    .bind(`reserve:${userRow.uid}`, JSON.stringify(reservation))
    .run();

  if (targetDay === bjDayStr(nowMs, 0) && (userRow?.last_success_day || '') !== targetDay) {
    await db
      .prepare(
        "UPDATE users SET sched_day = ?1, sched_state = 'pending', sched_attempts = 0, last_attempt_at = 0, updated_at = ?2 WHERE uid = ?3"
      )
      .bind(targetDay, nowMs, userRow.uid)
      .run();
  }

  return reservation;
}

export async function cancelUserReservation({ db, uid }) {
  await db
    .prepare('DELETE FROM meta WHERE k = ?')
    .bind(`reserve:${uid}`)
    .run();
  return null;
}

export async function getUserReservation({ db, uid, nowMs = Date.now() }) {
  const row = await db
    .prepare('SELECT v FROM meta WHERE k = ?')
    .bind(`reserve:${uid}`)
    .first();
  if (!row || !row.v) return null;

  let parsed = null;
  try {
    parsed = JSON.parse(row.v);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.targetDay) {
    return null;
  }

  if (String(parsed.targetDay) < bjDayStr(nowMs, 0)) {
    await db
      .prepare('DELETE FROM meta WHERE k = ?')
      .bind(`reserve:${uid}`)
      .run()
      .catch(() => {});
    return null;
  }

  return parsed;
}

/**
 * 单用户检测与续充执行器
 * - dryRun=true：仅检测与预览参数，绝不调用 beginCharge
 * - force=true ：使用最近一次充电记录的设备与物理端口直接恢复充电
 */
export async function executeUserCharge({
  db,
  userRow,
  masterKey,
  baseUrl = DEFAULT_BASE_URL,
  maxChargeTime = 480,
  minDetectMinutes = 15,
  triggerType = 'manual',
  dryRun = false,
  force = false,
  directTarget = null,
  amountModeOverride = null,
  nowMs = Date.now(),
  fetchImpl,
  sleepImpl,
  onSubrequest,
  maxConfirmAttempts = DEFAULT_CONFIRM_ATTEMPTS,
}) {
  const startedAt = Date.now();
  const steps = [];
  const pushStep = (step, level, msg) => {
    steps.push({ t: bjStamp().slice(11), step, level, msg });
  };

  let openId;
  try {
    openId = await decryptSecret(userRow.open_id_enc, masterKey);
  } catch {
    throw new Error('账户加密凭证无法解密，请重新粘贴尼普顿链接绑定');
  }

  const client = new NeptuneClient({
    openId,
    areaId: userRow.area_id,
    employeeId: userRow.employee_id,
    baseUrl,
    fetchImpl,
    sleepImpl,
    onSubrequest,
  });

  let userInfo = null;
  let realEid = String(userRow.employee_id || '');
  let balance = Number(userRow.last_balance) || 0;

  const loadAccount = async () => {
    if (userInfo) return;
    pushStep('account', 'info', '正在校验尼普顿账户与余额…');
    userInfo = await client.getUserInfo();
    realEid = String(userInfo.employeeid || '');
    if (!realEid || realEid !== String(userRow.employee_id)) {
      throw new Error('账户归属校验异常（openId 已失效或变更），请重新粘贴尼普顿链接更新');
    }
    balance = Number(userInfo.readyaccountmoney) || 0;
    pushStep(
      'account',
      balance >= 100 ? 'ok' : 'warn',
      `当前余额 ${centsToYuan(balance)}${balance >= 100 ? '' : '（不足 1 元，无法启动充电）'}`
    );
  };

  // auto 定时巡检先查 getChargeLog，无断电记录时仅耗费 1 个 subrequest 即快速返回
  const useAutoLogFirst = triggerType === 'auto' && !directTarget && !force && !dryRun;
  if (!useAutoLogFirst) {
    await loadAccount();
  }

  let targetRecord = null;
  let matchReason = '';

  if (directTarget && directTarget.devaddress && directTarget.port) {
    const cleanPort = String(Number.parseInt(String(directTarget.port), 10));
    targetRecord = {
      devaddress: String(directTarget.devaddress).trim(),
      port: cleanPort,
    };
    matchReason =
      triggerType === 'reserve' ? '06:05 来电自动充预约插座' : '用户手动点选空闲插座充电';

    if (triggerType === 'reserve') {
      let activeOrder = null;
      try {
        activeOrder = await client.getActiveCharge();
      } catch {
        // 忽略瞬时查询抖动，不中断后续预约充电流程
      }
      if (activeOrder) {
        const activeDev = String(activeOrder.devaddress || targetRecord.devaddress);
        const activePort = String(
          Number.parseInt(String(activeOrder.devport || targetRecord.port), 10) || targetRecord.port
        );
        const msg = `当前已有正在进行的充电订单（设备 ${activeDev} · ${activePort} 号口），跳过重复下单`;
        pushStep('detect', 'skip', msg);
        if (!dryRun) {
          await appendRun(db, {
            uid: userRow.uid,
            triggerType,
            result: 'already',
            message: msg,
            devaddress: activeDev,
            port: activePort,
            durationMs: Date.now() - startedAt,
          });
        }
        return { ok: true, result: 'already', message: msg, steps, balance, record: targetRecord };
      }
    }

    pushStep(
      'detect',
      'ok',
      triggerType === 'reserve'
        ? `执行 06:05 预约充电：设备 ${targetRecord.devaddress} · ${targetRecord.port} 号物理口`
        : `已锁定目标插座：设备 ${targetRecord.devaddress} · ${targetRecord.port} 号物理口`
    );
  } else if (force) {
    const bjNow = beijingNow(nowMs);
    const curTerm = bjTerm(bjNow);
    pushStep('history', 'info', `读取 ${curTerm} 充电记录…`);
    const logs = [...(await client.getChargeLog(curTerm, realEid))];
    if (logs.length === 0 && bjNow.getUTCDate() <= 3) {
      const prevMonth = new Date(bjNow.getTime() - bjNow.getUTCDate() * 86400000);
      const prevTerm = bjTerm(prevMonth);
      pushStep('history', 'info', `当月暂无记录，补充读取 ${prevTerm} 充电记录…`);
      logs.push(...(await client.getChargeLog(prevTerm, realEid)));
    }
    pushStep('history', 'ok', `共获取 ${logs.length} 条充电记录`);

    if (!logs.length) {
      const msg = '暂无历史充电记录，无法确定常用充电桩与端口';
      pushStep('detect', 'fail', msg);
      return { ok: false, result: 'no_record', message: msg, steps, balance };
    }
    const sorted = [...logs].sort((a, b) => Number(b.enddt || 0) - Number(a.enddt || 0));
    targetRecord = normalizeRecord(sorted[0]);
    matchReason = '强制使用最近一次充电的设备与端口';
    pushStep('detect', 'ok', `定位最近使用端口：设备 ${targetRecord.devaddress} · ${targetRecord.port} 号物理口`);
  } else {
    // 按检测窗口实际跨月情况决定是否查上月账单（仅在 winStart 落入上月时才查 2 个月）
    const { winStart, winEnd } = computeDetectionWindow(nowMs, userRow.window_start, userRow.window_end);
    const bjNow = beijingNow(nowMs);
    const curTerm = bjTerm(bjNow);
    const startTerm = bjTerm(beijingNow(winStart));
    const terms = startTerm !== curTerm ? [curTerm, startTerm] : [curTerm];

    pushStep('history', 'info', `读取 ${terms.join(' / ')} 充电记录…`);
    const logs = [];
    for (const t of terms) {
      const list = await client.getChargeLog(t, realEid);
      logs.push(...list);
    }
    pushStep('history', 'ok', `共获取 ${logs.length} 条充电记录`);

    const hit = pickPowerOffRecord(logs, winStart, winEnd, userRow.match_mode || 'smart', {
      minMinutes: minDetectMinutes,
      maxMinutes: maxChargeTime,
    });

    if (!hit.record) {
      const why = hit.candidates
        ? `昨晚断电窗口内有 ${hit.candidates} 条记录（均为充满或主动结束），无需续充`
        : '昨晚断电窗口内没有结束的充电记录，无需续充';
      pushStep('detect', 'skip', why);
      if (!dryRun) {
        await appendRun(db, {
          uid: userRow.uid,
          triggerType,
          result: 'no_record',
          message: why,
          durationMs: Date.now() - startedAt,
        });
      }
      return { ok: true, result: 'no_record', message: why, steps, balance };
    }

    await loadAccount();

    const raw = hit.record;
    targetRecord = normalizeRecord(raw);
    matchReason = hit.reason;

    // 防重复扣费锁：如果同设备同物理口在该断电记录之后已经有 >= 5 分钟的新订单，不再重复下单
    const recharged = logs.filter(
      (r) =>
        String(r.devaddress) === String(raw.devaddress) &&
        Number.parseInt(String(r.devport), 10) === Number.parseInt(String(raw.devport), 10) &&
        String(r.begindt || '') > String(raw.begindt || '') &&
        Number(r.chargetime) >= 5
    );

    if (recharged.length > 0) {
      const doneRec = normalizeRecord(recharged[0]);
      const msg = `${doneRec.beginLabel} 已在该端口续充过（${doneRec.minutes} 分钟），跳过重复下单`;
      pushStep('detect', 'skip', msg);
      if (!dryRun) {
        await appendRun(db, {
          uid: userRow.uid,
          triggerType,
          result: 'already',
          message: msg,
          devaddress: targetRecord.devaddress,
          port: targetRecord.port,
          durationMs: Date.now() - startedAt,
        });
      }
      return { ok: true, result: 'already', message: msg, steps, balance, record: targetRecord };
    }

    // 检查是否已有正在充电中的在途订单（getChargeLog 仅返回已结束订单）
    let activeOrder = null;
    try {
      activeOrder = await client.getActiveCharge();
    } catch {
      // 忽略瞬时查询抖动，不中断后续续充流程
    }
    if (activeOrder) {
      const activeDev = String(activeOrder.devaddress || targetRecord.devaddress);
      const activePort = String(
        Number.parseInt(String(activeOrder.devport || targetRecord.port), 10) || targetRecord.port
      );
      const msg = `当前已有正在进行的充电订单（设备 ${activeDev} · ${activePort} 号口），跳过重复下单`;
      pushStep('detect', 'skip', msg);
      if (!dryRun) {
        await appendRun(db, {
          uid: userRow.uid,
          triggerType,
          result: 'already',
          message: msg,
          devaddress: activeDev,
          port: activePort,
          durationMs: Date.now() - startedAt,
        });
      }
      return { ok: true, result: 'already', message: msg, steps, balance, record: targetRecord };
    }

    pushStep(
      'detect',
      'ok',
      `命中昨晚断电记录：设备 ${targetRecord.devaddress} · ${targetRecord.port} 号物理口 · ${matchReason}`
    );
  }

  // 更新最新余额快照
  await db
    .prepare('UPDATE users SET last_balance = ?, nickname = ?, updated_at = ? WHERE uid = ?')
    .bind(balance, String(userInfo.nickname || userRow.nickname || `用户${realEid}`), Date.now(), userRow.uid)
    .run();

  // 3. 查询设备与 1-based 物理端口空闲状态
  pushStep('device', 'info', `查询设备 ${targetRecord.devaddress} 实时插座状态…`);
  const deviceInfo = await client.getDeviceInfo(targetRecord.devaddress);
  const deviceSummary = summarizeDevice(deviceInfo, targetRecord.devaddress);
  const portCode = getPortStatus(deviceInfo.portstatur || '', targetRecord.port);

  await db
    .prepare('UPDATE users SET last_devaddress = ?, last_port = ? WHERE uid = ?')
    .bind(targetRecord.devaddress, targetRecord.port, userRow.uid)
    .run();

  if (portCode === null) {
    const msg = `物理端口 ${targetRecord.port} 超出设备范围（共 ${deviceSummary.portSize} 口）`;
    pushStep('port', 'fail', msg);
    if (!dryRun) {
      await appendRun(db, {
        uid: userRow.uid,
        triggerType,
        result: 'error',
        message: msg,
        devaddress: targetRecord.devaddress,
        port: targetRecord.port,
        durationMs: Date.now() - startedAt,
      });
    }
    return { ok: false, result: 'error', message: msg, steps, balance, device: deviceSummary };
  }

  const amountMode = amountModeOverride || userRow.amount_mode || 'all';
  const targetObj = {
    devaddress: targetRecord.devaddress,
    deviceName: deviceSummary.name,
    port: targetRecord.port,
    amountMode,
  };

  if (portCode !== '0') {
    if (portCode === '4' && triggerType !== 'reserve' && triggerType !== 'auto') {
      const msg = `${deviceSummary.name} · ${targetRecord.port} 号口当前「离线」（夜间可能物理拉闸断电），暂无法立即通电`;
      pushStep('port', 'fail', msg);
      if (!dryRun) {
        await appendRun(db, {
          uid: userRow.uid,
          triggerType,
          result: 'error',
          message: msg,
          devaddress: targetRecord.devaddress,
          port: targetRecord.port,
          durationMs: Date.now() - startedAt,
        });
      }
      return {
        ok: false,
        result: 'error',
        canReserve: true,
        message: msg,
        steps,
        balance,
        record: targetRecord,
        device: deviceSummary,
        target: targetObj,
      };
    }

    const statusLabel = PORT_STATUS[portCode]?.label || `非空闲(${portCode})`;
    const msg = `${deviceSummary.name} · ${targetRecord.port} 号口当前「${statusLabel}」，暂不可续充`;
    pushStep('port', 'fail', msg);
    if (!dryRun) {
      await appendRun(db, {
        uid: userRow.uid,
        triggerType,
        result: 'port_busy',
        message: msg,
        devaddress: targetRecord.devaddress,
        port: targetRecord.port,
        durationMs: Date.now() - startedAt,
      });
    }
    return {
      ok: false,
      result: 'port_busy',
      message: msg,
      steps,
      balance,
      record: targetRecord,
      device: deviceSummary,
    };
  }

  pushStep('port', 'ok', `${deviceSummary.name} · ${targetRecord.port} 号物理口当前空闲，准备就绪`);

  const requiredCents = amountMode === '200' ? 200 : amountMode === '100' ? 100 : 100;
  if (balance < requiredCents) {
    const msg = `账户余额 ${centsToYuan(balance)} 不足最低启动金额 ${centsToYuan(requiredCents)}`;
    pushStep('charge', 'fail', msg);
    if (!dryRun) {
      await appendRun(db, {
        uid: userRow.uid,
        triggerType,
        result: 'balance_low',
        message: msg,
        devaddress: targetRecord.devaddress,
        port: targetRecord.port,
        durationMs: Date.now() - startedAt,
      });
    }
    return { ok: false, result: 'balance_low', message: msg, steps, balance, record: targetRecord, device: deviceSummary };
  }

  const previewParams = buildChargeParams({
    devaddress: targetRecord.devaddress,
    port: targetRecord.port,
    beforemoney: balance,
    deviceInfo,
    areaId: userRow.area_id,
    openId: '***',
    amountMode,
  });

  if (dryRun) {
    const paramDesc = `money=${previewParams.money}${previewParams.yuan7 ? `, yuan7=${previewParams.yuan7}` : ''}`;
    const modeLabel =
      amountMode === '100'
        ? `1.00 元试充（${paramDesc}）`
        : amountMode === '200'
          ? `2.00 元（${paramDesc}）`
          : `按余额充满（档位码 ${paramDesc}）`;
    const msg = `检测就绪：${deviceSummary.name} ${targetRecord.port} 号口空闲，可按「${modeLabel}」恢复充电`;
    pushStep('preview', 'ok', msg);
    return {
      ok: true,
      result: 'dry_run',
      message: msg,
      steps,
      balance,
      record: targetRecord,
      device: deviceSummary,
      target: {
        devaddress: targetRecord.devaddress,
        deviceName: deviceSummary.name,
        port: targetRecord.port,
        amountMode,
        moneyParam: previewParams.money,
        yuan7Param: previewParams.yuan7,
        beforemoneyCents: balance,
      },
    };
  }

  // 4. 正式提交启动充电 + 6 秒间隔轮询 msgflag 硬件确认
  const orderCents = amountMode === '100' ? 100 : amountMode === '200' ? 200 : balance;
  pushStep(
    'charge',
    'info',
    `正在呼叫充电桩主控器（设备 ${targetRecord.devaddress} · ${targetRecord.port} 号口），等待 4G 硬件响应…`
  );

  const chargeRes = await client.beginCharge({
    devaddress: targetRecord.devaddress,
    port: targetRecord.port,
    beforemoney: balance,
    deviceInfo,
    amountMode,
    maxConfirmAttempts,
  });

  if (chargeRes.success) {
    const msg = `已恢复充电：${deviceSummary.name} · ${targetRecord.port} 号口（第 ${chargeRes.attempts} 次硬件确认成功）`;
    pushStep('charge', 'ok', msg);
    await db
      .prepare('DELETE FROM meta WHERE k = ?')
      .bind(`reserve:${userRow.uid}`)
      .run()
      .catch(() => {});
    await appendRun(db, {
      uid: userRow.uid,
      triggerType,
      result: 'success',
      message: msg,
      devaddress: targetRecord.devaddress,
      port: targetRecord.port,
      amountCents: orderCents,
      durationMs: Date.now() - startedAt,
    });
    return {
      ok: true,
      result: 'success',
      message: msg,
      steps,
      balance,
      record: targetRecord,
      device: deviceSummary,
    };
  }

  if (chargeRes.code === 'balance_low') {
    const msg = chargeRes.msg || '账户余额不足（未达该设备预扣门槛），请先在微信充值';
    pushStep('charge', 'fail', msg);
    await appendRun(db, {
      uid: userRow.uid,
      triggerType,
      result: 'balance_low',
      message: msg,
      devaddress: targetRecord.devaddress,
      port: targetRecord.port,
      durationMs: Date.now() - startedAt,
    });
    return {
      ok: false,
      result: 'balance_low',
      message: msg,
      steps,
      balance,
      record: targetRecord,
      device: deviceSummary,
    };
  }

  // 主控器超时兜底：若 4G 回执晚到但硬件其实已通电启动，复查一次 /wxn/isChargeing
  const isNoResponse = String(chargeRes.msg || '').includes('设备无响应');
  if (isNoResponse) {
    try {
      await client.sleepImpl(2000);
      const active = await client.getActiveCharge();
      if (active && String(active.devaddress || '') === String(targetRecord.devaddress)) {
        const msg = `已恢复充电：${deviceSummary.name} · ${targetRecord.port} 号口（硬件延迟回执确认在充）`;
        pushStep('charge', 'ok', msg);
        await db
          .prepare('DELETE FROM meta WHERE k = ?')
          .bind(`reserve:${userRow.uid}`)
          .run()
          .catch(() => {});
        await appendRun(db, {
          uid: userRow.uid,
          triggerType,
          result: 'success',
          message: msg,
          devaddress: targetRecord.devaddress,
          port: targetRecord.port,
          amountCents: orderCents,
          durationMs: Date.now() - startedAt,
        });
        return {
          ok: true,
          result: 'success',
          message: msg,
          steps,
          balance,
          record: targetRecord,
          device: deviceSummary,
        };
      }
    } catch {
      // 忽略兜底查询异常，继续记录常规错误
    }
  }

  const errMsg = `启动充电未成功：${chargeRes.msg || '主控器未响应'}`;
  pushStep('charge', 'fail', errMsg);
  await appendRun(db, {
    uid: userRow.uid,
    triggerType,
    result: 'error',
    message: errMsg,
    devaddress: targetRecord.devaddress,
    port: targetRecord.port,
    durationMs: Date.now() - startedAt,
  });

  return {
    ok: false,
    result: 'error',
    ...(isNoResponse ? { canReserve: true, target: targetObj } : {}),
    message: errMsg,
    steps,
    balance,
    record: targetRecord,
    device: deviceSummary,
  };
}

/**
 * 构建已登录用户的个人控制台状态（完全隔离，只读取当前 uid 的数据）
 */
export async function buildUserDashboardState({ db, userRow, masterKey, baseUrl = DEFAULT_BASE_URL, fetchImpl }) {
  const openId = await decryptSecret(userRow.open_id_enc, masterKey);
  const client = new NeptuneClient({
    openId,
    areaId: userRow.area_id,
    employeeId: userRow.employee_id,
    baseUrl,
    fetchImpl,
  });

  const userInfo = await client.getUserInfo();
  const balance = Number(userInfo.readyaccountmoney) || 0;
  const nickname = String(userInfo.nickname || userRow.nickname || `用户${userRow.employee_id}`);

  const now = beijingNow();
  const rawLogs = await client.getChargeLog(bjTerm(now), String(userInfo.employeeid || userRow.employee_id));
  const records = rawLogs.map(normalizeRecord).sort((a, b) => (b.endTs || 0) - (a.endTs || 0));
  const latestRecord = records[0] || null;

  const targetDev = latestRecord?.devaddress || userRow.last_devaddress || '';
  const targetPort = latestRecord?.port || userRow.last_port || '';

  let device = null;
  if (targetDev) {
    try {
      const devInfo = await client.getDeviceInfo(targetDev);
      device = summarizeDevice(devInfo, targetDev);
    } catch {
      // 设备离线或短暂超时不影响账户面板展示
    }
  }

  await db
    .prepare(
      'UPDATE users SET nickname = ?, last_balance = ?, last_devaddress = ?, last_port = ?, updated_at = ? WHERE uid = ?'
    )
    .bind(nickname, balance, targetDev, targetPort, Date.now(), userRow.uid)
    .run();

  const runsRows = await db
    .prepare(
      'SELECT id, ts, trigger_type, result, message, devaddress, port, amount_cents, duration_ms FROM runs WHERE uid = ? ORDER BY ts DESC LIMIT 25'
    )
    .bind(userRow.uid)
    .all();

  const totalMinutes = records.reduce((s, r) => s + r.minutes, 0);
  const totalCost = records.reduce((s, r) => s + r.cost, 0);
  const totalKwh = records.reduce((s, r) => s + r.kwh, 0);

  const todayStr = bjDayStr();
  const isTodayPlan = userRow.sched_day === todayStr;
  const reservation = await getUserReservation({ db, uid: userRow.uid });

  return {
    ok: true,
    now: bjStamp(),
    reservation,
    account: {
      uid: userRow.uid,
      name: nickname,
      areaId: userRow.area_id,
      employeeId: userRow.employee_id,
      balance,
    },
    settings: {
      autoEnabled: Boolean(userRow.auto_enabled),
      autoTime: userRow.auto_time || '06:05',
      matchMode: userRow.match_mode || 'smart',
      amountMode: userRow.amount_mode || 'all',
      windowStart: userRow.window_start || '22:00',
      windowEnd: userRow.window_end || '04:00',
    },
    scheduler: {
      today: todayStr,
      state: isTodayPlan ? userRow.sched_state : 'idle',
      attempts: isTodayPlan ? Number(userRow.sched_attempts) || 0 : 0,
      maxAttempts: MAX_DAILY_AUTO_ATTEMPTS,
      lastAttemptAt: Number(userRow.last_attempt_at) || 0,
      lastSuccessDay: userRow.last_success_day || '',
      succeededToday: userRow.last_success_day === todayStr,
      lastResult: isTodayPlan ? userRow.last_result : '',
      lastMessage: isTodayPlan ? userRow.last_message : '',
      cronScheduleDesc: '每天 06:05～06:55（每 5 分钟）+ 07:00～07:45 兜底补跑',
    },
    device,
    myPort: targetPort ? Number.parseInt(targetPort, 10) : null,
    latestRecord: latestRecord
      ? { ...latestRecord, deviceName: device?.name || '' }
      : null,
    month: {
      count: records.length,
      minutes: totalMinutes,
      kwh: Number(totalKwh.toFixed(2)),
      cost: Number(totalCost.toFixed(2)),
    },
    records: records.slice(0, 15),
    runs: runsRows.results || [],
  };
}

/**
 * D1 分布式租约：避免多个 Cron / 请求并发重复执行批量调度
 */
export async function withCronLease(db, nowSec, fn) {
  const nowVal = Number(nowSec);
  const leaseVal = (nowVal + CRON_LEASE_SEC).toFixed(3);
  const got = await db
    .prepare(
      `INSERT INTO meta (k, v) VALUES ('cron_lease', ?1)
       ON CONFLICT(k) DO UPDATE SET v = ?1 WHERE CAST(meta.v AS REAL) < ?2`
    )
    .bind(leaseVal, nowVal)
    .run();

  if (!got.meta?.changes) {
    return { skipped: true, reason: 'lease_held' };
  }
  try {
    return await fn();
  } finally {
    // 仅在租约仍归当前持有者时释放，避免误清后来者的有效租约
    await db
      .prepare("UPDATE meta SET v = '0' WHERE k = 'cron_lease' AND v = ?1")
      .bind(leaseVal)
      .run()
      .catch(() => {});
  }
}

/**
 * Cloudflare Workers Cron 批量自动续充入口
 * - 每位用户独立状态机与每日防重锁
 * - 动态统计 outbound subrequests，单次绝不超过免费版 50 次上限；未处理完的用户由 5 分钟后的下一轮 Cron 无缝接力
 */
export async function runScheduledAutoCharge({
  db,
  masterKey,
  baseUrl = DEFAULT_BASE_URL,
  maxChargeTime = 480,
  minDetectMinutes = 15,
  nowMs = Date.now(),
  fetchImpl,
  sleepImpl,
}) {
  const startedWall = Date.now();
  const curNow = () => nowMs + (Date.now() - startedWall);

  const bj = bjParts(beijingNow(nowMs));
  const minuteOfDay = bj.hh * 60 + bj.mm;
  // 仅在北京时间 05:55 ~ 12:00 窗口内执行早晨自动续充
  if (minuteOfDay < 5 * 60 + 55 || minuteOfDay > 12 * 60) {
    return { skipped: true, reason: 'outside_morning_window' };
  }

  return withCronLease(db, curNow() / 1000, async () => {
    const todayStr = bjDayStr(nowMs);

    // 读取单次 06:05 来电自动充预约记录，清理过期数据并构建今日预约表
    const { results: reserveRows } = await db
      .prepare("SELECT k, v FROM meta WHERE k LIKE 'reserve:%'")
      .all();
    const reservationsMap = new Map();
    for (const row of reserveRows || []) {
      const uid = String(row.k || '').slice('reserve:'.length);
      if (!uid) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(row.v);
      } catch {
        parsed = null;
      }
      if (!parsed || typeof parsed !== 'object' || !parsed.targetDay || String(parsed.targetDay) < todayStr) {
        await db
          .prepare('DELETE FROM meta WHERE k = ?')
          .bind(row.k)
          .run()
          .catch(() => {});
        continue;
      }
      if (String(parsed.targetDay) === todayStr) {
        reservationsMap.set(uid, parsed);
      }
    }

    const { results: allUsers } = await db
      .prepare('SELECT * FROM users ORDER BY last_attempt_at ASC')
      .all();
    const candidateUsers = (allUsers || []).filter(
      (u) => Number(u.auto_enabled) === 1 || reservationsMap.has(u.uid)
    );

    let subrequests = 0;
    let processed = 0;
    const summary = [];

    for (const u of candidateUsers) {
      if (subrequests >= MAX_CRON_SUBREQUESTS) {
        break; // 剩余用户交给下一个 5 分钟 Cron tick 继续处理
      }

      const attemptNow = curNow();
      const resv = reservationsMap.get(u.uid) || null;

      // 1) 当天已经自动续充成功过 -> 绝对不再下单
      if (u.last_success_day === todayStr) {
        if (resv) {
          await cancelUserReservation({ db, uid: u.uid }).catch(() => {});
        }
        continue;
      }

      // 2) 当天已经判定无需续充（no_record / already / balance_low）或次数耗尽 -> 跳过
      const isSameDay = u.sched_day === todayStr;
      const attempts = isSameDay ? Number(u.sched_attempts) || 0 : 0;
      const state = isSameDay ? u.sched_state : 'pending';

      if (isSameDay && (state === 'done' || state === 'exhausted')) continue;
      if (attempts >= MAX_DAILY_AUTO_ATTEMPTS) {
        if (resv) {
          await cancelUserReservation({ db, uid: u.uid }).catch(() => {});
        }
        await db
          .prepare('UPDATE users SET sched_day = ?, sched_state = ? WHERE uid = ?')
          .bind(todayStr, 'exhausted', u.uid)
          .run();
        continue;
      }

      // 3) 检查计划起始时间（单次预约固定从 06:05 起执行，常规自动续充按用户设定时间）
      const effectiveAutoTime = resv ? '06:05' : (u.auto_time || '06:05');
      const [uh, um] = String(effectiveAutoTime).split(':').map(Number);
      const userStartMin = (Number.isFinite(uh) ? uh : 6) * 60 + (Number.isFinite(um) ? um : 5);
      const curBj = bjParts(beijingNow(attemptNow));
      const curMinuteOfDay = curBj.hh * 60 + curBj.mm;
      if (curMinuteOfDay < userStartMin - 1) continue;

      // 4) 同一天重试间隔控制
      if (isSameDay && attempts > 0 && attemptNow - Number(u.last_attempt_at || 0) < MIN_RETRY_INTERVAL_MS) {
        continue;
      }

      const nextAttempts = attempts + 1;
      const claim = await db
        .prepare(
          `UPDATE users SET sched_day = ?1, sched_state = 'running', sched_attempts = ?2, last_attempt_at = ?3
           WHERE uid = ?4
             AND last_success_day != ?1
             AND NOT (sched_day = ?1 AND sched_state IN ('done', 'exhausted'))
             AND (sched_day != ?1 OR ?3 - last_attempt_at >= ?5)`
        )
        .bind(todayStr, nextAttempts, attemptNow, u.uid, MIN_RETRY_INTERVAL_MS)
        .run();

      if (!claim.meta?.changes) {
        continue;
      }

      processed += 1;

      try {
        const res = await executeUserCharge({
          db,
          userRow: u,
          masterKey,
          baseUrl,
          maxChargeTime,
          minDetectMinutes,
          triggerType: resv ? 'reserve' : 'auto',
          dryRun: false,
          force: false,
          directTarget: resv ? { devaddress: resv.devaddress, port: resv.port } : null,
          amountModeOverride: resv ? resv.amountMode : null,
          nowMs: attemptNow,
          fetchImpl,
          sleepImpl,
          onSubrequest: () => {
            subrequests += 1;
          },
          maxConfirmAttempts: Math.min(10, Math.max(3, 45 - subrequests)),
        });

        let finalState = 'pending';
        let successDay = u.last_success_day || '';

        if (res.result === 'success') {
          finalState = 'done';
          successDay = todayStr;
        } else if (['no_record', 'already', 'balance_low'].includes(res.result)) {
          finalState = 'done';
        } else if (nextAttempts >= MAX_DAILY_AUTO_ATTEMPTS) {
          finalState = 'exhausted';
        }

        if (
          resv &&
          (['success', 'already', 'balance_low'].includes(res.result) || finalState === 'exhausted')
        ) {
          await cancelUserReservation({ db, uid: u.uid }).catch(() => {});
        }

        await db
          .prepare(
            `UPDATE users SET
               sched_day = ?, sched_state = ?, last_success_day = ?,
               last_result = ?, last_message = ?, updated_at = ?
             WHERE uid = ?`
          )
          .bind(todayStr, finalState, successDay, res.result, res.message, curNow(), u.uid)
          .run();

        summary.push({ uid: u.uid, result: res.result });
      } catch (err) {
        const errMsg = String(err?.message || err).slice(0, 200);
        const finalState = nextAttempts >= MAX_DAILY_AUTO_ATTEMPTS ? 'exhausted' : 'pending';
        if (resv && finalState === 'exhausted') {
          await cancelUserReservation({ db, uid: u.uid }).catch(() => {});
        }
        await appendRun(db, {
          uid: u.uid,
          triggerType: resv ? 'reserve' : 'auto',
          result: 'error',
          message: errMsg,
          devaddress: resv ? resv.devaddress : '',
          port: resv ? resv.port : '',
        }).catch(() => {});

        await db
          .prepare(
            'UPDATE users SET sched_day = ?, sched_state = ?, last_result = ?, last_message = ?, updated_at = ? WHERE uid = ?'
          )
          .bind(todayStr, finalState, 'error', errMsg, curNow(), u.uid)
          .run();

        summary.push({ uid: u.uid, result: 'error', error: errMsg });
      }
    }

    await db
      .prepare(
        `INSERT INTO meta (k, v) VALUES ('last_cron_at', ?1)
         ON CONFLICT(k) DO UPDATE SET v = ?1`
      )
      .bind(String(curNow()))
      .run();

    return { skipped: false, today: todayStr, processed, subrequests, summary };
  });
}
