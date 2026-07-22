# Lone Worker

A self-hosted Node.js safety monitoring system for lone workers. A worker starts a "job" from a PIN-protected phone panel and must periodically check in. A public, no-login status page shows real-time job status to anyone watching. If the worker misses a check-in or presses the panic button, visual and audio alarms fire on the public page.

## Quick start

```bash
# 1. Install dependencies
npm install

# 2. Create your .env file from the example
cp .env.example .env
# Edit .env to set your own WORKER_PIN

# 3. Start the server
npm start
```

The server runs on `http://localhost:3000` by default (change `PORT` in `.env`).

- **Public status page:** `http://localhost:3000/`
- **Worker panel:** `http://localhost:3000/worker`

## Deployment

This is a **stateful, long-running server** — it holds WebSocket connections, runs in-process check-in timers, and writes `state.json`. Deploy it to a host that runs a persistent Node process (Render, Railway, Fly.io, or your own VPS), **not** a serverless platform like Vercel's free tier (which can't hold WebSockets or long-running timers and has a read-only filesystem).

- The server listens on `process.env.PORT` (falls back to `3000`). Managed hosts inject their own `PORT` — don't hardcode it.
- **HTTPS / port 443 is handled by the host.** Platforms terminate TLS on 443 at their edge and forward to your app on the internal `PORT`, so your public URL is automatically `https://…`. Don't try to bind port 443 in the app.
- Set `WORKER_PIN` as an environment variable on the host — don't ship the default `1234`.
- `state.json` is a local crash-recovery snapshot; on hosts with an ephemeral filesystem it resets on redeploy/restart, which simply starts the app in the `inactive` state.

## Alarm sound

Place your alarm audio file at `sounds/alarm.wav`. The public status page plays this on loop during `failed-checkin` and `panic` states. Any browser-compatible audio format works — just update the `<audio>` tag in `public/index.html` if you use a different filename or format.

## Resetting state

The server saves its current state to `state.json` on every change as a crash-recovery snapshot. On startup, it checks for this file and resumes if a job was active (this handles unplanned crashes).

**Before any intentional/manual restart**, run:

```bash
npm run reset
```

This deletes `state.json` so the server starts fresh in the `inactive` state. If you skip this step and restart the server while a job was active, it will resume that job (which is the correct behavior for crash recovery, but not what you want for a planned restart).

## Alert hooks

Two placeholder functions are ready for you to fill in with real notification logic:

- **`handleFailedCheckIn()`** — in `server.js` around line 30. Called when the grace period expires with no successful check-in.
- **`handlePanicTriggered()`** — in `server.js` around line 41. Called when the worker confirms the panic/E-stop button.

Each function has `// TODO:` comments suggesting integration points (Discord webhooks, Twilio SMS, email, etc.). They are intentionally separate so you can route different alert types to different channels.

## Job lifecycle

1. **Inactive** — no active job. Public page shows standby.
2. **In-job** — worker has started a job. Check-in countdown is running.
3. **Check-in due** — interval has passed, worker is in the grace window.
4. **Failed check-in** — grace period expired with no check-in. Alarm fires.
5. **Panic** — worker pressed the E-stop button. Alarm fires.
6. **Finalizing** — worker marked the job finished. Safety hold countdown runs. After it completes, the worker can finalize and the system resets.

## Project structure

```
server.js          Express app, WebSocket, state machine, alert hooks
state.js           State shape, defaults, file persistence
public/            Public status page (no login required)
  index.html
  style.css
  public.js
worker/            Worker control panel (PIN-protected)
  index.html
  style.css
  worker.js
sounds/            Place alarm.wav here
.env.example       Sample environment variables
```

## Dependencies

- `express` — HTTP server and static file serving
- `ws` — WebSocket server for real-time state broadcasts
- `dotenv` — loads `.env` file into `process.env`
