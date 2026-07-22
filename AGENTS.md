# AGENTS.md — Lone Worker

A self-hosted Node.js safety monitoring system for lone workers.

## Quick commands

```bash
npm install          # Install dependencies
npm start            # Start server (http://localhost:3000)
npm run reset        # Clear state.json before intentional restarts
```

## Architecture

- **server.js** — Express app, WebSocket server, state machine, alert hooks
- **state.js** — State persistence (saves/loads state.json for crash recovery)
- **public/** — Public status page (no login, shows real-time job status)
- **worker/** — Worker control panel (PIN-protected, job controls)
- **sounds/** — Place alarm.mp3 here for audio alerts

## State machine

States: `inactive` → `in-job` → `check-in-due` → `failed-checkin` | `panic` → `finalizing` → `not-finalized` → `inactive`

State persists to `state.json` on every change. Server resumes active jobs on startup (crash recovery).

## Environment

Copy `.env.example` to `.env`:
- `WORKER_PIN` — PIN for worker panel (default: 1234)
- `PORT` — Server port (default: 3000)

## Alert hooks

Placeholder functions in `server.js` (lines 33-65):
- `handleFailedCheckIn()` — Called when grace period expires
- `handlePanicTriggered()` — Called when worker presses E-stop
- `handleNotFinalized()` — Called when finalization window expires

Each has TODO comments with integration suggestions (Discord, Twilio, email, etc.).

## Key behaviors

- Worker panel requires PIN authentication via `/api/auth`
- Check-in window opens at half the grace period before due time
- Finalization has a safety hold period (configurable, default 15 min)
- Alarm sounds via `<audio>` element on public page during `failed-checkin` and `panic` states
- WebSocket broadcasts state changes to all connected clients in real-time
