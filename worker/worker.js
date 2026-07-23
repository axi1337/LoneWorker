// worker.js — Worker panel: PIN auth, job controls, panic button, check-in.

(function () {
  'use strict';

  // ── DOM references ──

  const pinScreen      = document.getElementById('pin-screen');
  const pinForm        = document.getElementById('pin-form');
  const pinInput       = document.getElementById('pin-input');
  const pinError       = document.getElementById('pin-error');
  const controlPanel   = document.getElementById('control-panel');
  const headerLed      = document.getElementById('header-led');
  const ledGreen       = document.getElementById('led-green');
  const ledAmber       = document.getElementById('led-amber');
  const ledRed         = document.getElementById('led-red');
  const statusText     = document.getElementById('status-text');
  const infoPanel      = document.getElementById('info-panel');
  const elapsedEl      = document.getElementById('elapsed');
  const nextCheckinEl  = document.getElementById('next-checkin');
  const lastCheckinEl  = document.getElementById('last-checkin');
  const startPanel     = document.getElementById('start-panel');
  const startForm      = document.getElementById('start-form');
  const controlsPanel  = document.getElementById('controls-panel');
  const btnCheckin     = document.getElementById('btn-checkin');
  const checkinStatus  = document.getElementById('checkin-status');
  const btnFinish      = document.getElementById('btn-finish');
  const finalizeCtrl   = document.getElementById('finalize-ctrl-panel');
  const finalizeCount  = document.getElementById('finalize-countdown');
  const btnFinalize    = document.getElementById('btn-finalize');
  const alarmCtrl      = document.getElementById('alarm-ctrl-panel');
  const alarmMessage   = document.getElementById('alarm-message');
  const btnReset       = document.getElementById('btn-reset');
  const panicSection   = document.getElementById('panic-section');
  const btnPanic       = document.getElementById('btn-panic');
  const panicFill      = document.getElementById('panic-fill');
  const panicLabel     = document.getElementById('panic-label');
  // ── State ──

  let workerPin = null;
  let currentState = null;
  let panicTimer = null;
  let panicCountdownInterval = null;

  const PANEL_IDS = ['info-panel', 'start-panel', 'controls-panel', 'finalize-ctrl-panel', 'alarm-ctrl-panel', 'panic-section'];

  const headerEls = {
    ledGreen: ledGreen,
    ledAmber: ledAmber,
    ledRed: ledRed,
    headerLed: headerLed,
    statusText: statusText
  };

  // ── WebSocket connection (shared module, deferred until after PIN auth) ──

  const conn = LW.createConnection(function (state) {
    currentState = state;
    render(state);
  });

  // ── PIN authentication ──

  pinForm.addEventListener('submit', function (e) {
    e.preventDefault();
    const pin = pinInput.value.trim();
    if (!pin) return;

    fetch('/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: pin })
    })
    .then(function (res) {
      if (res.status === 401) throw new Error('pin');
      if (!res.ok) throw new Error('server');
      return res.json();
    })
    .then(function () {
      workerPin = pin;
      pinScreen.classList.add('hidden');
      controlPanel.classList.remove('hidden');
      conn.connect();
    })
    .catch(function (err) {
      pinError.textContent = (err && err.message === 'pin')
        ? 'Invalid PIN. Try again.'
        : 'Can’t reach the server. Try again.';
      pinError.classList.remove('hidden');
      pinInput.value = '';
      pinInput.focus();
    });
  });

  // ── Render UI from state ──

  function render(state) {
    LW.renderHeader(state, headerEls);
    LW.clearPanels(PANEL_IDS);

    switch (state.status) {
      case 'inactive':
        LW.showPanel('start-panel');
        break;

      case 'in-job':
      case 'check-in-due':
        showActiveJobUI(state);
        break;

      case 'failed-checkin':
        LW.showPanel('info-panel');
        populateInfo(state);
        LW.showPanel('alarm-ctrl-panel');
        alarmMessage.textContent = 'MISSED CHECK-IN';
        break;

      case 'panic':
        LW.showPanel('info-panel');
        populateInfo(state);
        LW.showPanel('alarm-ctrl-panel');
        alarmMessage.textContent = 'EMERGENCY ALERT ACTIVE';
        break;

      case 'not-finalized':
        LW.showPanel('alarm-ctrl-panel');
        alarmMessage.textContent = 'FINALIZATION WINDOW EXPIRED';
        break;

      case 'finalizing':
        LW.showPanel('finalize-ctrl-panel');
        break;
    }
  }

  function showActiveJobUI(state) {
    LW.showPanel('info-panel');
    LW.showPanel('controls-panel');
    LW.showPanel('panic-section');
    populateInfo(state);
  }

  function populateInfo(state) {
    if (state.lastCheckInAt) {
      lastCheckinEl.textContent = LW.formatTime(state.lastCheckInAt);
    }
  }

  // ── Check-in window ──

  function isCheckInWindowOpen() {
    if (!currentState) return false;
    const s = currentState.status;
    if (s !== 'in-job' && s !== 'check-in-due') return false;
    const windowOpensAt = LW.getCheckInWindowOpensAt(currentState);

    return Date.now() >= windowOpensAt;
  }

  // ── Countdown tick ──

  function tick() {
    if (!currentState) return;

    // Connection-loss escalation must keep running in every state.
    if (conn.isDisconnected()) conn.checkDisconnection();

    // Only these states have a live countdown; skip the per-second work otherwise.
    const s = currentState.status;
    if (s !== 'in-job' && s !== 'check-in-due' && s !== 'finalizing') return;

    // Elapsed
    elapsedEl.textContent = LW.computeElapsed(currentState) || '--:--:--';

    // Next check-in countdown + check-in button state
    const checkin = LW.computeCheckInCountdown(currentState);
    if (checkin) {
      nextCheckinEl.textContent = checkin.text;
      nextCheckinEl.style.color = checkin.color;

      const windowOpen = isCheckInWindowOpen();
      btnCheckin.disabled = !windowOpen;
      if (!windowOpen) {
        const windowOpensAt = LW.getCheckInWindowOpensAt(currentState);
        if (windowOpensAt) {
          btnCheckin.textContent = 'WINDOW OPENS IN ' + LW.formatDuration(windowOpensAt - Date.now());
        }
      } else {
        btnCheckin.textContent = '\u2713 CHECK IN';
      }
    } else {
      nextCheckinEl.textContent = '--:--';
      nextCheckinEl.style.color = '';
    }

    // Finalization countdown
    const fin = LW.computeFinalizeCountdown(currentState);
    if (fin) {
      finalizeCount.textContent = fin.text;
      btnFinalize.disabled = !fin.ready;
    }
  }

  setInterval(tick, 1000);

  // ── API helper ──

  function apiPost(endpoint, extraBody) {
    const body = Object.assign({ pin: workerPin }, extraBody || {});
    return fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (res) {
      if (!res.ok) {
        return res.json().then(function (data) {
          throw new Error(data.error || 'Request failed');
        });
      }
      return res.json();
    });
  }

  // ── Start job ──

  startForm.addEventListener('submit', function (e) {
    e.preventDefault();
    const settings = {
      intervalMinutes: Number(document.getElementById('interval').value) || 10,
      graceMinutes: Number(document.getElementById('grace').value) || 5,
      finalizationMinutes: Number(document.getElementById('finalization').value) || 15
    };
    apiPost('/api/start-job', { settings: settings })
      .catch(function (err) { alert('Failed to start job: ' + err.message); });
  });

  // ── Check-in ──

  btnCheckin.addEventListener('click', function () {
    if (!isCheckInWindowOpen()) return;
    showCheckinStatus('Sending check-in...', 'sending');

    apiPost('/api/check-in')
      .then(function () {
        showCheckinStatus('Checked in!', 'success');
        setTimeout(hideCheckinStatus, 2000);
      })
      .catch(function (err) {
        showCheckinStatus(err.message || 'Check-in failed', 'error');
        setTimeout(hideCheckinStatus, 3000);
      });
  });

  function showCheckinStatus(msg, type) {
    checkinStatus.textContent = msg;
    checkinStatus.className = 'checkin-status ' + type;
    checkinStatus.classList.remove('hidden');
  }

  function hideCheckinStatus() {
    checkinStatus.classList.add('hidden');
  }

  // ── Mark job finished ──

  btnFinish.addEventListener('click', function () {
    apiPost('/api/finish-job')
      .catch(function (err) { alert('Failed to finish job: ' + err.message); });
  });

  // ── Finalize ──

  btnFinalize.addEventListener('click', function () {
    apiPost('/api/finalize')
      .catch(function (err) { alert('Failed to finalize: ' + err.message); });
  });

  // ── Reset from alarm state ──

  btnReset.addEventListener('click', function () {
    if (confirm('Reset the system to inactive? This clears the current alarm.')) {
      apiPost('/api/reset')
        .catch(function (err) { alert('Failed to reset: ' + err.message); });
    }
  });

  // ── Panic button — press and hold for 3 seconds (pointer events) ──

  function startPanicHold(e) {
    e.preventDefault();
    panicFill.classList.add('filling');
    btnPanic.classList.add('panic-active');

    let secondsLeft = 3;
    panicLabel.textContent = secondsLeft + '...';
    panicCountdownInterval = setInterval(function () {
      secondsLeft -= 1;
      if (secondsLeft > 0) {
        panicLabel.textContent = secondsLeft + '...';
      }
    }, 1000);

    panicTimer = setTimeout(function () {
      clearInterval(panicCountdownInterval);
      panicCountdownInterval = null;
      panicFill.classList.remove('filling');
      panicFill.style.width = '100%';
      panicLabel.textContent = 'SENDING...';
      apiPost('/api/panic')
        .catch(function (err) {
          resetPanicButton();
          panicLabel.textContent = '⚠ FAILED — HOLD TO RETRY';
          alert('Failed to send panic: ' + err.message);
        });
    }, 3000);
  }

  function resetPanicButton() {
    panicFill.classList.remove('filling');
    panicFill.style.width = '0';
    btnPanic.classList.remove('panic-active');
    panicLabel.innerHTML = '&#9888; HOLD FOR E-STOP';
  }

  function cancelPanicHold(e) {
    e.preventDefault();
    if (panicTimer) {
      clearTimeout(panicTimer);
      panicTimer = null;
    }
    if (panicCountdownInterval) {
      clearInterval(panicCountdownInterval);
      panicCountdownInterval = null;
    }
    resetPanicButton();
  }

  btnPanic.addEventListener('pointerdown', startPanicHold);
  btnPanic.addEventListener('pointerup', cancelPanicHold);
  btnPanic.addEventListener('pointercancel', cancelPanicHold);
  btnPanic.addEventListener('pointerleave', cancelPanicHold);

})();
