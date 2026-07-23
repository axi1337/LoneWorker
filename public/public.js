// public.js — Public status page: render state, countdown timers, alarm.

(function () {
  'use strict';

  // ── DOM references ──

  const headerLed      = document.getElementById('header-led');
  const ledGreen       = document.getElementById('led-green');
  const ledAmber       = document.getElementById('led-amber');
  const ledRed         = document.getElementById('led-red');
  const statusText     = document.getElementById('status-text');
  const infoPanel      = document.getElementById('info-panel');
  const jobStartedEl   = document.getElementById('job-started');
  const elapsedEl      = document.getElementById('elapsed');
  const lastCheckinEl  = document.getElementById('last-checkin');
  const nextCheckinEl  = document.getElementById('next-checkin');
  const logPanel       = document.getElementById('log-panel');
  const logList        = document.getElementById('log-list');
  const logEmpty       = document.getElementById('log-empty');
  const finalizePanel  = document.getElementById('finalize-panel');
  const finalizeCount  = document.getElementById('finalize-countdown');
  const offlinePanel   = document.getElementById('offline-panel');
  const alarmOverlay   = document.getElementById('alarm-overlay');
  const alarmOverTitle = document.getElementById('alarm-overlay-title');
  const alarmOverMsg   = document.getElementById('alarm-overlay-msg');
  const alarmAck       = document.getElementById('alarm-ack');
  const alarmAudio     = document.getElementById('alarm-audio');
  const ackAudio       = document.getElementById('ack-audio');
  const soundNotice    = document.getElementById('sound-notice');

  let currentState = null;
  let alarmAcknowledged = false;
  let audioUnlocked = false;

  const PANEL_IDS = ['info-panel', 'log-panel', 'finalize-panel', 'offline-panel'];

  const headerEls = {
    ledGreen: ledGreen,
    ledAmber: ledAmber,
    ledRed: ledRed,
    headerLed: headerLed,
    statusText: statusText
  };

  // ── WebSocket connection (shared module) ──

  const conn = LW.createConnection(function (state) {
    var prev = currentState;
    currentState = state;
    render(state, prev);
  });

  // ── Render the full UI from a state object ──

  function isAlarmState(status) {
    return status === 'failed-checkin' || status === 'panic' || status === 'not-finalized';
  }

  function render(state, prevState) {
    var prevAlarm = prevState && isAlarmState(prevState.status);
    var nowAlarm = isAlarmState(state.status);

    if (nowAlarm && (!prevAlarm || (prevState && prevState.status !== state.status))) {
      alarmAcknowledged = false;
    }

    LW.renderHeader(state, headerEls);
    LW.clearPanels(PANEL_IDS);
    infoPanel.classList.remove('state-check-in-due');

    if (!nowAlarm) {
      hideAlarmOverlay();
    }

    switch (state.status) {
      case 'inactive':
        LW.showPanel('offline-panel');
        break;

      case 'in-job':
        LW.showPanel('info-panel');
        populateInfo(state);
        showCheckInLog(state);
        break;

      case 'check-in-due':
        LW.showPanel('info-panel');
        infoPanel.classList.add('state-check-in-due');
        populateInfo(state);
        showCheckInLog(state);
        break;

      case 'failed-checkin':
        showAlarmOverlay('MISSED CHECK-IN', 'Worker missed a scheduled check-in. Immediate attention may be required.');
        break;

      case 'panic':
        showAlarmOverlay('EMERGENCY ALERT', 'Worker has triggered the emergency panic button. Respond immediately.');
        break;

      case 'not-finalized':
        showAlarmOverlay('NOT FINALIZED', 'Worker did not finalize within the allowed window.');
        break;

      case 'finalizing':
        LW.showPanel('finalize-panel');
        showCheckInLog(state);
        break;
    }
  }

  function populateInfo(state) {
    if (state.jobStartedAt) {
      jobStartedEl.textContent = LW.formatTime(state.jobStartedAt);
    }
    if (state.lastCheckInAt) {
      lastCheckinEl.textContent = LW.formatTime(state.lastCheckInAt);
    }
  }

  function showCheckInLog(state) {
    logPanel.classList.remove('hidden');
    const log = state.checkInLog || [];

    if (log.length === 0) {
      logEmpty.classList.remove('hidden');
      logList.innerHTML = '';
      return;
    }

    logEmpty.classList.add('hidden');
    logList.innerHTML = '';
    for (let i = 0; i < log.length; i++) {
      const li = document.createElement('li');
      li.innerHTML = '<span class="log-index">#' + (i + 1) + '</span>' +
        '<span>' + LW.formatTimeWithSeconds(log[i]) + '</span>';
      logList.appendChild(li);
    }
    logList.scrollTop = logList.scrollHeight;
  }

  // ── Countdown tick — runs every second ──

  function tick() {
    if (!currentState) return;

    // Connection-loss escalation must keep running in every state.
    if (conn.isDisconnected()) conn.checkDisconnection();

    // Only these states have a live countdown; skip the per-second work otherwise.
    const s = currentState.status;
    if (s !== 'in-job' && s !== 'check-in-due' && s !== 'finalizing') return;

    // Elapsed time since job started
    elapsedEl.textContent = LW.computeElapsed(currentState) || '--:--:--';

    // Next check-in countdown
    const checkin = LW.computeCheckInCountdown(currentState);
    if (checkin) {
      nextCheckinEl.textContent = checkin.text;
      nextCheckinEl.style.color = checkin.color;
    } else {
      nextCheckinEl.textContent = '--:--';
      nextCheckinEl.style.color = '';
    }

    // Finalization countdown
    const fin = LW.computeFinalizeCountdown(currentState);
    if (fin) {
      finalizeCount.textContent = fin.text;
    }
  }

  // ── Alarm overlay ──

  function showAlarmOverlay(title, msg) {
    alarmOverTitle.textContent = title;
    alarmOverMsg.textContent = msg;
    alarmOverlay.classList.remove('hidden');

    if (alarmAcknowledged) {
      alarmAck.disabled = true;
      alarmAck.textContent = 'ACKNOWLEDGED';
    } else {
      alarmAck.disabled = false;
      alarmAck.textContent = 'ACKNOWLEDGE';
      playAlarm();
    }
  }

  function hideAlarmOverlay() {
    alarmOverlay.classList.add('hidden');
    stopAlarm();
  }

  function playAlarm() {
    try {
      alarmAudio.currentTime = 0;
      alarmAudio.play().catch(function () {
        showSoundNotice('⚠ SOUND BLOCKED — click anywhere to enable');
      });
    } catch (e) {
      showSoundNotice('⚠ SOUND BLOCKED — click anywhere to enable');
    }
  }

  function stopAlarm() {
    try {
      alarmAudio.pause();
      alarmAudio.currentTime = 0;
    } catch (e) { /* ignore */ }
  }

  alarmAck.addEventListener('click', function () {
    if (alarmAcknowledged) return;
    alarmAcknowledged = true;
    stopAlarm();
    alarmAck.disabled = true;
    alarmAck.textContent = 'ACKNOWLEDGED';
    try {
      ackAudio.currentTime = 0;
      ackAudio.play().catch(function () {});
    } catch (e) { /* ignore */ }
  });

  // ── Audio unlock (browsers block autoplay until a user gesture) ──
  // The public monitor is passive, so prime audio on first interaction and
  // show a visible notice until then — an alarm must never be silent.
  function showSoundNotice(text) {
    if (!soundNotice) return;
    soundNotice.textContent = text;
    soundNotice.classList.remove('hidden');
  }
  function hideSoundNotice() {
    if (soundNotice) soundNotice.classList.add('hidden');
  }
  function unlockAudio() {
    if (audioUnlocked) return;
    audioUnlocked = true;
    document.removeEventListener('click', unlockAudio);
    document.removeEventListener('keydown', unlockAudio);
    document.removeEventListener('touchstart', unlockAudio);
    hideSoundNotice();
    if (currentState && isAlarmState(currentState.status) && !alarmAcknowledged) {
      playAlarm();  // an alarm is already active — start it under this gesture
    } else {
      [alarmAudio, ackAudio].forEach(function (a) {
        try { a.play().then(function () { a.pause(); a.currentTime = 0; }).catch(function () {}); } catch (e) {}
      });
    }
  }
  document.addEventListener('click', unlockAudio);
  document.addEventListener('keydown', unlockAudio);
  document.addEventListener('touchstart', unlockAudio, { passive: true });
  showSoundNotice('🔊 Click anywhere to enable alarm sound');

  conn.connect();
  setInterval(tick, 1000);

})();
