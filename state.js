// state.js — State shape, persistence, and defaults for Lone Worker.
// The server keeps ONE state object in memory. This module handles
// saving/loading it to disk for crash recovery.

const fs = require('fs');
const path = require('path');

const STATE_FILE = path.join(__dirname, 'state.json');
const MS_PER_MINUTE = 60 * 1000;

function createDefaultState() {
  return {
    status: 'inactive',
    jobStartedAt: null,
    lastCheckInAt: null,
    nextCheckInDueAt: null,
    graceEndsAt: null,
    finalizingStartedAt: null,
    checkInLog: [],
    settings: {
      intervalMinutes: 10,
      graceMinutes: 5,
      finalizationMinutes: 15
    }
  };
}

function saveState(state) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.error('Failed to save state to disk:', err.message);
  }
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = fs.readFileSync(STATE_FILE, 'utf8');
      if (raw.trim()) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.status) {
          console.log(`Loaded saved state from disk (status: ${parsed.status})`);
          return parsed;
        }
      }
    }
  } catch (err) {
    console.error('State file unreadable/corrupted, starting fresh:', err.message);
  }
  return createDefaultState();
}

function computeJobDeadlines(intervalMs, graceMs) {
  const now = Date.now();
  return {
    nextCheckInDueAt: new Date(now + intervalMs).toISOString(),
    graceEndsAt: new Date(now + intervalMs + graceMs).toISOString()
  };
}

function computeFinalizeWindowEndsAt(state) {
  const finMs = state.settings.finalizationMinutes * MS_PER_MINUTE;
  const windowMs = state.settings.graceMinutes * 2 * MS_PER_MINUTE;
  return new Date(state.finalizingStartedAt).getTime() + finMs + windowMs;
}

module.exports = { createDefaultState, saveState, loadState, computeJobDeadlines, computeFinalizeWindowEndsAt };
