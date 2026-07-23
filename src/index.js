// index.js — Cloudflare Worker entry point.
// Serves the static frontend (via the ASSETS binding) for everything except
// /api/*, which is forwarded to the single global LoneWorkerDO instance
// (state machine + WebSocket coordinator + deadline alarm).

import { LoneWorkerDO } from './lone-worker-do.js';

export { LoneWorkerDO };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      const stub = env.WORKER_DO.get(env.WORKER_DO.idFromName('global'));
      return stub.fetch(request);
    }
    return env.ASSETS.fetch(request);
  }
};
