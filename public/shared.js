// shared.js — Shared utilities for Lone Worker frontend pages.

window.LW = {};

// ── Formatting helpers ──

LW.pad = function (n) { return n < 10 ? '0' + n : '' + n; };

LW.formatDuration = function (ms) {
  if (ms < 0) ms = 0;
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return LW.pad(h) + ':' + LW.pad(m) + ':' + LW.pad(s);
  return LW.pad(m) + ':' + LW.pad(s);
};

LW.formatTime = function (iso) {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

LW.formatTimeWithSeconds = function (iso) {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

// ── Derived timestamp helpers ──

LW.getCheckInWindowOpensAt = function (state) {
  if (!state.nextCheckInDueAt || !state.settings) return null;
  const windowMs = state.settings.graceMinutes * 60 * 1000 / 2;
  return new Date(state.nextCheckInDueAt).getTime() - windowMs;
};

LW.getFinalizeAvailableAt = function (state) {
  if (!state.finalizingStartedAt || !state.settings) return null;
  return new Date(state.finalizingStartedAt).getTime() + state.settings.finalizationMinutes * 60 * 1000;
};

LW.getFinalizeWindowEndsAt = function (state) {
  const available = LW.getFinalizeAvailableAt(state);
  if (!available) return null;
  return available + state.settings.graceMinutes * 2 * 60 * 1000;
};

// ── WebSocket connection with reconnect and sustained disconnection tracking ──

LW.createConnection = function (onState) {
  let ws = null;
  let reconnectDelay = 1000;
  const maxReconnectDelay = 15000;
  let reconnectTimer = null;
  let disconnectedSince = null;
  const FULLSCREEN_THRESHOLD_MS = 30000;

  let lastMessageAt = Date.now();
  let pollTimer = null;
  let pingTimer = null;
  const STALE_MS = 45000;         // force reconnect if the socket goes silent this long
  const POLL_INTERVAL_MS = 5000;  // GET /api/state cadence while disconnected

  // Create connection error UI elements dynamically
  const connBanner = document.createElement('div');
  connBanner.id = 'conn-banner';
  connBanner.className = 'conn-banner hidden';
  connBanner.innerHTML = '<span class="conn-icon">&#9888;</span> Error connecting to server \u2014 retrying\u2026';
  document.body.appendChild(connBanner);

  const connFullscreen = document.createElement('div');
  connFullscreen.id = 'conn-fullscreen';
  connFullscreen.className = 'conn-fullscreen hidden';
  connFullscreen.innerHTML =
    '<div class="conn-fullscreen-icon">&#9888;</div>' +
    '<div class="conn-fullscreen-title">CONNECTION LOST</div>' +
    '<div class="conn-fullscreen-msg">' +
    'Unable to reach the server for an extended period. ' +
    'The status displayed may be outdated. Attempting to reconnect\u2026' +
    '</div>';
  document.body.appendChild(connFullscreen);

  function updateConnectionError() {
    if (!disconnectedSince) {
      connBanner.classList.add('hidden');
      connFullscreen.classList.add('hidden');
      return;
    }
    const elapsed = Date.now() - disconnectedSince;
    if (elapsed >= FULLSCREEN_THRESHOLD_MS) {
      connBanner.classList.add('hidden');
      connFullscreen.classList.remove('hidden');
    } else {
      connBanner.classList.remove('hidden');
      connFullscreen.classList.add('hidden');
    }
  }

  // HTTP fallback: while the socket is down, poll the REST snapshot so the
  // display still self-heals (and still learns when a job starts).
  function pollState() {
    fetch('/api/state', { cache: 'no-store' })
      .then(function (res) { if (!res.ok) throw new Error('bad status'); return res.json(); })
      .then(function (state) { onState(state); })
      .catch(function () {});
  }
  function startPolling() {
    if (!pollTimer) pollTimer = setInterval(pollState, POLL_INTERVAL_MS);
  }
  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  // App-level keepalive: the server replies "pong" (Node ws heartbeat, or the
  // Cloudflare DO via setWebSocketAutoResponse), which keeps the liveness
  // watchdog fed during quiet jobs without extra server load or DO wakeups.
  function stopPing() { if (pingTimer) { clearInterval(pingTimer); pingTimer = null; } }
  function startPing() {
    stopPing();
    pingTimer = setInterval(function () {
      if (ws && ws.readyState === WebSocket.OPEN) { try { ws.send('ping'); } catch (e) {} }
    }, 25000);
  }

  function connect() {
    // Never stack sockets (e.g. a manual refresh racing the backoff timer).
    if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(protocol + '//' + location.host + '/api/ws');

    ws.onopen = function () {
      disconnectedSince = null;
      connBanner.classList.add('hidden');
      connFullscreen.classList.add('hidden');
      reconnectDelay = 1000;
      lastMessageAt = Date.now();
      stopPolling();
      startPing();
    };

    ws.onmessage = function (event) {
      lastMessageAt = Date.now();
      if (event.data === 'pong') return;
      try {
        onState(JSON.parse(event.data));
      } catch (e) {
        console.error('Bad state message:', e);
      }
    };

    ws.onclose = function () {
      if (!disconnectedSince) disconnectedSince = Date.now();
      stopPing();
      updateConnectionError();
      startPolling();
      // Reconnect with backoff + jitter to avoid a thundering herd on restart.
      const delay = Math.round(reconnectDelay * (0.8 + Math.random() * 0.4));
      reconnectDelay = Math.min(reconnectDelay * 1.5, maxReconnectDelay);
      reconnectTimer = setTimeout(function () { reconnectTimer = null; connect(); }, delay);
    };

    ws.onerror = function (e) {
      console.warn('WebSocket error', (e && e.message) || '');
    };
  }

  // Liveness watchdog: a half-open socket may never fire onclose, so if no
  // message (state or heartbeat) has arrived for a while, force a reconnect.
  setInterval(function () {
    if (ws && ws.readyState === WebSocket.OPEN && Date.now() - lastMessageAt > STALE_MS) {
      try { ws.close(); } catch (e) {}
    }
  }, 5000);

  // Recover immediately when the tab is refocused or connectivity returns.
  function refreshNow() {
    if (!disconnectedSince) return;
    pollState();
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    connect();
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') refreshNow();
  });
  window.addEventListener('online', refreshNow);

  return {
    connect: connect,
    checkDisconnection: updateConnectionError,
    isDisconnected: function () { return !!disconnectedSince; }
  };
};

// ── Common rendering helpers ──

LW.STATUS_CONFIG = {
  'inactive':       { text: 'OFFLINE',          led: 'off',   header: '',         cssClass: 'state-inactive' },
  'in-job':         { text: 'ACTIVE',            led: 'green',  header: 'active',  cssClass: 'state-in-job' },
  'check-in-due':   { text: 'CHECK-IN DUE',      led: 'amber',  header: 'warning', cssClass: 'state-check-in-due' },
  'failed-checkin': { text: 'CHECK-IN FAILED',   led: 'red',    header: 'danger',  cssClass: 'state-failed-checkin' },
  'panic':          { text: 'PANIC',             led: 'red',    header: 'danger',  cssClass: 'state-panic' },
  'not-finalized':  { text: 'NOT FINALIZED',     led: 'red',    header: 'danger',  cssClass: 'state-not-finalized' },
  'finalizing':     { text: 'FINALIZING',        led: 'amber',  header: 'warning', cssClass: 'state-finalizing' }
};

LW.getHeaderEls = function () {
  return {
    ledGreen:  document.getElementById('led-green'),
    ledAmber:  document.getElementById('led-amber'),
    ledRed:    document.getElementById('led-red'),
    headerLed: document.getElementById('header-led'),
    statusText: document.getElementById('status-text')
  };
};

LW.renderHeader = function (state, els) {
  const cfg = LW.STATUS_CONFIG[state.status];
  if (!cfg) return;

  els.ledGreen.classList.remove('on');
  els.ledAmber.classList.remove('on');
  els.ledRed.classList.remove('on');
  els.headerLed.className = 'header-led';

  if (cfg.led === 'green') els.ledGreen.classList.add('on');
  else if (cfg.led === 'amber') els.ledAmber.classList.add('on');
  else if (cfg.led === 'red') els.ledRed.classList.add('on');

  if (cfg.header) els.headerLed.classList.add(cfg.header);

  els.statusText.textContent = cfg.text;
  els.statusText.className = 'status-text ' + cfg.cssClass;
};

LW.clearPanels = function (panelIds) {
  for (let i = 0; i < panelIds.length; i++) {
    const el = document.getElementById(panelIds[i]);
    if (el) el.classList.add('hidden');
  }
};

LW.showPanel = function (panelId) {
  const el = document.getElementById(panelId);
  if (el) el.classList.remove('hidden');
};

// ── Countdown computation helpers ──

LW.computeElapsed = function (state) {
  const s = state.status;
  if (!state.jobStartedAt || s === 'inactive' || s === 'finalizing' || s === 'not-finalized') return null;
  return LW.formatDuration(Date.now() - new Date(state.jobStartedAt).getTime());
};

// Shared per-second tick prologue used by both pages: runs the connection-loss
// escalation, gates to states with a live countdown, and updates elapsed.
// Returns false when the caller should stop (no live countdown this tick).
LW.tickCommon = function (conn, state, elapsedEl) {
  if (conn.isDisconnected()) conn.checkDisconnection();
  const s = state.status;
  if (s !== 'in-job' && s !== 'check-in-due' && s !== 'finalizing') return false;
  elapsedEl.textContent = LW.computeElapsed(state) || '--:--:--';
  return true;
};

// Renders the next-check-in text/color (shared by both pages) and returns the
// computed countdown object (or null) so callers can layer page-specific UI.
LW.renderCheckInCountdown = function (state, nextCheckinEl) {
  const checkin = LW.computeCheckInCountdown(state);
  if (checkin) {
    nextCheckinEl.textContent = checkin.text;
    nextCheckinEl.style.color = checkin.color;
  } else {
    nextCheckinEl.textContent = '--:--';
    nextCheckinEl.style.color = '';
  }
  return checkin;
};

LW.computeCheckInCountdown = function (state) {
  if (!state.nextCheckInDueAt) return null;
  const s = state.status;
  if (s !== 'in-job' && s !== 'check-in-due') return null;

  const msLeft = new Date(state.nextCheckInDueAt).getTime() - Date.now();

  if (msLeft < 0 && s === 'check-in-due' && state.graceEndsAt) {
    const graceLeft = new Date(state.graceEndsAt).getTime() - Date.now();
    return {
      text: graceLeft > 0 ? '-' + LW.formatDuration(graceLeft) : 'OVERDUE',
      color: 'var(--red)'
    };
  } else if (msLeft > 0) {
    return {
      text: LW.formatDuration(msLeft),
      color: s === 'check-in-due' ? 'var(--amber)' : ''
    };
  } else {
    return {
      text: 'DUE NOW',
      color: 'var(--amber)'
    };
  }
};

LW.computeFinalizeCountdown = function (state) {
  if (state.status !== 'finalizing' || !state.finalizingStartedAt) return null;

  const availableAt = LW.getFinalizeAvailableAt(state);
  const finLeft = availableAt - Date.now();

  if (finLeft > 0) {
    return { text: LW.formatDuration(finLeft), ready: false };
  }

  const windowEndsAt = LW.getFinalizeWindowEndsAt(state);
  const windowLeft = windowEndsAt - Date.now();

  if (windowLeft > 0) {
    return { text: LW.formatDuration(windowLeft) + ' remaining', ready: true };
  }

  return { text: 'WINDOW EXPIRED', ready: false };
};
