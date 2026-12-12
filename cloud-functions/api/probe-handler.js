import { collectRuntimeInfo } from '../_lib/probe-utils.js';

export async function onRequest(context) {
  const headers = Object.fromEntries(context.request.headers.entries());
  const payload = {
    mode: 'handler',
    timestamp: new Date().toISOString(),
    ...collectRuntimeInfo(context.env),
    request: {
      method: context.request.method,
      url: context.request.url,
      headers,
    },
    context: {
      uuid: context.uuid ?? null,
      clientIp: context.clientIp ?? null,
      geo: context.geo ?? null,
      server: context.server ?? null,
      params: context.params ?? null,
    },
  };

  return new Response(JSON.stringify(payload, null, 2), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}
