-- 尼普顿续充管家 · 多用户数据库表结构（Cloudflare D1 / SQLite）

CREATE TABLE IF NOT EXISTS users (
  uid TEXT PRIMARY KEY,
  area_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  nickname TEXT NOT NULL DEFAULT '',
  open_id_enc TEXT NOT NULL,                   -- AES-256-GCM 密文（iv.ciphertext），绝不存明文
  pin_hash TEXT NOT NULL,                      -- PBKDF2-SHA256 口令哈希（salt.hash）
  auto_enabled INTEGER NOT NULL DEFAULT 1,     -- 1=开启每日 06:05 自动续充, 0=关闭
  auto_time TEXT NOT NULL DEFAULT '06:05',
  match_mode TEXT NOT NULL DEFAULT 'smart',    -- smart（智能兜底）| strict（仅39）| loose（窗口内最新）
  amount_mode TEXT NOT NULL DEFAULT 'all',     -- all（按余额充满, money=7）| 200（2元）| 100（1元试充）
  window_start TEXT NOT NULL DEFAULT '22:00',  -- 断电检测起点（昨晚）
  window_end TEXT NOT NULL DEFAULT '04:00',    -- 断电检测终点（今晨）
  -- 每位用户独立的每日调度状态
  sched_day TEXT NOT NULL DEFAULT '',          -- 当前调度所属日期 YYYYMMDD（北京时间）
  sched_state TEXT NOT NULL DEFAULT 'idle',    -- idle | pending | running | done | exhausted
  sched_attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt_at INTEGER NOT NULL DEFAULT 0,  -- 最近一次自动尝试毫秒时间戳
  last_success_day TEXT NOT NULL DEFAULT '',   -- 最近一次自动下单成功日期 YYYYMMDD（防重复扣费硬锁）
  last_result TEXT NOT NULL DEFAULT '',
  last_message TEXT NOT NULL DEFAULT '',
  last_balance INTEGER,                        -- 最近读取到的余额（分）
  last_devaddress TEXT NOT NULL DEFAULT '',
  last_port TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(area_id, employee_id)
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL,
  ts INTEGER NOT NULL,
  trigger_type TEXT NOT NULL,                  -- auto | manual | force | detect
  result TEXT NOT NULL,                        -- success | no_record | already | port_busy | balance_low | error | dry_run
  message TEXT NOT NULL,
  devaddress TEXT NOT NULL DEFAULT '',
  port TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_runs_uid_ts ON runs(uid, ts DESC);
CREATE INDEX IF NOT EXISTS idx_users_sched ON users(auto_enabled, last_attempt_at);

CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
