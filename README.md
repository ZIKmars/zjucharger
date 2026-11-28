# ⚡ 浙大尼普顿自动续充管家（ZJU Neptune Auto Charger）

无需自建 VPS，纯靠 **Cloudflare 免费版（Workers + D1 + Cron Triggers）** 运行的浙大五校区电瓶车实时寻桩与多用户自动续充管家。

> 解决校园夜间 00:00 自动断电后次日 06:00 恢复供电无法自动续充的痛点，同时提供五校区实时空桩雷达、12 口插座矩阵与在线下单能力。

---

## 界面预览

![桌面宽屏全景驾驶舱](screenshots/00_%E6%A1%8C%E9%9D%A2%E5%AE%BD%E5%B1%8F%E5%85%A8%E6%99%AF%E9%A9%BE%E9%A9%B6%E8%88%B1_4x3.png)

<details>
<summary>📱 查看更多移动端与功能图集（小红书 3:4 / 抖音 9:16）</summary>

| 模块 | 3:4 展示图 | 9:16 竖屏图 |
| --- | --- | --- |
| 核心功能一览 | [查看](screenshots/xiaohongshu_3x4/00_%E6%A0%B8%E5%BF%83%E5%8A%9F%E8%83%BD%E4%B8%80%E8%A7%88%E8%A1%A8_3x4.png) | [查看](screenshots/douyin_9x16/00_%E6%A0%B8%E5%BF%83%E5%8A%9F%E8%83%BD%E4%B8%80%E8%A7%88%E8%A1%A8_9x16.png) |
| 五校区实时寻桩雷达 | [查看](screenshots/xiaohongshu_3x4/01_%E4%BA%94%E6%A0%A1%E5%8C%BA%E5%AE%9E%E6%97%B6%E5%AF%BB%E6%A1%A9%E9%9B%B7%E8%BE%BE%E4%B8%8E%E7%82%B9%E4%BD%8D%E8%A1%A8.png) | [查看](screenshots/douyin_9x16/01_%E6%89%8B%E6%9C%BA%E7%AB%AF_%E4%BA%94%E6%A0%A1%E5%8C%BA%E5%AE%9E%E6%97%B6%E5%AF%BB%E6%A1%A9%E9%9B%B7%E8%BE%BE.png) |
| 12 口物理插座矩阵与下单 | [查看](screenshots/xiaohongshu_3x4/02_%E5%8D%95%E7%AB%9912%E5%8F%A3%E7%89%A9%E7%90%86%E6%8F%92%E5%BA%A7%E7%9F%A9%E9%98%B5%E4%B8%8E%E5%9C%A8%E7%BA%BF%E4%B8%8B%E5%8D%95.png) | [查看](screenshots/douyin_9x16/02_%E6%89%8B%E6%9C%BA%E7%AB%AF_12%E5%8F%A3%E6%8F%92%E5%BA%A7%E5%AE%9E%E6%97%B6%E7%9F%A9%E9%98%B5%E4%B8%8E%E5%9C%A8%E7%BA%BF%E4%B8%8B%E5%8D%95.png) |
| 06:05 自动续充控制台 | [查看](screenshots/xiaohongshu_3x4/03_0605%E8%87%AA%E5%8A%A8%E7%BB%AD%E5%85%85%E4%B8%AD%E5%BF%83%E4%B8%8E%E4%B8%89%E7%BA%A7%E7%AD%96%E7%95%A5%E9%9D%A2%E6%9D%BF.png) | [查看](screenshots/douyin_9x16/03_%E6%89%8B%E6%9C%BA%E7%AB%AF_0605%E8%87%AA%E5%8A%A8%E7%BB%AD%E5%85%85%E6%8E%A7%E5%88%B6%E5%8F%B0.png) |
| 尼普顿账单与断电识别 | [查看](screenshots/xiaohongshu_3x4/05_%E5%B0%BC%E6%99%AE%E9%A1%BF%E8%B4%A6%E5%8D%95%E4%B8%8E%E6%96%AD%E7%94%B5%E8%AF%86%E5%88%AB%E8%A1%A8.png) | [查看](screenshots/douyin_9x16/04_%E6%89%8B%E6%9C%BA%E7%AB%AF_%E5%B0%BC%E6%99%AE%E9%A1%BF%E6%96%AD%E7%94%B5%E8%B4%A6%E5%8D%95%E8%AF%86%E5%88%B6%E8%A1%A8.png) |
| 自动续充执行日志 | [查看](screenshots/xiaohongshu_3x4/04_%E8%87%AA%E5%8A%A8%E7%BB%AD%E5%85%85%E6%89%A7%E8%A1%8C%E6%97%A5%E5%BF%97%E8%A1%A8.png) | [查看](screenshots/douyin_9x16/05_%E6%89%8B%E6%9C%BA%E7%AB%AF_0605%E8%87%AA%E5%8A%A8%E7%BB%AD%E5%85%85%E6%89%A7%E8%A1%8C%E6%97%A5%E5%BF%97.png) |
| 粘贴链接一键接入与加密舱 | [查看](screenshots/xiaohongshu_3x4/07_%E7%B2%98%E8%B4%B4%E9%93%BE%E6%8E%A5%E4%B8%80%E9%94%AE%E6%8E%A5%E5%85%A5%E4%B8%8EAES%E5%8A%A0%E5%AF%86%E8%88%B1.png) | [查看](screenshots/douyin_9x16/06_%E6%89%8B%E6%9C%BA%E7%AB%AF_2%E5%88%86%E9%92%9F%E7%B2%98%E8%B4%B4%E9%93%BE%E6%8E%A5%E4%B8%80%E9%94%AE%E6%8E%A5%E5%85%A5.png) |

</details>

---

## 核心特性

1. **五校区实时寻桩雷达与 12 口矩阵下单**
   - 聚合浙大 **紫金港、玉泉、西溪、华家池、之江** 五大校区充电站实时空闲状态（数据源：`charger.philfan.cn`），自动将百度 `BD-09` 坐标转换为高德 `GCJ-02` 坐标。
   - 支持查看单站 12 口物理插座占用/空闲/故障状态，并直接在线选择端口下单充电。
2. **每天 06:05 准点自动续充 + 兜底巡检**
   - 由 Cloudflare 云端 Cron Triggers 准点唤醒：北京时间 **`06:05 ~ 06:35` 每 5 分钟巡检重试** + **`07:00 ~ 07:40` 每 20 分钟补跑兜底**，彻底解决无常驻进程或本地休眠导致的定时器失效问题。
3. **三级智能断电判定（`smart` / `strict` / `loose`）**
   - `smart`（推荐）：除识别 `endtype=39`（断电结束）外，自动识别凌晨 `00:00` 运营时段结束被平台误标为 `endtype=1`（正常结束）但远未充满的记录；同时自动排除充满自停与手动结束。
4. **完整修复尼普顿协议层细节**（致敬并参考 `Lucent-Snow/neptune-auto-charger`）
   - 全程直连 `https://www.szlzxn.cn`（Cloudflare 海外节点稳定直连）；
   - 修正 **1-based 物理端口号**（`1..12` 对应 `portstatur[N - 1]`，修复 12 号口数组越界）；
   - 对齐官方余额充满参数（`money=7`、`beforemoney=账户余额分值`）；
   - 下单拿到 `msgflag` 后每 6 秒轮询确认，等待 4G 硬件主控器握手响应。
5. **多用户安全隔离与防重复扣费锁**
   - 粘贴微信获取的尼普顿「个人中心」链接即可一键接入，自动校验 `openId` 与 `employeeId` 归属一致性；
   - `openId` 全程通过 Web Crypto **AES-256-GCM** 加密存入 D1 数据库，前端与日志绝不暴露明文；
   - 每位用户独立 **PBKDF2-SHA256** 口令哈希、30 天 `HttpOnly` HMAC 会话 Cookie、独立每日防重复扣费硬锁（`last_success_day`，每天最多自动下 1 单），支持随时一键彻底删除本人数据。

---

## 项目结构

```text
.
├── public/                 # 前端静态资源（PWA + 响应式控制台）
│   ├── index.html          # 主页面
│   ├── app.js              # 五校区寻桩、12口矩阵、续充控制台前端逻辑
│   ├── style.css           # 样式表
│   ├── icon.svg            # PWA 应用图标
│   └── manifest.webmanifest
├── src/                    # Cloudflare Workers 后端源码
│   ├── worker.js           # HTTP API 路由、静态资源分发与 Cron 调度入口
│   ├── service.js          # 绑定/登录、仪表盘聚合、自动续充核心业务
│   ├── neptune.js          # 尼普顿协议封装（1-based 端口、下单、msgflag 轮询、断电判定）
│   ├── zju.js              # 浙大五校区充电桩状态聚合与 BD-09 -> GCJ-02 坐标转换
│   └── crypto.js           # AES-256-GCM 加解密、PBKDF2 口令哈希与 HMAC 会话签名
├── test/
│   └── core.test.js        # 协议映射、加密、轮询、智能判定及端到端 D1 单元测试
├── screenshots/            # 桌面端与移动端宣传/功能截图
├── schema.sql              # Cloudflare D1 (SQLite) 表结构
├── wrangler.jsonc          # Workers / D1 / Cron Triggers 配置
├── .dev.vars.example       # 本地环境变量示例
└── package.json
```

---

## 5 分钟免费部署到 Cloudflare

确保本机已安装 Node.js 18+：

```bash
# 1. 安装依赖（wrangler）
npm install

# 2. 登录你的 Cloudflare 免费账号（会弹出浏览器授权）
npx wrangler login

# 3. 创建免费的 D1 数据库
npx wrangler d1 create neptune-charger-db
```

将终端输出的 `database_id` 填入 `wrangler.jsonc` 中的 `d1_databases[0].database_id`（如需自定义域名可修改或移除 `routes` 字段），然后执行：

```bash
# 4. 初始化线上数据库表结构
npm run db:init:remote

# 5. 设置加密主密钥（输入一串 32 位以上的随机字符串）
npx wrangler secret put MASTER_KEY

# （可选）如果只想让室友/熟人注册，可设置邀请码：
# npx wrangler secret put INVITE_CODE

# 6. 一键发布上线！
npm run deploy
```

部署成功后，终端会输出 `https://neptune-auto-charger.<你的子域>.workers.dev`，在手机浏览器或微信里打开即可粘贴尼普顿链接绑定使用（支持「添加到主屏幕」作为独立 PWA App 使用）。

---

## 本地开发与测试

```bash
# 运行单元测试（协议映射、AES-GCM 加密、轮询确认、智能断电判定、D1 端到端调度）
npm test

# 本地启动预览
cp .dev.vars.example .dev.vars
npm run db:init:local
npm run dev
```

---

## 演进与开发历程

- **协议逆向与对齐**：在 `neptune-auto-charger` 基础上补齐 12 号口 1-based 索引修复、`money=7` 余额充满参数对齐，以及 `msgflag` 6 秒轮询等待 4G 主控器握手机制。
- **智能断电识别**：针对校园夜间 00:00 断电常被平台标记为 `endtype=1` 的问题，设计 `smart` 三级判定策略并加入昨晚 `22:00` ~ 今晨 `04:00` 时间窗口过滤。
- **Serverless 多用户化**：重构为 Cloudflare Workers + D1 + Cron Triggers 架构，实现零 VPS 成本的 06:05 准点唤醒与 `07:00~07:40` 补跑兜底，并引入 AES-256-GCM 与 PBKDF2 多用户安全隔离。
- **五校区雷达与 PWA 体验**：接入浙大五校区实时桩位状态与 12 口物理矩阵，支持在线选口下单与移动端 PWA 安装，并整理桌面端/小红书/抖音多比例展示图集。
