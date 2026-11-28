/**
 * 浙大多校区充电桩数据源（ZJU-Charger: https://charger.philfan.cn/api/status）
 * 覆盖紫金港、玉泉、西溪、华家池、之江五大校区，统一将 BD-09 坐标转为高德 GCJ-02。
 */

const ZJU_STATUS_URL = 'https://charger.philfan.cn/api/status';
const CACHE_TTL_MS = 60 * 1000;

const CAMPUS_ORDER = ['紫金港校区', '玉泉校区', '西溪校区', '华家池校区', '之江校区'];

let memoryCache = { at: 0, data: null };

function parseDevids(raw) {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // fallback comma-separated
    }
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * 百度 BD-09 -> 国测局 GCJ-02（高德地图坐标系）
 */
export function bd09ToGcj02(lat, lon) {
  const PI = Math.PI;
  const x = lon - 0.0065;
  const y = lat - 0.006;
  const z = Math.sqrt(x * x + y * y) - 0.00002 * Math.sin((y * PI * 3000) / 180);
  const theta = Math.atan2(y, x) - 0.000003 * Math.cos((x * PI * 3000) / 180);
  return [Number((z * Math.sin(theta)).toFixed(6)), Number((z * Math.cos(theta)).toFixed(6))];
}

function normalizeStation(s) {
  const rawLat = Number(s.lat);
  const rawLon = Number(s.lon);
  const hasCoord = Number.isFinite(rawLat) && Number.isFinite(rawLon) && rawLat > 1 && rawLon > 1;
  const [lat, lon] = hasCoord ? bd09ToGcj02(rawLat, rawLon) : [null, null];
  const campus = String(s.campus_name || '其他校区').trim();
  const total = Number(s.total) || 0;
  const free = Number(s.free) || 0;
  const used = Number(s.used) || 0;
  const error = Number(s.error) || 0;
  const name = String(s.name || '').trim();
  const short = name.replace(/^(紫金港|玉泉|西溪|华家池|之江)/, '') || name;

  return {
    id: String(s.hash_id || s.id || name),
    name,
    short,
    campus,
    provider: String(s.provider || ''),
    free,
    used,
    total,
    error,
    live: total > 0,
    devids: [...new Set(parseDevids(s.devids))],
    lat,
    lon,
  };
}

export async function fetchAllCampusStations({ force = false, fetchImpl = (...a) => globalThis.fetch(...a) } = {}) {
  const now = Date.now();
  if (!force && memoryCache.data && now - memoryCache.at < CACHE_TTL_MS) {
    return { ...memoryCache.data, cached: true };
  }

  try {
    const res = await fetchImpl(ZJU_STATUS_URL, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'zju-neptune-auto-charger/1.0',
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) throw new Error(`ZJU-Charger 返回 HTTP ${res.status}`);
    const body = await res.json();
    const rawList = Array.isArray(body) ? body : Array.isArray(body.stations) ? body.stations : [];
    const stations = rawList
      .map(normalizeStation)
      .sort((a, b) => Number(b.live) - Number(a.live) || b.free - a.free || b.total - a.total);

    const campusMap = new Map();
    for (const s of stations) {
      if (!campusMap.has(s.campus)) {
        campusMap.set(s.campus, { name: s.campus, stations: 0, liveStations: 0, free: 0, total: 0 });
      }
      const c = campusMap.get(s.campus);
      c.stations += 1;
      if (s.live) {
        c.liveStations += 1;
        c.free += s.free;
        c.total += s.total;
      }
    }

    const campuses = [...campusMap.values()].sort((a, b) => {
      const ia = CAMPUS_ORDER.indexOf(a.name);
      const ib = CAMPUS_ORDER.indexOf(b.name);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });

    const data = {
      ok: true,
      source: 'charger.philfan.cn',
      updatedAt: body.updated_at || null,
      fetchedAt: now,
      campuses,
      stations,
    };

    memoryCache = { at: now, data };
    return { ...data, cached: false };
  } catch (err) {
    if (memoryCache.data) {
      return { ...memoryCache.data, cached: true, stale: true, error: err.message };
    }
    throw err;
  }
}
