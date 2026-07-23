// server.js — Express app, WebSocket server, state machine, and alert hooks.

require('dotenv').config();

const http = require('http');
const express = require('express');
const path = require('path');
const WebSocket = require('ws');
const { createDefaultState, saveState, loadState, computeJobDeadlines, computeFinalizeWindowEndsAt } = require('./state');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = process.env.PORT || 3000;
const PIN = process.env.WORKER_PIN || '1234';
const MS_PER_MINUTE = 60 * 1000;

// ─── In-memory state (single source of truth) ───────────────────────

let state = loadState();

// Timers for server-side deadline enforcement
let checkInDueTimer = null;
let graceExpiredTimer = null;
let finalizeWindowTimer = null;

// ─── Alert hook placeholders ─────────────────────────────────────────

function handleFailedCheckIn() {
  console.log('ALERT: Check-in failed — grace period expired.');
}

function handlePanicTriggered() {
  console.log('ALERT: PANIC triggered by worker.');
}

function handleNotFinalized() {
  console.log('ALERT: Worker did not finalize within the allowed window.');
}

// ─── State helpers ───────────────────────────────────────────────────

function commitState() {
  saveState(state);
  broadcast();
}

function broadcast() {
  const data = JSON.stringify(state);
  wss.clients.forEach(function (client) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data);
    }
  });
}

// ─── Timer management ────────────────────────────────────────────────

function clearAllTimers() {
  if (checkInDueTimer) { clearTimeout(checkInDueTimer); checkInDueTimer = null; }
  if (graceExpiredTimer) { clearTimeout(graceExpiredTimer); graceExpiredTimer = null; }
  if (finalizeWindowTimer) { clearTimeout(finalizeWindowTimer); finalizeWindowTimer = null; }
}

function scheduleTimers() {
  clearAllTimers();

  if (!state.nextCheckInDueAt || !state.graceEndsAt) return;

  const now = Date.now();
  const dueAt = new Date(state.nextCheckInDueAt).getTime();
  const graceEnd = new Date(state.graceEndsAt).getTime();

  if (state.status === 'in-job') {
    const msUntilDue = Math.max(0, dueAt - now);
    checkInDueTimer = setTimeout(function () {
      if (state.status === 'in-job') {
        state.status = 'check-in-due';
        commitState();
        console.log('State → check-in-due');
      }
    }, msUntilDue);
  }

  if (state.status === 'in-job' || state.status === 'check-in-due') {
    const msUntilGrace = Math.max(0, graceEnd - now);
    graceExpiredTimer = setTimeout(function () {
      if (state.status === 'in-job' || state.status === 'check-in-due') {
        state.status = 'failed-checkin';
        commitState();
        handleFailedCheckIn();
        console.log('State → failed-checkin');
      }
    }, msUntilGrace);
  }
}

// ─── State transitions ──────────────────────────────────────────────

function startJob(settings) {
  const now = new Date().toISOString();
  const intervalMs = settings.intervalMinutes * MS_PER_MINUTE;
  const graceMs = settings.graceMinutes * MS_PER_MINUTE;
  const deadlines = computeJobDeadlines(intervalMs, graceMs);

  state.status = 'in-job';
  state.jobStartedAt = now;
  state.lastCheckInAt = now;
  state.nextCheckInDueAt = deadlines.nextCheckInDueAt;
  state.graceEndsAt = deadlines.graceEndsAt;
  state.finalizingStartedAt = null;
  state.checkInLog = [];
  state.settings = {
    intervalMinutes: settings.intervalMinutes,
    graceMinutes: settings.graceMinutes,
    finalizationMinutes: settings.finalizationMinutes
  };

  commitState();
  scheduleTimers();
  console.log('Job started with settings:', JSON.stringify(settings));
}

function checkIn() {
  if (state.status !== 'in-job' && state.status !== 'check-in-due') {
    return { ok: false, reason: 'Cannot check in right now (status: ' + state.status + ')' };
  }

  const graceMs = state.settings.graceMinutes * MS_PER_MINUTE;

  if (state.nextCheckInDueAt) {
    const windowOpensAt = new Date(state.nextCheckInDueAt).getTime() - graceMs / 2;
    if (Date.now() < windowOpensAt) {
      return { ok: false, reason: 'Too early — check-in window not open yet' };
    }
  }

  const now = new Date().toISOString();
  const intervalMs = state.settings.intervalMinutes * MS_PER_MINUTE;
  const deadlines = computeJobDeadlines(intervalMs, graceMs);

  state.status = 'in-job';
  state.lastCheckInAt = now;
  state.nextCheckInDueAt = deadlines.nextCheckInDueAt;
  state.graceEndsAt = deadlines.graceEndsAt;
  state.checkInLog.push(now);

  commitState();
  scheduleTimers();
  console.log('Worker checked in at', now);
  return { ok: true };
}

function triggerPanic() {
  clearAllTimers();
  state.status = 'panic';
  commitState();
  handlePanicTriggered();
  console.log('State → panic');
}

function markJobFinished() {
  if (state.status !== 'in-job' && state.status !== 'check-in-due') {
    return false;
  }

  clearAllTimers();
  state.status = 'finalizing';
  state.finalizingStartedAt = new Date().toISOString();
  state.nextCheckInDueAt = null;
  state.graceEndsAt = null;

  scheduleFinalizeWindowTimer();
  commitState();
  console.log('State → finalizing');
  return true;
}

function scheduleFinalizeWindowTimer() {
  if (finalizeWindowTimer) { clearTimeout(finalizeWindowTimer); finalizeWindowTimer = null; }
  if (!state.finalizingStartedAt) return;

  const windowEndsAt = computeFinalizeWindowEndsAt(state);
  const msUntilEnd = Math.max(0, windowEndsAt - Date.now());

  finalizeWindowTimer = setTimeout(function () {
    if (state.status === 'finalizing') {
      state.status = 'not-finalized';
      commitState();
      handleNotFinalized();
      console.log('State → not-finalized (finalization window expired)');
    }
  }, msUntilEnd);
}

function finalizeJob() {
  if (state.status !== 'finalizing') return false;

  const now = Date.now();
  const finMs = state.settings.finalizationMinutes * MS_PER_MINUTE;
  const availableAt = new Date(state.finalizingStartedAt).getTime() + finMs;
  if (now < availableAt) return false;

  const windowEndsAt = computeFinalizeWindowEndsAt(state);
  if (now > windowEndsAt) return false;

  clearAllTimers();
  state = createDefaultState();
  commitState();
  console.log('Job finalized — state reset to inactive.');
  return true;
}

function resetToInactive() {
  clearAllTimers();
  state = createDefaultState();
  commitState();
  console.log('State manually reset to inactive.');
}

// ─── Crash recovery: re-establish timers for a loaded active state ──

function resumeFromLoadedState() {
  const s = state.status;
  const now = Date.now();

  if (s === 'inactive' || s === 'failed-checkin' || s === 'panic' || s === 'not-finalized') {
    return;
  }

  if (s === 'finalizing') {
    const windowEndsAt = computeFinalizeWindowEndsAt(state);
    if (now >= windowEndsAt) {
      state.status = 'not-finalized';
      commitState();
      handleNotFinalized();
      console.log('Crash recovery: finalization window had expired → not-finalized');
    } else {
      scheduleFinalizeWindowTimer();
      console.log('Crash recovery: finalization window timer re-established.');
    }
    return;
  }

  if (state.graceEndsAt && now >= new Date(state.graceEndsAt).getTime()) {
    state.status = 'failed-checkin';
    commitState();
    handleFailedCheckIn();
    console.log('Crash recovery: grace period had already expired → failed-checkin');
    return;
  }

  if (state.nextCheckInDueAt && now >= new Date(state.nextCheckInDueAt).getTime()) {
    state.status = 'check-in-due';
    commitState();
    console.log('Crash recovery: check-in was overdue, still in grace → check-in-due');
  }

  scheduleTimers();
  console.log('Crash recovery: timers re-established.');
}

// ─── Express middleware and routes ───────────────────────────────────

app.use(express.json());

app.use(express.static(path.join(__dirname, 'public')));
app.use('/worker', express.static(path.join(__dirname, 'worker')));
app.use('/sounds', express.static(path.join(__dirname, 'sounds')));

function requirePin(req, res, next) {
  const pin = req.body.pin;
  if (!pin || String(pin) !== String(PIN)) {
    return res.status(401).json({ error: 'Invalid PIN' });
  }
  next();
}

app.post('/api/auth', requirePin, function (req, res) {
  res.json({ ok: true });
});

app.get('/api/state', function (req, res) {
  res.json(state);
});

app.post('/api/start-job', requirePin, function (req, res) {
  if (state.status !== 'inactive') {
    return res.status(400).json({ error: 'A job is already active' });
  }
  const s = req.body.settings || {};
  startJob({
    intervalMinutes: Math.min(30, Math.max(1, Number(s.intervalMinutes) || 10)),
    graceMinutes: Math.min(10, Math.max(1, Number(s.graceMinutes) || 5)),
    finalizationMinutes: Math.min(60, Math.max(10, Number(s.finalizationMinutes) || 15))
  });
  res.json({ ok: true, state: state });
});

app.post('/api/check-in', requirePin, function (req, res) {
  const result = checkIn();
  if (result.ok) {
    res.json({ ok: true, state: state });
  } else {
    res.status(400).json({ error: result.reason });
  }
});

app.post('/api/panic', requirePin, function (req, res) {
  if (state.status === 'inactive' || state.status === 'finalizing') {
    return res.status(400).json({ error: 'No active job to panic on' });
  }
  triggerPanic();
  res.json({ ok: true, state: state });
});

app.post('/api/finish-job', requirePin, function (req, res) {
  if (markJobFinished()) {
    res.json({ ok: true, state: state });
  } else {
    res.status(400).json({ error: 'Cannot finish job right now (status: ' + state.status + ')' });
  }
});

app.post('/api/finalize', requirePin, function (req, res) {
  if (finalizeJob()) {
    res.json({ ok: true, state: state });
  } else {
    res.status(400).json({ error: 'Cannot finalize yet — countdown not complete' });
  }
});

app.post('/api/reset', requirePin, function (req, res) {
  resetToInactive();
  res.json({ ok: true, state: state });
});

// ─── WebSocket handling ──────────────────────────────────────────────

wss.on('connection', function (ws) {
  ws.isAlive = true;
  ws.on('pong', function () { ws.isAlive = true; });
  ws.on('error', function () {});   // ignore per-socket errors so they can't crash the server
  ws.send(JSON.stringify(state));
});

// Heartbeat: reap half-open sockets and re-broadcast state so browser clients
// (which can't observe protocol pongs) have traffic to watch and re-sync any
// missed update. Negligible cost, even when idle.
const HEARTBEAT_MS = 20000;
const heartbeat = setInterval(function () {
  wss.clients.forEach(function (client) {
    if (client.isAlive === false) { return client.terminate(); }
    client.isAlive = false;
    try { client.ping(); } catch {}
  });
  broadcast();
}, HEARTBEAT_MS);

wss.on('close', function () { clearInterval(heartbeat); });

// ─── Start server ────────────────────────────────────────────────────

resumeFromLoadedState();

server.listen(PORT, function () {
  console.log('Lone Worker server running on http://localhost:' + PORT);
  console.log('  Public status page: http://localhost:' + PORT + '/');
  console.log('  Worker panel:       http://localhost:' + PORT + '/worker');
  console.log('  Current state:      ' + state.status);
});
