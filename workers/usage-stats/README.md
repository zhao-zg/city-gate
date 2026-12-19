# usage-stats

四端（`bible` / `cx` / `books` / `sg`）使用统计的 Cloudflare Worker + D1 + 管理后台。独立于 city-gate 域名网关，不参与代理链路。

## 功能

- 客户端上报：安装标识、`id_source`、应用版本、平台、设备型号/厂商、系统/WebView、屏幕、语言、时区、网络、按自然日前台使用时长与会话数（以本地自然日 00:00 的时间戳 `day_ts` 表示），以及逐次使用会话的开始/结束时间、时长与后台朗读时长。
- 多域名容错：`endpoints` 按顺序尝试，单个域名返回非 2xx 或网络失败时自动切换下一个；全部失败也不影响使用。
- 统计后台：总设备、今日/7 日/30 日活跃、新增、活跃率、沉默率、总使用时长、日均活跃时长、平均单次时长、单次使用时长分布、后台朗读时长、留存、每日趋势、首次上报时段/星期、版本/平台/OS/厂商/机型/屏幕/语言/时区/网络/代理使用/原 IP 分布/国家/省/市、标识来源（`android_id` / `uuid`）以及四端对比。
- 存储：Cloudflare D1（免费额度内自建库）；无 KV、R2；不引入第三方统计 SDK。
- 隐私：不收集账号或用户内容；服务端记录客户端最近一次上报的连接 IP、转发链中的原 IP 与代理标记（仅管理员可见），登录限流另用 IP 的 HMAC 摘要。逐次会话数据保存开始/结束时间戳、时长与后台朗读时长，不保存具体操作内容。地区取 Cloudflare `request.cf`，代理判断为请求头尽力识别，仅供参考。
- 设备标识：原生 Android 使用 `@capacitor/device` 的 `Device.getId()`（`ANDROID_ID`）；清除应用数据不变；正常同签名重装通常不变。网页/PWA 或插件不可用时回退本地 UUID。

## 目录

```text
usage-stats/
├── migrations/0001_init.sql      # installations + daily_usage + auth_throttle + indexes
├── migrations/0002_network.sql   # installations.ip / original_ip / is_proxy
├── migrations/0003_usage_sessions.sql # daily_usage.sessions_json
├── src/
│   ├── worker.js                 # 路由、上报写入、管理员认证/API
│   ├── validation.js             # 上报体校验、时区/日键
│   ├── network.js                # 请求头分析：代理标记与原 IP
│   ├── auth.js                   # HMAC 会话、Cookie、常量时间比较
│   └── stats.js                  # D1 聚合查询、CSV
├── public/
│   ├── admin/                    # 管理后台静态资源
│   ├── index.html                # 跳转到 /admin/
│   └── robots.txt
├── tests/                        # Node 内置 test runner 单测
├── wrangler.toml                 # Worker + D1 + 自定义域名 + 静态资源
└── package.json
```

## 本地开发

需要 Node 20+ 和 Wrangler 3.x。首次执行：

```bash
cd city-gate/workers/usage-stats
npm install -g wrangler@3
wrangler d1 create app-usage-stats --location apac
# 将输出里的 database_id 写入 wrangler.toml 的 [[d1_databases]]
wrangler d1 migrations apply app-usage-stats --local
npm test
```

管理员密钥只通过 Worker Secrets 提供，不要写进 `wrangler.toml` 或仓库。本地测试二选一：

1. 在 `.dev.vars` 写（该文件已被 `.gitignore` 忽略）：

   ```dotenv
   ADMIN_USERNAME=admin
   ADMIN_PASSWORD=请改成高强度密码
   SESSION_SECRET=请改成足够长的随机串
   ```

2. 或启动时临时传参：

   ```powershell
   npx wrangler@3 dev --local --port 8799 --ip 127.0.0.1 `
     --var ADMIN_USERNAME:admin `
     --var ADMIN_PASSWORD:testpass123 `
     --var SESSION_SECRET:testsecret123
   ```

打开 <http://127.0.0.1:8799/admin/>。本地 `--local` 使用 `.wrangler/` 下的本地 D1；不要把本地库数据当成线上数据。

### 本地冒烟上报

```bash
curl -X POST http://127.0.0.1:8799/v1/report \
  -H "Content-Type: application/json" \
  -d '{
    "v": 1,
    "app": "bible",
    "type": "open",
    "install_id": "local-test-0001",
    "id_source": "uuid",
    "ts": 1765958400000,
    "app_version": "1.0.3",
    "platform": "web",
    "data": {
      "os_name": "Windows", "os_version": "10", "device_model": "",
      "screen": {"width": 1440, "height": 900, "dpr": 1},
      "locale": "zh-CN", "language": "zh-CN", "timezone": "Asia/Shanghai",
      "network": "wifi", "is_native": false, "is_pwa": false
    },
    "usage": [{"day_ts": 1797436800000, "active_ms": 60000, "session_count": 1,
      "sessions": [{"started_at": 1797440000000, "ended_at": 1797440060000,
                    "duration_ms": 60000, "background_ms": 0}]}]
  }'
```

`day_ts=1797436800000` 是 UTC+8 的 2026-12-17 00:00（示例值，请按实际日期替换）。返回 `{"ok":true,"ts":<服务端毫秒时间戳>}`；`/health` 应返回 `{"ok":true,"service":"usage-stats","db":true}`。

## 部署（线上）

### 一次性准备

1. 创建 D1 并把 `database_id` 写入 `wrangler.toml`。使用 CI 可省略此步：工作流会自动查找/创建 `app-usage-stats` 并在临时工作区写入 ID。
2. 设置管理员 Secrets（三选一）：
   - 手动设置：`wrangler secret put ADMIN_USERNAME`、`ADMIN_PASSWORD`、`SESSION_SECRET`；
   - GitHub Repository Secrets `USAGE_ADMIN_USERNAME`、`USAGE_ADMIN_PASSWORD`、`USAGE_SESSION_SECRET`，由 `deploy.yml` 的 `deploy-usage-stats` job 同步；
   - 部署后在 Cloudflare 控制台设置。缺失时登录/管理 API 返回 503，不会使用默认账号。
3. 自定义域名：`wrangler.toml` 默认绑定 `usage.1189.dpdns.org` 和 `usage.zhaozg.dpdns.org` 两个自定义域，两个 zone 都必须属于账户 1。客户端按 `endpoints` 顺序尝试，前一个失败时自动回退。若改换或新增域名，需要同步修改 Worker `routes` 与四端 `usage_stats.endpoints`（或远程 `version.json` / `config.json`）。

手动部署命令：

```bash
cd city-gate/workers/usage-stats
wrangler d1 migrations apply app-usage-stats --remote
wrangler deploy
```

### CI 部署

`city-gate/.github/workflows/deploy.yml` 的 `deploy-usage-stats` job 在 `push` 到 `master` 或手动 `workflow_dispatch`（选中账户 1）时：

1. 运行 `npm test`；
2. 查询 D1 `app-usage-stats`，不存在则创建并自动解析 ID；
3. 在 CI 工作区临时替换 `wrangler.toml` 的 `database_id`，应用远程迁移；
4. `wrangler deploy`；
5. 如果配置了 `USAGE_ADMIN_USERNAME` / `USAGE_ADMIN_PASSWORD` / `USAGE_SESSION_SECRET`，同步为 Worker Secrets（会覆盖线上同名 Secrets，建议只在离线维护密码时更新）。

使用 `CLOUDFLARE_API_TOKEN`（账户 1），凭证需要具有 Workers Scripts、D1 和对应 zone 自定义域名的权限。若没有 GitHub Secrets，可在 Cloudflare 控制台或手动 `wrangler secret put` 配置。

## 接口

| 路由 | 方法 | 说明 |
|---|---|---|
| `/v1/report` | `POST` | 上报；`OPTIONS` 返回 CORS 预检 204；成功 200 `{ok:true, ts}` |
| `/health` | `GET` | 健康检查（含 D1 SELECT 1） |
| `/admin/api/login` | `POST` | 管理员登录，JSON `{username, password}`，设置 `HttpOnly` Cookie |
| `/admin/api/logout` | `POST` | 清除 Cookie |
| `/admin/api/me` | `GET` | 当前登录状态 |
| `/admin/api/overview` | `GET` | 总览、每日趋势、留存摘要、时长、首次上报时段、四端对比 |
| `/admin/api/breakdown` | `GET` | 版本、平台、系统、WebView、厂商、机型、屏幕、语言、时区、网络、标识来源、代理使用、原 IP、国家/省/市 |
| `/admin/api/retention` | `GET` | D1/D7/D30 留存与 cohort 表 |
| `/admin/api/export` | `GET` | UTF-8 BOM 的每日 CSV |

管理 API 和导出仅支持登录 Cookie；查询参数 `app=all|bible|cx|books|sg`、`days=1..180`（默认 30）。所有 SQL 参数化；维度名称走白名单。管理入口为 `/admin/login` 与 `/admin/`（`/admin/login.html` 会被静态资源自动重定向到 `/admin/login`）；未登录访问 `/admin/` 会跳转到登录页。

`/admin/api/overview`、`/admin/api/breakdown`、`/admin/api/retention` 的响应按完整 URL 使用 Cloudflare Cache API 缓存 300 秒，以减少 D1 读取；响应头 `X-Usage-Cache` 为 `HIT`/`MISS`，响应本身仍为 `Cache-Control: no-store`，传入 `refresh=1` 可绕过缓存并刷新。`/overview` 已包含留存 cohort，后台不再额外请求 `/retention`。

### 上报体（v1）

顶层字段：`v`、`app`、`type`、`install_id`、`id_source`、`ts`（毫秒时间戳）、`app_version`、`platform`、`data`、`usage`。关键校验：

- 服务端请求体上限 131,072 字节（128 KiB），客户端单包预算 120,000 字节；`app` 为 `bible`/`cx`/`books`/`sg`；`install_id` 为 8–64 位 `[A-Za-z0-9_-]`；`id_source` 为 `android_id`/`uuid`。
- `usage[]` 每项用 `day_ts`（该自然日 00:00 配置时区的 UTC 毫秒值）表示日期，仍兼容旧字段 `day`（`YYYY-MM-DD`）；两种形式都要求日期严格早于服务端今天且在最近 60 天内。`active_ms` ≤ 86,400,000；`session_count` 有上限；字符串字段有长度限制。
- `usage[].sessions` 可选，每项有 `started_at`、`ended_at`（毫秒时间戳，且 `ended_at >= started_at`）、`duration_ms`（0–86,400,000）、`background_ms`（0–`duration_ms`，缺省为 0），每天最多 1000 条。单次请求里重复的日期会取最大 `active_ms`/`session_count`，并按 `started_at` 合并会话（同一开始时间保留 `ended_at` 更晚的记录）；`background_ms` 表示该会话中应用退到后台、由原生 TTS 朗读而继续计时的时长。
- 上报幂等 upsert：`daily_usage.active_ms`/`session_count` 取 max；新上报的 `sessions` 非空时用客户端发来的当天完整数组覆盖 `sessions_json`（客户端负责保留历史会话并在重试时发送合并后的数组），`sessions` 为空或未提供时保留库中原值；`installations` 保留首次时间和首次版本，更新最近时间、最近版本与设备快照。
- 服务端按 `REPORT_TZ_OFFSET`（默认 `+8`）把 `day_ts` 归到统计日；客户端 `timezone_offset` 必须与之保持一致。地区为 Cloudflare `request.cf` 字段；连接 IP 取 `CF-Connecting-IP`，原 IP 取转发链中首个不同地址（`Forwarded` / `X-Forwarded-For` / `X-Real-IP` / `True-Client-IP`），代理标记同时参考 `Via`、`Proxy-Connection` 与 Cloudflare 企业代理信号。以上均为服务端尽力识别，不信任请求体。

## 数据口径

- **设备**：`installations` 主键 `(app, install_id)`；同一设备在多个应用分别算一个安装；原生 APK 与 PWA 也分别计数。
- **活跃**：当天 `daily_usage` 中有记录（包括只打开一次）的设备；同一天多次上报只计一次。
- **今日新增**：`first_day` 为统计日的安装数；设备只产生一次新增。
- **使用时长**：客户端上报“早于今天”的完整自然日绝对总时长，服务端取 max；当天时长在后续打开时回填，因此最新一天的时长可能暂缺。前台使用时会计时；退到后台后只有原生 TTS 正在朗读时继续计时，后台闲置不计时。每次会话从首次计时开始，到不计时（或关闭应用）为止；跨本地自然日拆成不同天的会话。会话开始/结束用 Unix 时间戳保存，`duration_ms` 是单次会话内被计时的毫秒数，`background_ms` 是其中后台朗读部分。后台正在计时的会话也会在每次落盘时写入记录快照，进程被系统杀掉时保留最后一段。
- **留存**：按 `first_day` 的 cohort；Dn 为 cohort 内第 n 日仍有 `daily_usage` 记录的比例；只统计已到期 cohort。
- **地区**：Cloudflare 边缘地理字段，国家较可靠，省/市为近似；VPN/代理/移动网络可能偏移。
- **IP / 代理**：`installations.ip` 保存最近一次请求的连接 IP，`original_ip` 在代理场景保存转发链原 IP（未检测到代理时等于连接 IP），`is_proxy` 为 0/1；登录限流键仍为 `HMAC(secret, client_ip)`。Cloudflare 边缘 IP 与转发头都可能被代理、VPN 或客户端伪造影响，仅供参考。
- **时区**：客户端按 `usage_stats.timezone_offset`（默认 8）为每个自然日生成 `day_ts`，服务端用 Worker `REPORT_TZ_OFFSET` 归一化到统计日；修改 Worker 变量时需同步修改四端并发布新版本，旧日期键不重算。

## 存储容量与维护

D1 免费额度除存储外还包含每日读取行数。统计查询已尽量合并：应用汇总/对比复用同一组查询，趋势与留存汇总在 JS 中计算，`breakdown` 只读取原始汇总表和安装表各一次后在 JS 分组；管理接口响应另加 5 分钟缓存。后台前端不应高频轮询，需要新数据时使用刷新按钮（会带 `refresh=1`）。

存储额度为 5 GB，数据增长取决于日活设备数：

- `installations` 每设备一行（约几百字节），`daily_usage` 每设备每天一行（基础统计约一二百字节，加上最多 1000 条会话的 `sessions_json`，行大小会随使用次数增长；外加索引）。
- 例：1 万台设备每天活跃，1 年约 365 万行日使用数据；含索引通常在 1–2 GB 量级。活跃设备更多或历史更长时应监控。
- 后台不自动删除历史数据。可手动清理旧数据（保留设备累计口径，但留存和旧趋势只对已保留日期有效）：

```bash
wrangler d1 execute app-usage-stats --remote --command \
  "DELETE FROM daily_usage WHERE day < date('now','-365 day')"
wrangler d1 execute app-usage-stats --remote --command \
  "DELETE FROM installations WHERE last_day < date('now','-730 day')"
```

删除前建议导出备份；删除 `daily_usage` 不会改变 `installations` 的总设备数，但会减少可计算的活跃/留存区间。

## 四端接入约定

四端 `config.yaml`：

```yaml
usage_stats:
  enabled: false                 # 默认关；Worker 上线验收后改为 true 或通过远程配置开启
  endpoints:                     # 按顺序尝试；第一个失败自动回退到后续域名
    - "https://usage.1189.dpdns.org/v1/report"
    - "https://usage.zhaozg.dpdns.org/v1/report"
  interval_days: 1               # 1–30；1=每天第一次打开
  timezone_offset: 8             # 与 Worker REPORT_TZ_OFFSET 一致
```

- `endpoints` 是上报域名列表，按顺序尝试；`endpoint` 是主地址，兼容旧版单域名配置，远程配置中两者都会被接受。构建脚本会同时写入 `usageStats`（`remote-config.js`）与 `usage_stats`（`version.json` / `config.json`）；远程值可覆盖构建值，支持 snake_case/camelCase。修改线上配置时请同步更新书籍端 `config.json` 与 `version.json`；两者内容不一致时以最后到达的响应为准。
- 四端核心是逐字节一致的 `js/usage-stats-core.js`（`window.CXUsage`）。原生端依赖 `@capacitor/device@^6.0.0`；网页端使用本地 UUID。
- 默认 `enabled: false`。Worker 验收后再开；远程关闭后客户端立即停止采集/发送并清空未发送缓冲，保留原生系统 ID 和 `last_report_day`。
- 上报节奏：启动/回到前台检查；`start()` 立即初始化并返回，配置拉取和上报都在后台异步执行，不等待任何网络结果。按 `endpoints` 顺序请求，任意一个返回 2xx 即成功并推进 `last_report_day`；网络失败、超时或全部域名失败都会静默处理，保留数据并最多每 30 分钟重试；只发送早于今天的完整日时长，当天只标记活跃。无网时不影响界面和本地使用统计。
- `interval_days=1` 即“每天第一次打开”上报；`N` 为每 N 个自然日最多一次；离开前台/每 60 秒落盘一次使用缓冲，缓冲最多 60 天、单包预算 120,000 字节（服务端请求体上限 131,072 字节）。

## 验收清单

- [ ] `/health` 200 且 `db:true`；未登录访问 `/admin/api/overview` 为 401。
- [ ] 管理员登录后可加载全部面板；错误密码 401，连续失败触发 429；退出后 API 401。
- [ ] 本地 `npm test` 全通过。
- [ ] Android 清除应用数据后再次打开，`install_id` 与 `id_source=android_id` 不变；同签名重装通常不变。
- [ ] Web/PWA 清除站点数据后变为新 UUID（已知限制）。
- [ ] 失败上报不推进 `last_report_day`，恢复网络后补发；关闭开关零请求。
- [ ] 第一个上报域名返回错误/不可达时自动尝试下一个域名；无网或全部域名失败时启动、页面交互和本地统计均不受影响。
- [ ] 两个自定义域名 `usage.1189.dpdns.org`、`usage.zhaozg.dpdns.org` 均能访问 `/health` 和 `/admin/`。
- [ ] 四端 `usage-stats-core.js` 逐字节一致，构建产物的 `remote-config.js` / `version.json` / `config.json` 含 `usageStats` / `usage_stats` 且与配置一致。
- [ ] 使用 `day_ts` 的上报按 `REPORT_TZ_OFFSET` 归日；旧版 `day` 字段仍可上报。
- [ ] 带 `CF-Connecting-IP`、`X-Forwarded-For` 或 `Forwarded` 的请求在上报后，管理后台“代理使用”和“原 IP 分布”正确更新。
- [ ] 管理后台“单次使用时长分布”与“平均单次时长/会话数”同上报的逐次会话数据一致；旧客户端（无 `sessions`）仍可上报且不产生虚假会话分布。
- [ ] 退到后台闲置不计时；后台原生 TTS 朗读继续计时，时长进入会话的 `background_ms`；普通 Web Speech 在后台停止、不产生后台时长。
- [ ] 迁移 `0003_usage_sessions.sql` 在本地与线上均已应用，`sessions_json` 存在且旧数据默认 `[]`。
