# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Security
- Prevent privilege escalation at signup: `handle_new_user` now clamps the role
  from client-controlled `raw_user_meta_data` to non-privileged roles
  (PACIENTE / PROFESIONAL); MODERADOR can only be assigned by service_role (ENG-37)
- FORCE ROW LEVEL SECURITY on profiles/patients/professionals as defense in depth,
  mirrored in the Supabase migrations (ENG-37)
- Rate limit `POST /auth/refresh` to 5 requests/minute per IP
  (`@nestjs/throttler`), as a stopgap while Supabase's refresh-token
  reuse-detection is confirmed non-functional on this project (see
  `docs/security/refresh-token-reuse-risk-plan.md`)
- Enable `trust proxy` so `ThrottlerGuard` keys the rate limit on the real
  client IP behind a reverse proxy, instead of collapsing every user onto the
  proxy IP (which would neutralize the per-IP limit and self-DoS the app)
- `POST /auth/refresh` now maps Supabase infra failures (network / 5xx) to 503
  without clearing the session cookies, so a transient Supabase outage no longer
  logs the user out; only a genuinely invalid/reused token (400) clears cookies
- `RequestLoggerMiddleware` logs the request path without its query string, so a
  future secret-in-query route (e.g. an OAuth `?code=`) can't leak into logs
- Strip a trailing slash from `SUPABASE_URL` when building the JWKS issuer, so a
  `https://…/` value doesn't produce a `//auth/v1` issuer that fails JWT checks

### Added
- Chargebacks: when MercadoPago reports a payment as `charged_back`, the payment becomes
  `CONTRACARGO` (with `charged_back_at`), every admin gets a `CONTRACARGO_ADMIN` notice and the
  professional a `CONTRACARGO` one. Earnings, admin earnings and their Excel exports show it
  with net 0 and a new `contracargos` total, and reconciliation treats `charged_back` as
  matching `CONTRACARGO` (ENG-260). The chargeback also closes the payment's open refunds
  (`PENDIENTE` ones become `RECHAZADO`; none is retried or paid back by hand), cancels the
  professional debts they generated, and the admin notice says how many there were.
  `chargedBack` is what was still collected (amount minus refunded), and the professional
  notice no longer says MercadoPago holds the money on `CENTRALIZADO` payments
- Manual refunds list for admins: `GET /admin/manual-refunds` lists the rejected
  refunds that still have to be paid back to the patient outside MercadoPago, and
  `POST /admin/manual-refunds/:id/returned` records who paid them back and how. The list includes the patient's email and
  phone, and the patient sees the refund as done once it is recorded (ENG-261).
  Only refunds whose payment is still `APROBADO` (or of a duplicate payment) are listed;
  each row carries `mercadopagoRefundId` when MercadoPago already had the refund, and
  marking checks MercadoPago first: it answers 409 if the refund is still in process,
  was approved late (then it is synced to `PROCESADO` and its debt is cancelled) or the
  payment is no longer `approved` there. The patient gets a notice when it is marked,
  and the rejected-refund notices now say the money is sent back by transfer
- A professional can no longer unlink or switch their MercadoPago account while they
  have upcoming split-paid appointments, because those refunds need that account (ENG-261)
- In-app notifications in real time (ENG-264): `notifications` joins the
  `supabase_realtime` publication, with a column-level `select` grant (no
  `type`, `payload` or `appointment_id`) and an RLS policy that only lets a user
  read their own `IN_APP` rows. The event is just a signal: the client refetches
  `GET /notifications/me`.
- `POST /notifications/me/read-all` marks every unread in-app notification of
  the user as read and returns how many it marked (ENG-264).
- `POST /auth/mobile/login` and `POST /auth/mobile/refresh` for the mobile app
  (ENG-114): same `AuthService` flow as the web routes, but the tokens travel in
  the body (so the app can keep them in `expo-secure-store` and send them as
  `Authorization: Bearer`) and no cookies are read or set. Same 5/min rate
  limit, same generic 401 and 503 semantics, and `Cache-Control: no-store`. The
  web routes are unchanged. See `docs/security/mobile-session.md`
- `GET /me`: protected endpoint (`JwtAuthGuard`) returning the authenticated
  user's public profile (`id`, `email`, `role`, `firstName`, `lastName`), read
  from the `profiles` table via Prisma using the token's `sub` — never from the
  JWT's `user_metadata`, closing the privilege-escalation surface. Returns 401
  without/expired/invalid token, and 404 when the JWT is valid but no profile
  exists. Accepts the token from the `Authorization` header or the
  `sb-access-token` cookie (ENG-94)
- `PrismaModule`/`PrismaService`: global provider wrapping the generated Prisma
  client with connect/disconnect lifecycle, the first use of Prisma from the
  Nest app (ENG-94)
- RLS verification script now checks the signup role clamp and asserts the exact
  RLS/trigger error on negative cases to avoid false positives (ENG-37)
- `JwtAuthGuard`: verifies Supabase JWTs locally against the project's JWKS
  (ES256 allowlisted, `authenticated` audience, issuer and expiration all
  checked, no shared secret), reading the token from the `Authorization`
  header or the `sb-access-token` cookie, rejecting tokens without a `sub`,
  and attaches the authenticated user to the request. JWKS infra failures
  (timeout/network) surface as 503 instead of being mistaken for an invalid
  token (401) (ENG-92)
- Environment variable validation on startup (`DATABASE_URL`, `SUPABASE_URL`,
  `SUPABASE_ANON_KEY`) so misconfiguration fails fast with a clear error (ENG-92)
- `POST /auth/logout` (clears the session cookies) so the frontend has a
  concrete way to end a session. (ENG-92 also shipped a stub `GET /auth/me` to
  exercise the guard; ENG-94 supersedes it with the real `GET /me` backed by the
  `profiles` table.)
- `RequestLoggerMiddleware`: logs method, path, status code, duration and the
  authenticated user id (never body/headers/cookies/tokens) for every request
  except `GET /health` (ENG-92)
- `POST /auth/refresh`: exchanges the `sb-refresh-token` cookie for a new
  access/refresh token pair via Supabase, re-setting both cookies. Invalid,
  expired or reused refresh tokens clear the session cookies and respond
  401; a Supabase rate limit responds 503 without touching the cookies
  (ENG-92)

## 1.0.0 - 2026-07-06

### Added
- Patient registration and login with email verification (ENG-42)
- Professional registration with license number pending manual validation (ENG-43)
- Docker Compose setup with PostgreSQL 15 for local integration tests (ENG-39)
- GitHub Actions workflow running integration tests against a service container (ENG-39)
- Automatic Prisma schema sync before each integration suite (ENG-39)

### Changed
- Prisma client generator switched to prisma-client-js for CommonJS compatibility (ENG-39)