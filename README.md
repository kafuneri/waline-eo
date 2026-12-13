# waline-eo

适配 Waline（`@waline/vercel`）到腾讯云 EdgeOne Makers Cloud Functions，不 Fork 修改 Waline 上游源码，通过标准 npm 依赖与轻量适配器兼容 EdgeOne 运行时与包体积限制。

## 终端自动化测试

### 1. 本地构建与 V8 11.3 冒烟测试

自动运行依赖瘦身、`edgeone validate`、`edgeone makers build`、包体积/文件数/0 软链接核查、模拟缺少 `Promise.withResolvers` / `Object.groupBy`（还原云端 `Node.js v20.19.3`）下的功能冒烟测试以及构建产物独立启动验证：

```bash
npm run test:local
# 跳过重建、仅复测已有 .edgeone/ 产物：
node scripts/test-local.mjs --skip-build
```

### 2. 云端线上端到端测试

默认调用本地 `eo-preview.py` 获取最新 `eo_token` 预览链接，自动用 Cookie 保活并执行只读全链路校验（`/`、`/ui`、`/robots.txt`、`/favicon.ico`、评论/阅读数读取、CORS、伪造 IP 容错及连续 5 次热延迟统计，不向数据库写入脏数据）：

```bash
npm run test:live
```

常用参数：

```bash
# 指定自定义域名（无 eo_token）及 SECURE_DOMAINS 校验
npm run test:live -- --url https://waline.example.com --referer https://blog.example.com/ --expect-secure-domains

# 额外执行登录 -> 发 KaTeX 测试评论 -> 立即删除闭环（凭据通过临时环境变量传入，不落盘；默认邮箱与管理员一致可避免触发博主过滤外的 QQ 推送）
WALINE_ADMIN_EMAIL=you@example.com WALINE_ADMIN_PASSWORD=your-password npm run test:live -- --write

# 写入一条带 KaTeX 与 QQ 头像的测试评论并保留（不删除，方便前往 /ui 后台或预览页查看）
npm run test:live -- --write --keep
```
