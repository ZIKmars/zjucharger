/**
 * 尼普顿（szlzxn.cn）协议客户端与纯函数
 *
 * 融合了两边的核心修正：
 * 1. 使用 HTTPS（https://www.szlzxn.cn），Cloudflare Workers / GitHub Actions 均可直连
 * 2. 物理端口号 1..12 对应 portstatur[N - 1]（修正 12 号口越界与 1~11 号口错位）
 * 3. 余额充满模式发送 money=7、beforemoney=账户余额（分），对齐官方网页端参数
 * 4. 获取 msgflag 后每 6 秒带同一 msgflag 轮询确认，等待 4G 主控器硬件响应
 * 5. getChargeLog 失败时显式抛错，避免把网络/接口故障误判为“昨晚无断电记录”
 * 6. 粘贴链接解析 + openId 反查 employeeid 归属核验（防止伪造/串号）
 */

export const TZ_OFFSET_MS = 8 * 60 * 60 * 1000; // 北京时间 UTC+8
export const DEFAULT_BASE_URL = 'https://www.szlzxn.cn';
export const DEFAULT_CHARGE_OPTION_ALL = 7; // 尼普顿余额支付下“按余额充满（最长8小时）”选项码
export const CONFIRM_INTERVAL_MS = 6000;
export const DEFAULT_CONFIRM_ATTEMPTS = 12;

export const END_TYPES = {
  0: { key: 'full', label: '充满结束' },
  1: { key: 'normal', label: '拔掉或功率过低' },
  2: { key: 'fault', label: '过载结束' },
  3: { key: 'abnormal', label: '充电异常结束' },
  4: { key: 'fault', label: '计量异常结束' },
  5: { key: 'manual', label: '主动停止' },
  6: { key: 'abnormal', label: '无效订单（网络差）' },
  7: { key: 'normal', label: '时间用完' },
  8: { key: 'manual', label: '后台结束' },
  9: { key: 'abnormal', label: '无效订单（未插插座）' },
  12: { key: 'fault', label: '端口被占用' },
  13: { key: 'normal', label: '电量用完' },
  14: { key: 'fault', label: '保险丝故障' },
  15: { key: 'fault', label: '继电器故障' },
  16: { key: 'normal', label: '余额用完' },
  39: { key: 'poweroff', label: '断电结束' },
};

export const PORT_STATUS = {
  '0': { key: 'free', label: '空闲' },
  '1': { key: 'busy', label: '充电中' },
  '2': { key: 'float', label: '浮充中' },
  '3': { key: 'fault', label: '故障' },
  '4': { key: 'fault', label: '离线' },
};

export function beijingNow(nowMs = Date.now()) {
  return new Date(nowMs + TZ_OFFSET_MS);
}

export function bjParts(date = beijingNow()) {
  return {
    y: date.getUTCFullYear(),
    m: date.getUTCMonth() + 1,
    d: date.getUTCDate(),
    hh: date.getUTCHours(),
    mm: date.getUTCMinutes(),
    ss: date.getUTCSeconds(),
  };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function bjStamp(nowMs = Date.now()) {
  const p = bjParts(beijingNow(nowMs));
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)} ${pad2(p.hh)}:${pad2(p.mm)}:${pad2(p.ss)}`;
}

export function bjDayStr(nowMs = Date.now(), offsetDays = 0) {
  const p = bjParts(beijingNow(nowMs + offsetDays * 86400000));
  return `${p.y}${pad2(p.m)}${pad2(p.d)}`;
}

export function bjTerm(date = beijingNow()) {
  const p = bjParts(date);
  return `${p.y}${pad2(p.m)}`;
}

export function bjToTs(y, m, d, hh, mm) {
  return Date.UTC(y, m - 1, d, hh, mm) - TZ_OFFSET_MS;
}

export function formatBegin(begindt) {
  const s = String(begindt || '');
  if (s.length < 12) return s;
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}`;
}

/**
 * 解析微信里复制或抓包拿到的尼普顿个人中心链接
 * 支持前后夹杂聊天文字、http/https、以及 # 路由中带参数的情况
 */
export function parseNeptuneLink(raw) {
  const text = String(raw || '').trim();
  if (!text) throw new Error('请粘贴尼普顿链接');

  const m = text.match(/https?:\/\/[^\s"'<>]+/i);
  if (!m) throw new Error('未识别到 http/https 链接，请完整复制整条地址');

  let url;
  try {
    url = new URL(m[0]);
  } catch {
    throw new Error('链接格式无效，可能复制时被截断了');
  }

  // 同时支持主查询串 ?openId=... 与 hash 路由 #/...?openId=...
  const hashQueryIdx = url.hash.indexOf('?');
  const hashParams =
    hashQueryIdx >= 0 ? new URLSearchParams(url.hash.slice(hashQueryIdx + 1)) : null;

  const pick = (names) => {
    for (const name of names) {
      const v = url.searchParams.get(name) || (hashParams && hashParams.get(name));
      if (v && v.trim()) return v.trim();
    }
    return '';
  };

  const openId = pick(['openId', 'openid', 'open_id']);
  const areaId = pick(['areaid', 'areaId', 'area_id']) || '6';
  const employeeId = pick(['employeeId', 'employeeid', 'employee_id']);

  if (!openId) {
    throw new Error('链接中缺少 openId —— 请进入小程序「我的 / 个人中心」页面再复制链接');
  }
  if (!/^[\w-]{20,64}$/.test(openId)) {
    throw new Error('openId 格式异常，可能复制不完整，请重新复制整条链接');
  }
  if (!employeeId || !/^\d+$/.test(employeeId)) {
    throw new Error('链接中缺少有效的 employeeId（用户编号），请保留完整链接参数');
  }
  if (!/^\d+$/.test(areaId)) {
    throw new Error('链接中的 areaId 格式无效');
  }

  return { openId, areaId, employeeId };
}

/**
 * 物理端口（从 1 开始）映射到 portstatur 字符串（从 0 开始）
 * 物理端口 N -> portstatur[N - 1]
 */
export function getPortStatus(portstatur, physicalPort) {
  const portNum = Number.parseInt(String(physicalPort), 10);
  if (!Number.isInteger(portNum) || typeof portstatur !== 'string') return null;
  if (portNum < 1 || portNum > portstatur.length) return null;
  return portstatur[portNum - 1];
}

export function isPortFree(portstatur, physicalPort) {
  return getPortStatus(portstatur, physicalPort) === '0';
}

export function parseDevicePorts(portstatur) {
  const raw = String(portstatur || '');
  return raw.split('').map((code, idx) => {
    const meta = PORT_STATUS[code] || { key: 'fault', label: `状态${code}` };
    return {
      port: idx + 1, // 1-based 物理端口号（1..12）
      code,
      key: meta.key,
      label: meta.label,
    };
  });
}

/**
 * 构造 beginCharge 参数（对齐尼普顿官方 H5 pkg1-pages-numberCharging-payment 逻辑）
 * - measure=1（电量计量模式，浙大 devtypeid=40 默认）：money=7，yuan7=0(充满)/1(1元)/2(2元)
 * - measure=2（mergeMeterage）：money=5(充满)/1(1元)/2(2元)，yuan7=59
 * - measure=0（非计量 dollarCharge）：money=7(充满)/1(1元)/2(2元)，yuan7=0
 * - port 保持 1-based 物理端口号并按尼普顿官方 H5 规则两位补零（"01".."09", "10".."12"），避免 1~9 号口被后台按无效订单(endtype=6)作废
 */
export function buildChargeParams({
  devaddress,
  port,
  beforemoney,
  deviceInfo = {},
  areaId,
  openId,
  amountMode = 'all',
}) {
  const devInfo = deviceInfo || {};
  const portNum = Number.parseInt(String(port), 10);
  const normalizedPort =
    Number.isInteger(portNum) && portNum > 0
      ? String(portNum).padStart(2, '0')
      : String(port);

  const rawMeasure = devInfo.measure;
  const parsedMeasure =
    rawMeasure === undefined || rawMeasure === null || rawMeasure === ''
      ? 1
      : Number(rawMeasure);
  const measure = Number.isFinite(parsedMeasure) ? parsedMeasure : 1;

  let money = DEFAULT_CHARGE_OPTION_ALL;
  let yuan7 = 0;

  if (measure === 2) {
    yuan7 = 59;
    if (amountMode === '100') money = 1;
    else if (amountMode === '200') money = 2;
    else if (typeof amountMode === 'number' && amountMode > 0) {
      money = amountMode >= 100 ? Math.round(amountMode / 100) : amountMode;
    } else {
      money = 5;
    }
  } else if (measure === 0) {
    yuan7 = 0;
    if (amountMode === '100') money = 1;
    else if (amountMode === '200') money = 2;
    else if (typeof amountMode === 'number' && amountMode > 0) {
      money = amountMode >= 100 ? Math.round(amountMode / 100) : amountMode;
    } else {
      money = DEFAULT_CHARGE_OPTION_ALL;
    }
  } else {
    money = DEFAULT_CHARGE_OPTION_ALL;
    if (amountMode === '100') yuan7 = 1;
    else if (amountMode === '200') yuan7 = 2;
    else if (typeof amountMode === 'number' && amountMode > 0) {
      yuan7 = amountMode >= 100 ? Math.round(amountMode / 100) : amountMode;
    } else {
      yuan7 = 0;
    }
  }

  return {
    devaddress: String(devaddress),
    port: normalizedPort,
    money,
    areaId: Number(areaId) || 6,
    openId: String(openId),
    beforemoney: Number(beforemoney),
    devtypeid: devInfo.devtypeid ?? 40,
    fullStop: 0,
    payType: 1,
    safeOpen: 0,
    safeCharge: devInfo.safeCharge ?? 9,
    edtType: 0,
    efee: devInfo.efee ?? 110,
    eCharge: devInfo.eCharge ?? 55,
    serviceCharge: devInfo.serviceCharge ?? 55,
    userId: 0,
    yuan7,
  };
}

export function normalizeRecord(r) {
  const endType = Number(r.endtype);
  const meta = END_TYPES[endType] || { key: 'other', label: `结束码 ${endType}` };
  const minutes = Number(r.chargetime) || 0;
  const costCents = Number(r.consumemoney) || 0;
  const kwh = (Number(r.eleconsum) || 0) / 1000;
  const portNum = Number.parseInt(String(r.devport || ''), 10);
  return {
    id: `${r.devaddress}-${r.devport}-${r.begindt}`,
    devaddress: String(r.devaddress || ''),
    port: Number.isInteger(portNum) && portNum > 0 ? String(portNum) : String(r.devport || ''),
    begin: String(r.begindt || ''),
    beginLabel: formatBegin(r.begindt),
    endTs: Number(r.enddt) || null,
    minutes,
    kwh: Number(kwh.toFixed(3)),
    cost: Number((costCents / 100).toFixed(2)),
    costCents,
    endType,
    endTypeLabel: meta.label,
    endTypeKey: meta.key,
  };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const defaultFetch = (...args) => globalThis.fetch(...args);

export class NeptuneClient {
  constructor({
    openId,
    areaId = '6',
    employeeId = '',
    baseUrl = DEFAULT_BASE_URL,
    fetchImpl = defaultFetch,
    sleepImpl = defaultSleep,
    onSubrequest = null,
  }) {
    this.openId = String(openId || '');
    this.areaId = String(areaId || '6');
    this.employeeId = String(employeeId || '');
    this.baseUrl = String(baseUrl || DEFAULT_BASE_URL).replace(/\/$/, '');
    this.fetchImpl = fetchImpl || defaultFetch;
    this.sleepImpl = sleepImpl || defaultSleep;
    this.onSubrequest = onSubrequest;
  }

  headers() {
    return {
      'User-Agent':
        'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Origin: this.baseUrl,
      Referer: `${this.baseUrl}/wx/indexn.html?openId=${this.openId}&areaid=${this.areaId}`,
      Accept: '*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    };
  }

  async post(pathname, data) {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(data)) {
      if (v !== undefined && v !== null) body.append(k, String(v));
    }
    if (this.onSubrequest) this.onSubrequest();

    let res;
    try {
      const doFetch = this.fetchImpl;
      res = await doFetch(this.baseUrl + pathname, {
        method: 'POST',
        headers: this.headers(),
        body,
        signal: AbortSignal.timeout(15000),
      });
    } catch (err) {
      throw new Error(`连接尼普顿服务器失败：${err.message}`);
    }

    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`尼普顿接口响应异常（HTTP ${res.status}）`);
    }
  }

  async getUserInfo() {
    const r = await this.post('/wxn/getUserInfo', {
      openId: this.openId,
      areaId: this.areaId,
    });
    if (!r.success || !r.obj) {
      throw new Error(r.msg || '获取尼普顿账户信息失败');
    }
    return r.obj;
  }

  async getChargeLog(term, employeeId = this.employeeId) {
    if (!employeeId) throw new Error('缺少 employeeId，无法查询充电记录');
    const r = await this.post('/wxn/getChargeLog', {
      employeeid: String(employeeId),
      term: String(term),
    });
    if (!r.success) {
      throw new Error(r.msg || `获取 ${term} 充电记录失败`);
    }
    return Array.isArray(r.obj) ? r.obj : [];
  }

  async getDeviceInfo(devaddress) {
    const r = await this.post('/wxn/getDeviceInfo', {
      areaId: this.areaId,
      devaddress: String(devaddress),
    });
    if (!r.success || !r.obj) {
      throw new Error(r.msg || `获取设备 ${devaddress} 信息失败`);
    }
    return r.obj;
  }

  async getActiveCharge() {
    const r = await this.post('/wxn/isChargeing', {
      areaId: this.areaId,
      openId: this.openId,
    });
    if (!r || !r.obj) return null;
    if (Array.isArray(r.obj)) return r.obj[0] || null;
    if (typeof r.obj === 'object') return r.obj;
    return null;
  }

  /**
   * 启动充电（两步法 + 同一 msgflag 轮询等待硬件响应）
   */
  async beginCharge({
    devaddress,
    port,
    beforemoney,
    deviceInfo,
    amountMode = 'all',
    maxConfirmAttempts = DEFAULT_CONFIRM_ATTEMPTS,
    confirmIntervalMs = CONFIRM_INTERVAL_MS,
    onConfirmAttempt = null,
  }) {
    const lowBalanceMsg = '账户余额不足（未达该设备预扣门槛），请先在微信充值';
    const params = buildChargeParams({
      devaddress,
      port,
      beforemoney,
      deviceInfo,
      areaId: this.areaId,
      openId: this.openId,
      amountMode,
    });

    const step1 = await this.post('/wxn/beginCharge', params);
    if (!step1.success) {
      if (String(step1.msg || '').trim() === '02') {
        return {
          success: false,
          code: 'balance_low',
          msg: lowBalanceMsg,
          stage: 1,
          attempts: 0,
        };
      }
      return { success: false, msg: step1.msg || '充电预下单失败', stage: 1, attempts: 0 };
    }

    const msgflag = step1.obj;
    if (!msgflag) {
      return { success: false, msg: '未获取到设备确认凭据（msgflag）', stage: 1, attempts: 0 };
    }

    const confirmParams = { ...params, msgflag };
    let lastRes = { success: false, msg: '设备未响应' };
    let attempts = 0;

    for (let attempt = 1; attempt <= maxConfirmAttempts; attempt++) {
      attempts = attempt;
      await this.sleepImpl(confirmIntervalMs);
      lastRes = await this.post('/wxn/beginCharge', confirmParams);
      if (onConfirmAttempt) onConfirmAttempt(attempt, lastRes);
      if (lastRes.success) {
        return { ...lastRes, stage: 2, attempts: attempt };
      }
      const rawMsg = String(lastRes.msg || '').trim();
      if (rawMsg === '02') {
        return {
          success: false,
          code: 'balance_low',
          msg: lowBalanceMsg,
          stage: 2,
          attempts: attempt,
        };
      }
      if (!rawMsg.includes('设备无响应')) {
        break;
      }
    }

    return {
      success: false,
      msg: lastRes.msg || '等待充电桩硬件响应超时',
      stage: 2,
      attempts,
    };
  }
}
