// lone-worker-do.js — Durable Object port of server.js + state.js.
//
// One global instance holds the job state (in SQLite storage), coordinates all
// WebSocket clients (Hibernation API), enforces deadlines with a single alarm,
// and authenticates mutations with WORKER_PIN. Behaviour matches the Node
// server exactly; the only structural changes are:
//   - setTimeout timers        -> one DO alarm, re-armed to the next deadline
//   - in-memory `state`        -> ctx.storage (rehydrated in the constructor)
//   - wss.clients broadcast    -> ctx.getWebSockets()
//   - crash-recovery on boot   -> recompute() run on every wake (alarm + fetch)

import { DurableObject } from 'cloudflare:workers';
import {
  createDefaultState,
  computeJobDeadlines,
  computeFinalizeWindowEndsAt,
  MS_PER_MINUTE
} from './state-core.js';

export class LoneWorkerDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Keepalive that does NOT wake/bill the DO: the client sends "ping"
    // every ~25s and the runtime auto-replies "pong" while hibernated.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    // Hibernation evicts in-memory fields, so state lives in storage and is
    // rehydrated here before any handler runs.
    ctx.blockConcurrencyWhile(async () => {
      this.state = (await ctx.storage.get('state')) || createDefaultState();
    });
  }

  // ─── Alert hooks (console.log placeholders — visible via `wrangler tail`) ──
  // TODO: replace with outbound fetch() to Discord/Twilio/email for real alerts.
  handleFailedCheckIn() { console.log('ALERT: Check-in failed — grace period expired.'); }
  handlePanicTriggered() { console.log('ALERT: PANIC triggered by worker.'); }
  handleNotFinalized() { console.log('ALERT: Worker did not finalize within the allowed window.'); }

  // ─── Persistence + broadcast + alarm ──────────────────────────────────────
  async persist() { await this.ctx.storage.put('state', this.state); }

  broadcast() {
    const data = JSON.stringify(this.state);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(data); } catch {}
    }
  }

  // The single next deadline implied by the current status (or null).
  nextDeadline() {
    const s = this.state;
    if (s.status === 'in-job') return s.nextCheckInDueAt ? new Date(s.nextCheckInDueAt).getTime() : null;
    if (s.status === 'check-in-due') return s.graceEndsAt ? new Date(s.graceEndsAt).getTime() : null;
    if (s.status === 'finalizing') return s.finalizingStartedAt ? computeFinalizeWindowEndsAt(s) : null;
    return null;
  }

  async armAlarm() {
    const next = this.nextDeadline();
    if (next == null) { await this.ctx.storage.deleteAlarm(); return; }
    await this.ctx.storage.setAlarm(next);
  }

  async commit() {
    await this.persist();
    this.broadcast();
    await this.armAlarm();
  }

  // Advance the state to the correct status given the current time. Replaces
  // server.js resumeFromLoadedState() + the setTimeout callbacks. Grace is
  // checked before due so a DO that slept past both lands on failed-checkin.
  recompute() {
    const s = this.state;
    const now = Date.now();

    if (s.status === 'finalizing') {
      if (s.finalizingStartedAt && now >= computeFinalizeWindowEndsAt(s)) {
        s.status = 'not-finalized';
        this.handleNotFinalized();
        return true;
      }
      return false;
    }

    if (s.status === 'in-job' || s.status === 'check-in-due') {
      if (s.graceEndsAt && now >= new Date(s.graceEndsAt).getTime()) {
        s.status = 'failed-checkin';
        this.handleFailedCheckIn();
        return true;
      }
      if (s.status === 'in-job' && s.nextCheckInDueAt && now >= new Date(s.nextCheckInDueAt).getTime()) {
        s.status = 'check-in-due';
        return true;
      }
    }
    return false;
  }

  // Fired by the DO alarm — even with zero clients connected.
  async alarm() {
    if (this.recompute()) {
      await this.persist();
      this.broadcast();
    }
    await this.armAlarm();
  }

  // ─── State transitions (ported from server.js) ────────────────────────────
  async startJob(settings) {
    const now = new Date().toISOString();
    const intervalMs = settings.intervalMinutes * MS_PER_MINUTE;
    const graceMs = settings.graceMinutes * MS_PER_MINUTE;
    const d = computeJobDeadlines(intervalMs, graceMs);
    this.state = {
      status: 'in-job',
      jobStartedAt: now,
      lastCheckInAt: now,
      nextCheckInDueAt: d.nextCheckInDueAt,
      graceEndsAt: d.graceEndsAt,
      finalizingStartedAt: null,
      checkInLog: [],
      settings: {
        intervalMinutes: settings.intervalMinutes,
        graceMinutes: settings.graceMinutes,
        finalizationMinutes: settings.finalizationMinutes
      }
    };
    await this.commit();
  }

  async checkIn() {
    const s = this.state;
    if (s.status !== 'in-job' && s.status !== 'check-in-due') {
      return { ok: false, reason: 'Cannot check in right now (status: ' + s.status + ')' };
    }
    const graceMs = s.settings.graceMinutes * MS_PER_MINUTE;
    if (s.nextCheckInDueAt) {
      const windowOpensAt = new Date(s.nextCheckInDueAt).getTime() - graceMs / 2;
      if (Date.now() < windowOpensAt) {
        return { ok: false, reason: 'Too early — check-in window not open yet' };
      }
    }
    const now = new Date().toISOString();
    const intervalMs = s.settings.intervalMinutes * MS_PER_MINUTE;
    const d = computeJobDeadlines(intervalMs, graceMs);
    s.status = 'in-job';
    s.lastCheckInAt = now;
    s.nextCheckInDueAt = d.nextCheckInDueAt;
    s.graceEndsAt = d.graceEndsAt;
    s.checkInLog.push(now);
    await this.commit();
    return { ok: true };
  }

  async triggerPanic() {
    this.state.status = 'panic';
    this.handlePanicTriggered();
    await this.commit();
  }

  async markJobFinished() {
    const s = this.state;
    if (s.status !== 'in-job' && s.status !== 'check-in-due') return false;
    s.status = 'finalizing';
    s.finalizingStartedAt = new Date().toISOString();
    s.nextCheckInDueAt = null;
    s.graceEndsAt = null;
    await this.commit();
    return true;
  }

  async finalizeJob() {
    const s = this.state;
    if (s.status !== 'finalizing') return false;
    const now = Date.now();
    const finMs = s.settings.finalizationMinutes * MS_PER_MINUTE;
    const availableAt = new Date(s.finalizingStartedAt).getTime() + finMs;
    if (now < availableAt) return false;
    if (now > computeFinalizeWindowEndsAt(s)) return false;
    this.state = createDefaultState();
    await this.commit();
    return true;
  }

  async resetToInactive() {
    this.state = createDefaultState();
    await this.commit();
  }

  // ─── HTTP + WebSocket routing (mirrors server.js Express routes) ───────────
  async fetch(request) {
    // If we woke via a request after a deadline passed, advance first so any
    // reader/new client sees the correct current state.
    if (this.recompute()) await this.commit();

    const url = new URL(request.url);
    const p = url.pathname;

    // WebSocket upgrade (Hibernation API)
    if (p === '/api/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected websocket', { status: 426 });
      }
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify(this.state)); // greeting = current state
      return new Response(null, { status: 101, webSocket: client });
    }

    // Public read — no PIN
    if (p === '/api/state' && request.method === 'GET') {
      return Response.json(this.state);
    }

    const actions = {
      '/api/auth': 'auth',
      '/api/start-job': 'start',
      '/api/check-in': 'checkin',
      '/api/panic': 'panic',
      '/api/finish-job': 'finish',
      '/api/finalize': 'finalize',
      '/api/reset': 'reset'
    };
    const action = actions[p];
    if (!action || request.method !== 'POST') {
      return new Response('Not found', { status: 404 });
    }

    let body = {};
    try { body = await request.json(); } catch {}

    // requirePin
    if (!body.pin || String(body.pin) !== String(this.env.WORKER_PIN)) {
      return Response.json({ error: 'Invalid PIN' }, { status: 401 });
    }

    switch (action) {
      case 'auth':
        return Response.json({ ok: true });

      case 'start': {
        if (this.state.status !== 'inactive') {
          return Response.json({ error: 'A job is already active' }, { status: 400 });
        }
        const s = body.settings || {};
        await this.startJob({
          intervalMinutes: Math.min(30, Math.max(1, Number(s.intervalMinutes) || 10)),
          graceMinutes: Math.min(10, Math.max(1, Number(s.graceMinutes) || 5)),
          finalizationMinutes: Math.min(60, Math.max(10, Number(s.finalizationMinutes) || 15))
        });
        return Response.json({ ok: true, state: this.state });
      }

      case 'checkin': {
        const r = await this.checkIn();
        return r.ok
          ? Response.json({ ok: true, state: this.state })
          : Response.json({ error: r.reason }, { status: 400 });
      }

      case 'panic': {
        if (this.state.status === 'inactive' || this.state.status === 'finalizing') {
          return Response.json({ error: 'No active job to panic on' }, { status: 400 });
        }
        await this.triggerPanic();
        return Response.json({ ok: true, state: this.state });
      }

      case 'finish': {
        if (await this.markJobFinished()) {
          return Response.json({ ok: true, state: this.state });
        }
        return Response.json({ error: 'Cannot finish job right now (status: ' + this.state.status + ')' }, { status: 400 });
      }

      case 'finalize': {
        if (await this.finalizeJob()) {
          return Response.json({ ok: true, state: this.state });
        }
        return Response.json({ error: 'Cannot finalize yet — countdown not complete' }, { status: 400 });
      }

      case 'reset': {
        await this.resetToInactive();
        return Response.json({ ok: true, state: this.state });
      }
    }
  }

  // ─── WebSocket Hibernation handlers ────────────────────────────────────────
  // "ping" is handled by the auto-responder; clients send nothing else.
  async webSocketMessage(ws, message) { /* no-op */ }
  // The runtime removes closed sockets from getWebSockets(); no per-conn state.
  async webSocketClose(ws, code, reason, wasClean) { /* no-op */ }
  async webSocketError(ws, error) { /* no-op */ }
}
