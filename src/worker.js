/**
 * Cloudflare Workers 入口（HTTP API + 静态页面分发 + Cron 定时自动续充）
 */

import {
  assertMasterKey,
  signSession,
  verifySession,
  hashPin,
} from './crypto.js';
import { DEFAULT_BASE_URL, bjStamp } from './neptune.js';
import {
  bindUserByLink,
  loginUserByPin,
  executeUserCharge,
  buildUserDashboardState,
  runScheduledAutoCharge,
  fetchStationControllers,
  saveUserReservation,
  cancelUserReservation,
} from './service.js';
import { fetchAllCampusStations } from './zju.js';

const COOKIE_NAME = 'np_sess';
const SESSION_TTL_SEC = 30 * 86400; // 30 天免重复输口令

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

function makeSessionCookie(token, isSecure) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SEC}`,
  ];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
}

function clearSessionCookie(isSecure) {
  const parts = [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

async function getAuthenticatedUser(request, env) {
  const cookies = parseCookies(request.headers.get('Cookie'));
  const token = cookies[COOKIE_NAME];
  if (!token) return null;
  const uid = await verifySession(token, env.MASTER_KEY);
  if (!uid) return null;
  const user = await env.DB.prepare('SELECT * FROM users WHERE uid = ?').bind(uid).first();
  return user || null;
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();
  const isSecure = url.protocol === 'https:';
  const baseUrl = env.NEPTUNE_BASE_URL || DEFAULT_BASE_URL;
  const maxChargeTime = Number(env.MAX_CHARGE_TIME) || 480;
  const minDetectMinutes = Number(env.MIN_DETECT_MINUTES) || 15;

  // 健康检查与公开配置（是否启用邀请码）
  if (pathname === '/api/health' && method === 'GET') {
    const lastCron = await env.DB.prepare("SELECT v FROM meta WHERE k = 'last_cron_at'").first().catch(() => null);
    return jsonResponse({
      ok: true,
      now: bjStamp(),
      inviteRequired: Boolean(env.INVITE_CODE && String(env.INVITE_CODE).trim()),
      lastCronAt: lastCron?.v ? Number(lastCron.v) : null,
    });
  }

  // 检查配置了合法的 MASTER_KEY
  try {
    assertMasterKey(env.MASTER_KEY);
  } catch (err) {
    console.error(
      JSON.stringify({
        level: 'error',
        route: pathname,
        error: String(err?.message || err),
      })
    );
    return jsonResponse({ ok: false, error: err.message }, 500);
  }

  // 查询当前会话
  if (pathname === '/api/auth/session' && method === 'GET') {
    const user = await getAuthenticatedUser(request, env);
    return jsonResponse({
      ok: true,
      authenticated: Boolean(user),
      inviteRequired: Boolean(env.INVITE_CODE && String(env.INVITE_CODE).trim()),
      user: user
        ? {
            uid: user.uid,
            areaId: user.area_id,
            employeeId: user.employee_id,
            nickname: user.nickname,
          }
        : null,
    });
  }

  // 首次粘贴尼普顿链接绑定（或本人重新粘贴链接更新凭证/口令）
  if (pathname === '/api/auth/bind' && method === 'POST') {
    const body = await readJsonBody(request);
    try {
      const bound = await bindUserByLink({
        db: env.DB,
        masterKey: env.MASTER_KEY,
        baseUrl,
        rawLink: body.link,
        pin: body.pin,
        inviteCode: body.inviteCode,
        requiredInviteCode: env.INVITE_CODE || '',
      });
      const token = await signSession(bound.uid, env.MASTER_KEY, SESSION_TTL_SEC);
      return jsonResponse(
        { ok: true, user: bound },
        200,
        { 'Set-Cookie': makeSessionCookie(token, isSecure) }
      );
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message }, 400);
    }
  }

  // 已有用户口令登录
  if (pathname === '/api/auth/login' && method === 'POST') {
    const body = await readJsonBody(request);
    try {
      const loggedIn = await loginUserByPin({
        db: env.DB,
        employeeId: body.employeeId,
        areaId: body.areaId || '6',
        pin: body.pin,
      });
      const token = await signSession(loggedIn.uid, env.MASTER_KEY, SESSION_TTL_SEC);
      return jsonResponse(
        { ok: true, user: loggedIn },
        200,
        { 'Set-Cookie': makeSessionCookie(token, isSecure) }
      );
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message }, 401);
    }
  }

  // 退出登录
  if (pathname === '/api/auth/logout' && method === 'POST') {
    return jsonResponse({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie(isSecure) });
  }

  // 以下接口均要求已登录本人会话
  const userRow = await getAuthenticatedUser(request, env);
  if (!userRow) {
    return jsonResponse({ ok: false, error: '登录已过期，请重新输入口令进入' }, 401);
  }

  // 获取个人控制台全量状态
  if (pathname === '/api/state' && method === 'GET') {
    try {
      const state = await buildUserDashboardState({
        db: env.DB,
        userRow,
        masterKey: env.MASTER_KEY,
        baseUrl,
      });
      return jsonResponse(state);
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          route: pathname,
          uid: userRow?.uid,
          error: String(err?.message || err),
        })
      );
      return jsonResponse({ ok: false, error: err.message }, 502);
    }
  }

  // 高德地图 JS API 配置（仅已登录用户读取，Key 不写死在前端静态文件中）
  if (pathname === '/api/map-config' && method === 'GET') {
    const key = String(env.AMAP_KEY || '').trim();
    const securityJsCode = String(env.AMAP_SECURITY_CODE || '').trim();
    return jsonResponse({
      ok: true,
      enabled: Boolean(key),
      key,
      securityJsCode,
    });
  }

  // 浙大 5 校区全部充电桩实时数据（BD-09 已统一转换为高德 GCJ-02）
  if (pathname === '/api/zju/stations' && method === 'GET') {
    try {
      const force = url.searchParams.get('force') === '1';
      const data = await fetchAllCampusStations({ force });
      return jsonResponse(data);
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          route: pathname,
          uid: userRow?.uid,
          error: String(err?.message || err),
        })
      );
      return jsonResponse({ ok: false, error: err.message }, 502);
    }
  }

  // 查询任意尼普顿站点下全部主控器的实时单口状态（支持点击空闲口直接充电）
  if (pathname === '/api/station/ports' && method === 'GET') {
    const rawIds = url.searchParams.get('devids') || '';
    const devids = rawIds
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      const data = await fetchStationControllers({
        devids,
        areaId: userRow.area_id || '6',
        baseUrl,
      });
      return jsonResponse(data);
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          route: pathname,
          uid: userRow?.uid,
          error: String(err?.message || err),
        })
      );
      return jsonResponse({ ok: false, error: err.message }, 502);
    }
  }

  // 仅检测昨晚断电（Dry Run，不启动充电）
  if (pathname === '/api/detect' && method === 'POST') {
    const body = await readJsonBody(request);
    try {
      const res = await executeUserCharge({
        db: env.DB,
        userRow,
        masterKey: env.MASTER_KEY,
        baseUrl,
        maxChargeTime,
        minDetectMinutes,
        triggerType: 'detect',
        dryRun: true,
        force: Boolean(body.force),
        amountModeOverride: body.amountMode || null,
      });
      return jsonResponse(res);
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          route: pathname,
          uid: userRow?.uid,
          error: String(err?.message || err),
        })
      );
      return jsonResponse({ ok: false, result: 'error', message: err.message }, 502);
    }
  }

  // 手动立即续充（支持按断电续充 / 强制最近端口 / 直接点选任意空闲物理口）
  if (pathname === '/api/charge' && method === 'POST') {
    const body = await readJsonBody(request);
    const force = Boolean(body.force);
    const directTarget =
      body.devaddress && body.port
        ? { devaddress: String(body.devaddress), port: String(body.port) }
        : null;
    try {
      const res = await executeUserCharge({
        db: env.DB,
        userRow,
        masterKey: env.MASTER_KEY,
        baseUrl,
        maxChargeTime,
        minDetectMinutes,
        triggerType: directTarget ? 'direct' : force ? 'force' : 'manual',
        dryRun: false,
        force,
        directTarget,
        amountModeOverride: body.amountMode || null,
        maxConfirmAttempts: 7,
      });
      return jsonResponse(res);
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          route: pathname,
          uid: userRow?.uid,
          error: String(err?.message || err),
        })
      );
      return jsonResponse({ ok: false, result: 'error', message: err.message }, 502);
    }
  }

  // 预约下一次 06:05 来电自动充（仅生效一次）
  if (pathname === '/api/reserve' && method === 'POST') {
    const body = await readJsonBody(request);
    try {
      const reservation = await saveUserReservation({
        db: env.DB,
        userRow,
        devaddress: body.devaddress,
        port: body.port,
        amountMode: body.amountMode,
        deviceName: body.deviceName,
        baseUrl,
      });
      return jsonResponse({ ok: true, reservation });
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message, message: err.message }, 400);
    }
  }

  // 取消 06:05 单次预约
  if (pathname === '/api/reserve' && method === 'DELETE') {
    await cancelUserReservation({
      db: env.DB,
      uid: userRow.uid,
    });
    return jsonResponse({ ok: true, reservation: null });
  }

  // 更新个人设置（自动开关、判定模式、金额档位、断电窗口、修改口令）
  if (pathname === '/api/settings' && method === 'POST') {
    const body = await readJsonBody(request);
    const autoEnabled =
      typeof body.autoEnabled === 'boolean' ? (body.autoEnabled ? 1 : 0) : userRow.auto_enabled;
    const autoTime = /^\d{2}:\d{2}$/.test(body.autoTime || '') ? body.autoTime : userRow.auto_time;
    const matchMode = ['smart', 'strict', 'loose'].includes(body.matchMode)
      ? body.matchMode
      : userRow.match_mode;
    const amountMode = ['all', '200', '100'].includes(body.amountMode)
      ? body.amountMode
      : userRow.amount_mode;
    const windowStart = /^\d{2}:\d{2}$/.test(body.windowStart || '')
      ? body.windowStart
      : userRow.window_start;
    const windowEnd = /^\d{2}:\d{2}$/.test(body.windowEnd || '')
      ? body.windowEnd
      : userRow.window_end;

    let pinHash = userRow.pin_hash;
    if (body.newPin !== undefined && String(body.newPin).trim() !== '') {
      const np = String(body.newPin).trim();
      if (np.length < 6 || np.length > 24) {
        return jsonResponse({ ok: false, error: '新口令长度需在 6～24 位之间' }, 400);
      }
      pinHash = await hashPin(np);
    }

    await env.DB.prepare(
      `UPDATE users SET
         auto_enabled = ?, auto_time = ?, match_mode = ?, amount_mode = ?,
         window_start = ?, window_end = ?, pin_hash = ?, updated_at = ?
       WHERE uid = ?`
    )
      .bind(autoEnabled, autoTime, matchMode, amountMode, windowStart, windowEnd, pinHash, Date.now(), userRow.uid)
      .run();

    return jsonResponse({
      ok: true,
      settings: {
        autoEnabled: Boolean(autoEnabled),
        autoTime,
        matchMode,
        amountMode,
        windowStart,
        windowEnd,
      },
    });
  }

  // 彻底注销并清空本人全部数据与加密凭证
  if (pathname === '/api/account' && method === 'DELETE') {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM runs WHERE uid = ?').bind(userRow.uid),
      env.DB.prepare('DELETE FROM meta WHERE k = ?').bind('reserve:' + userRow.uid),
      env.DB.prepare('DELETE FROM users WHERE uid = ?').bind(userRow.uid),
    ]);
    return jsonResponse({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie(isSecure) });
  }

  return jsonResponse({ ok: false, error: 'Not Found' }, 404);
}

export default {
  async fetch(request, env, _ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return handleApi(request, env);
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Static assets binding not configured', { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        try {
          const res = await runScheduledAutoCharge({
            db: env.DB,
            masterKey: env.MASTER_KEY,
            baseUrl: env.NEPTUNE_BASE_URL || DEFAULT_BASE_URL,
            maxChargeTime: Number(env.MAX_CHARGE_TIME) || 480,
            minDetectMinutes: Number(env.MIN_DETECT_MINUTES) || 15,
          });
          console.log(
            JSON.stringify({
              level: 'info',
              event: 'scheduled_auto_charge',
              cron: event?.cron || '',
              ...res,
            })
          );
        } catch (err) {
          console.error(
            JSON.stringify({
              level: 'error',
              event: 'scheduled_auto_charge_failed',
              cron: event?.cron || '',
              error: String(err?.message || err),
            })
          );
        }
      })()
    );
  },
};
