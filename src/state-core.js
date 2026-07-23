// state-core.js — Pure state helpers for the Cloudflare Durable Object.
// Ported from state.js WITHOUT the Node fs/path persistence (the DO persists
// via ctx.storage instead). Kept in sync with the logic in state.js/server.js.

export const MS_PER_MINUTE = 60 * 1000;

export function createDefaultState() {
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

export function computeJobDeadlines(intervalMs, graceMs) {
  const now = Date.now();
  return {
    nextCheckInDueAt: new Date(now + intervalMs).toISOString(),
    graceEndsAt: new Date(now + intervalMs + graceMs).toISOString()
  };
}

export function computeFinalizeWindowEndsAt(state) {
  const finMs = state.settings.finalizationMinutes * MS_PER_MINUTE;
  const windowMs = state.settings.graceMinutes * 2 * MS_PER_MINUTE;
  return new Date(state.finalizingStartedAt).getTime() + finMs + windowMs;
}
