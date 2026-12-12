import express from 'express';
import { collectRuntimeInfo } from './_lib/probe-utils.js';

const app = express();

app.use((req, res) => {
  const ctx = req.context || null;
  const payload = {
    mode: 'express',
    timestamp: new Date().toISOString(),
    ...collectRuntimeInfo(ctx?.env),
    request: {
      method: req.method,
      url: req.url,
      originalUrl: req.originalUrl,
      path: req.path,
      protocol: req.protocol,
      hostname: req.hostname,
      ip: req.ip,
      ips: req.ips,
      remoteAddress: req.socket?.remoteAddress || null,
      headers: req.headers,
    },
    reqContext: ctx
      ? {
          uuid: ctx.uuid ?? null,
          clientIp: ctx.clientIp ?? null,
          geo: ctx.geo ?? null,
          server: ctx.server ?? null,
          params: ctx.params ?? null,
        }
      : null,
  };

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json(payload);
});

export default app;
