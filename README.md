# waline-eo

适配 Waline（`@waline/vercel`）到腾讯云 EdgeOne Makers Cloud Functions + Makers PostgreSQL，不 Fork 修改 Waline 上游源码，通过标准 npm 依赖与轻量 `customModel` 存储适配器兼容 EdgeOne 运行时与包体积限制。

## 核心架构

- **入口与运行时兼容**：[cloud-functions/[[default]].js](cloud-functions/[[default]].js) + [cloud-functions/_lib/compat.js](cloud-functions/_lib/compat.js)
  - 注入 Node 20.19 缺失 API polyfill（`Promise.withResolvers`、`Object.groupBy`）、ip2region IPv4-only 容错、防伪造 `eo-connecting-ip` / `eo-pages-host` 请求头修正；
  - `patchSecureDomainsLeak` 在 `Application()` 初始化后包覆 `BaseLogic.referrerCheck`，修复上游向 `secureDomains` 数组原地 `.push('localhost', '127.0.0.1')` 导致的每请求递增泄漏；
  - 将 `walineHandler` 等跨请求状态保存在 `globalThis`（`Symbol.for`）下，规避 EdgeOne 编译产物每次请求重跑模块工厂导致的 ThinkJS 中间件累加；
  - 固化并拦截 `GET https://oauth.lithub.cc/` 静态清单请求（`0 ms` 本地返回，保留 `/github`、`/qq` 与自定义 `OAUTH_URL` 原样直连）；
  - 提供独立健康检查与外部保活端点 `GET /healthz`（绕过 `SECURE_DOMAINS`、`Cache-Control: no-store`，仅做 1 行只读 `wl_counter` 探测）。
- **Makers PostgreSQL 存储适配**：[cloud-functions/_lib/makers-pg-storage.js](cloud-functions/_lib/makers-pg-storage.js) + `db/01..03*.sql`
  - 通过 `@waline/vercel` 的 `customModel` 注入（无需修改 `node_modules/@waline/vercel`），内置 10 秒请求超时保护、`DB_TIMEOUT` 识别与原子计数/点赞 RPC（`waline_counter_change` / `waline_comment_adjust_like`），支持 `WALINE_STORAGE=neon` 一键回滚至标准 PostgreSQL；
  - 建库与 RPC 脚本位于 `db/`（均 `< 10,000` 字符，已启用 RLS 与 `service_role` 最小权限）：
    1. `db/01-waline-schema.sql`
    2. `db/02-waline-rpcs-query.sql`
    3. `db/03-waline-rpcs-mutate.sql`
- **外置业务钩子**：[cloud-functions/_lib/hooks.js](cloud-functions/_lib/hooks.js)（可配置通用 Webhook 通知 + QQ 邮箱头像解析，内置 5 秒请求超时、Base64 图片预览脱敏与匿名空字段兜底）
  - `WEBHOOK_URL`：推送目标地址（可选 `WEBHOOK_TOKEN`）；
  - `WEBHOOK_TOKEN_HEADER`：鉴权请求头名称（默认 `Authorization`）；
  - `WEBHOOK_TOKEN_PREFIX`：鉴权令牌前缀（默认空；填 `none`/`false` 等同于无前缀，填 `Bearer` 等自动以空格拼接）；
  - `WEBHOOK_BODY_FIELD`：JSON 消息字段名（默认 `message`）。
  - 常用安全与限流环境变量：`SECURE_DOMAINS`（逗号分隔允许来源域名，如 `blog.example.com,waline.example.com`）、`IPQPS`（同 IP 发评冷却秒数，默认 60 秒，可按需调整如 `20`）。
- **打包优化**：[edgeone.json](edgeone.json) 外置 `@waline/vercel`、`express`、`@edgeone/makers-pg`，结合 `package.json` `overrides` + `scripts/prune-deps.mjs`，将部署包压缩至 **~56 MB / ~5,700 文件 / 0 软链接**（限 128 MB / 20,000 文件 / 单文件 25 MB）。

## 历史数据迁移（Neon / 备份 JSON → Makers PostgreSQL）

```bash
# 从 Waline 后台导出 JSON 导入（自动跳过 /__waline_smoke__ 测试数据并校准序列）
npm run migrate:makers-pg -- --from-json /path/to/waline.json --dry-run
npm run migrate:makers-pg -- --from-json /path/to/waline.json
```

## 终端自动化测试

### 1. 本地构建与 V8 11.3 冒烟测试

自动执行依赖瘦身、`edgeone validate`、`edgeone makers build`、包体积/文件数/0 软链接及 `express` 外置核查、Makers PG 适配器单测、模拟缺少 `Promise.withResolvers` / `Object.groupBy`（还原云端 `Node.js v20.19.3`）下的全链路冒烟测试以及构建产物独立启动验证：

```bash
npm run test:local
# 跳过重建、仅复测已有 .edgeone/ 产物：
node scripts/test-local.mjs --skip-build
```

### 2. 云端线上端到端测试

默认调用本地 `eo-preview.py` 获取最新 `eo_token` 预览链接，或直接通过 `--url` 指定自定义域名执行全链路只读校验（`/`、`/healthz`、`HEAD /healthz`、`/ui`、`/robots.txt`、`/favicon.ico`、评论/计数/RSS/排行榜/阅读数读取、CORS、伪造 IP 容错、非法 ID 容错、连续 `/` 稳定性与 5 次热延迟统计，不向数据库写入脏数据）：

```bash
npm run test:live
# 指定自定义域名与期望存储：
npm run test:live -- --url https://waline-eo.kafuchino.top --expect-storage makers-pg --runs 5
# 启用 SECURE_DOMAINS 后校验防盗链：
npm run test:live -- --url https://waline-eo.kafuchino.top --referer https://blog.kafuchino.top/ --expect-secure-domains --expect-storage makers-pg
```

```bash
# 额外执行登录 -> 发 KaTeX 测试评论 -> 立即删除闭环（凭据通过临时环境变量传入，不落盘）
WALINE_ADMIN_EMAIL=you@example.com WALINE_ADMIN_PASSWORD=your-password npm run test:live -- --url https://waline-eo.kafuchino.top --write
```
