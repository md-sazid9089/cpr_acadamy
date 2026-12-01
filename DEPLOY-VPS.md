# VPS deployment

The production VPS uses Coolify to deploy `compose.yaml`: an Nginx frontend,
the Next.js API with its embedded background worker, and PostgreSQL 17.
Nginx serves the React SPA and forwards `/api` to the API on the same origin.

## Automatic deployment

Push to `main`. The **VPS Deployment** GitHub Actions workflow runs both test
suites, production dependency audits and builds. When all checks pass, it uses
a dedicated SSH key to deploy that exact commit through Coolify and waits for
the public API readiness response, including a healthy worker.

The repository has an encrypted `VPS_DEPLOY_SSH_KEY` Actions secret and public
`VPS_HOST` / `VPS_KNOWN_HOSTS` variables. The corresponding server key is limited
to `/usr/local/sbin/cpr-website-deploy`; it cannot open a shell or forward ports.
Coolify uses a separate read-only GitHub deploy key to clone this repository.
The Coolify API token stays on the VPS and is scoped to this application.

Pull requests run checks without deployment credentials. Deployment jobs are
serialized so one deployment cannot replace another deployment's selected SHA.
Manual redeploys in Coolify reuse the selected commit; a new successful Actions
run updates the selection to its tested SHA.

## Configuration and data

Set runtime secrets in the Coolify application's environment settings. Never
commit `.env` files. The main required values are `POSTGRES_PASSWORD`,
`TOKEN_SECRET`, `ADMIN_GATE_KEY` and `CORS_ORIGINS`. Messaging providers use the
variables documented in `backend/.env.example`. `VITE_*` values are public build
arguments; changing them requires a rebuild.

PostgreSQL data and local uploads use persistent named volumes. Do not remove
these volumes during a redeploy. API startup applies pending migrations before
accepting traffic. The API health check requires the background worker to be
healthy, and the frontend starts after the API is healthy.

The administrator signs in through `/staff-access`, enters the staff access key,
then signs in with the configured mobile number and password. Initial production
credentials are stored privately on the owner's PC, outside Git tracking.

For a custom domain, point its DNS to the VPS and add its HTTPS domain to the
Coolify frontend service. The frontend container listens on port **8080**.
Include every frontend origin in `CORS_ORIGINS`. Website HTTPS is terminated by
Coolify's reverse proxy. Keep the API, database and admin panel ports private.

## Verification and recovery

- `/healthz`: frontend health.
- `/api/health`: API health and the client IP seen by rate limiting.
- `/api/ready`: database/schema readiness and `worker: "ok"`.
- GitHub Actions: test/build/audit/deployment result.
- Coolify: deployment logs, container state and selected commit.

Keep off-server backups of PostgreSQL, uploaded files and Coolify configuration.
Before an incompatible schema change, take a database backup and plan a matching
restore. Rolling code back does not undo applied migrations. OS security updates
are automatic, but kernel updates need planned reboots and Docker/Coolify updates
still need maintenance.
