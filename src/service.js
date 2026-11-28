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

const MAX_CRON_SUBREQUESTS = 36; // 预留安全余量，严格低于 Cloudflare 免费版单次 50 subrequests 上限
const MAX_DAILY_AUTO_ATTEMPTS = 9; // 06:05~06:35(7次) + 07:00~07:40(补跑) 最多尝试 9 次
const MIN_RETRY_INTERVAL_MS = 4 * 60 * 1000; // 两次自动重试至少间隔 4 分钟
const CRON_LEASE_SEC = 55;

function centsToYuan(cents) {
  return `¥${(Number(cents || 0) / 100).toFixed(2)}`;
}

function hmBeijing(tsMs) {
  const p = bjParts(beijingNow(Number(tsMs)));
  return `${String(p.hh).padStart(2, '0')}:${String(p.mm).padStart(2, '0')}`;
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
  const uniqueIds = [...new Set(devids.map((x) => String(x || '').trim()).filter((x) => /^\d{6,}$/.test(x)))].slice(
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
  maxConfirmAttempts = 10,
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

  // 1. 查询账户信息与余额
  pushStep('account', 'info', '正在校验尼普顿账户与余额…');
  const userInfo = await client.getUserInfo();
  const realEid = String(userInfo.employeeid || '');
  if (!realEid || realEid !== String(userRow.employee_id)) {
    throw new Error('账户归属校验异常（openId 已失效或变更），请重新粘贴尼普顿链接更新');
  }
  const balance = Number(userInfo.readyaccountmoney) || 0;
  pushStep(
    'account',
    balance >= 100 ? 'ok' : 'warn',
    `当前余额 ${centsToYuan(balance)}${balance >= 100 ? '' : '（不足 1 元，无法启动充电）'}`
  );

  let targetRecord = null;
  let matchReason = '';

  if (directTarget && directTarget.devaddress && directTarget.port) {
    const cleanPort = String(Number.parseInt(String(directTarget.port), 10));
    targetRecord = {
      devaddress: String(directTarget.devaddress).trim(),
      port: cleanPort,
    };
    matchReason = '用户手动点选空闲插座充电';
    pushStep('detect', 'ok', `已锁定目标插座：设备 ${targetRecord.devaddress} · ${targetRecord.port} 号物理口`);
  } else {
    // 2. 查询本月（月初前 3 天附加查上月）充电历史
    const bjNow = beijingNow(nowMs);
    const terms = [bjTerm(bjNow)];
    if (bjNow.getUTCDate() <= 3) {
      const prevMonth = new Date(bjNow.getTime() - bjNow.getUTCDate() * 86400000);
      terms.push(bjTerm(prevMonth));
    }

    pushStep('history', 'info', `读取 ${terms.join(' / ')} 充电记录…`);
    const logs = [];
    for (const t of terms) {
      const list = await client.getChargeLog(t, realEid);
      logs.push(...list);
    }
    pushStep('history', 'ok', `共获取 ${logs.length} 条充电记录`);

    if (force) {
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
      const todayParts = bjParts(beijingNow(nowMs));
      const yestParts = bjParts(beijingNow(nowMs - 86400000));
      const [sh, sm] = String(userRow.window_start || '22:00').split(':').map(Number);
      const [eh, em] = String(userRow.window_end || '04:00').split(':').map(Number);
      const winStart = bjToTs(yestParts.y, yestParts.m, yestParts.d, sh || 22, sm || 0);
      const winEnd = bjToTs(todayParts.y, todayParts.m, todayParts.d, eh || 4, em || 0);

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

      pushStep(
        'detect',
        'ok',
        `命中昨晚断电记录：设备 ${targetRecord.devaddress} · ${targetRecord.port} 号物理口 · ${matchReason}`
      );
    }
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

  if (portCode !== '0') {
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

  const amountMode = amountModeOverride || userRow.amount_mode || 'all';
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
    const modeLabel =
      amountMode === '100' ? '1.00 元试充' : amountMode === '200' ? '2.00 元' : `按余额充满（档位码 money=${previewParams.money}）`;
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

  return {
    ok: true,
    now: bjStamp(),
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
      cronScheduleDesc: '每天 06:05～06:35（每 5 分钟）+ 07:00～07:40 兜底补跑',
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
async function withCronLease(db, nowSec, fn) {
  const leaseUntil = String(nowSec + CRON_LEASE_SEC);
  const got = await db
    .prepare(
      `INSERT INTO meta (k, v) VALUES ('cron_lease', ?1)
       ON CONFLICT(k) DO UPDATE SET v = ?1 WHERE CAST(meta.v AS REAL) < ?2`
    )
    .bind(leaseUntil, nowSec)
    .run();

  if (!got.meta?.changes) {
    return { skipped: true, reason: 'lease_held' };
  }
  try {
    return await fn();
  } finally {
    // 执行完毕后提前释放租约
    await db.prepare("UPDATE meta SET v = '0' WHERE k = 'cron_lease'").run().catch(() => {});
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
  const bj = bjParts(beijingNow(nowMs));
  const minuteOfDay = bj.hh * 60 + bj.mm;
  // 仅在北京时间 05:55 ~ 12:00 窗口内执行早晨自动续充
  if (minuteOfDay < 5 * 60 + 55 || minuteOfDay > 12 * 60) {
    return { skipped: true, reason: 'outside_morning_window' };
  }

  return withCronLease(db, nowMs / 1000, async () => {
    const todayStr = bjDayStr(nowMs);
    const { results: enabledUsers } = await db
      .prepare('SELECT * FROM users WHERE auto_enabled = 1 ORDER BY last_attempt_at ASC')
      .all();

    let subrequests = 0;
    let processed = 0;
    const summary = [];

    for (const u of enabledUsers || []) {
      if (subrequests >= MAX_CRON_SUBREQUESTS) {
        break; // 剩余用户交给下一个 5 分钟 Cron tick 继续处理
      }

      // 1) 当天已经自动续充成功过 -> 绝对不再下单
      if (u.last_success_day === todayStr) continue;

      // 2) 当天已经判定无需续充（no_record / already / balance_low）或次数耗尽 -> 跳过
      const isSameDay = u.sched_day === todayStr;
      const attempts = isSameDay ? Number(u.sched_attempts) || 0 : 0;
      const state = isSameDay ? u.sched_state : 'pending';

      if (isSameDay && (state === 'done' || state === 'exhausted')) continue;
      if (attempts >= MAX_DAILY_AUTO_ATTEMPTS) {
        await db
          .prepare('UPDATE users SET sched_day = ?, sched_state = ? WHERE uid = ?')
          .bind(todayStr, 'exhausted', u.uid)
          .run();
        continue;
      }

      // 3) 检查用户设定的计划起始时间（默认 06:05）
      const [uh, um] = String(u.auto_time || '06:05').split(':').map(Number);
      const userStartMin = (Number.isFinite(uh) ? uh : 6) * 60 + (Number.isFinite(um) ? um : 5);
      if (minuteOfDay < userStartMin - 1) continue;

      // 4) 同一天重试间隔控制
      if (isSameDay && attempts > 0 && nowMs - Number(u.last_attempt_at || 0) < MIN_RETRY_INTERVAL_MS) {
        continue;
      }

      const nextAttempts = attempts + 1;
      await db
        .prepare(
          'UPDATE users SET sched_day = ?, sched_state = ?, sched_attempts = ?, last_attempt_at = ? WHERE uid = ?'
        )
        .bind(todayStr, 'running', nextAttempts, nowMs, u.uid)
        .run();

      processed += 1;

      try {
        const res = await executeUserCharge({
          db,
          userRow: u,
          masterKey,
          baseUrl,
          maxChargeTime,
          minDetectMinutes,
          triggerType: 'auto',
          dryRun: false,
          force: false,
          nowMs,
          fetchImpl,
          sleepImpl,
          onSubrequest: () => {
            subrequests += 1;
          },
          maxConfirmAttempts: 7, // 最多 7 * 6s = 42s，兼顾硬件响应与多用户批处理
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

        await db
          .prepare(
            `UPDATE users SET
               sched_day = ?, sched_state = ?, last_success_day = ?,
               last_result = ?, last_message = ?, updated_at = ?
             WHERE uid = ?`
          )
          .bind(todayStr, finalState, successDay, res.result, res.message, Date.now(), u.uid)
          .run();

        summary.push({ uid: u.uid, result: res.result });
      } catch (err) {
        const errMsg = String(err?.message || err).slice(0, 200);
        const finalState = nextAttempts >= MAX_DAILY_AUTO_ATTEMPTS ? 'exhausted' : 'pending';
        await appendRun(db, {
          uid: u.uid,
          triggerType: 'auto',
          result: 'error',
          message: errMsg,
        }).catch(() => {});

        await db
          .prepare(
            'UPDATE users SET sched_day = ?, sched_state = ?, last_result = ?, last_message = ?, updated_at = ? WHERE uid = ?'
          )
          .bind(todayStr, finalState, 'error', errMsg, Date.now(), u.uid)
          .run();

        summary.push({ uid: u.uid, result: 'error', error: errMsg });
      }
    }

    await db
      .prepare(
        `INSERT INTO meta (k, v) VALUES ('last_cron_at', ?1)
         ON CONFLICT(k) DO UPDATE SET v = ?1`
      )
      .bind(String(nowMs))
      .run();

    return { skipped: false, today: todayStr, processed, subrequests, summary };
  });
}
