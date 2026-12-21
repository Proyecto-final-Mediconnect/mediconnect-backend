# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added
- `pnpm db:seed:presentacion` (ENG-283): synthetic data for the technical
  presentation. A new demo patient (alias of the team mailbox, so emails
  arrive), more than five upcoming appointments for Ana, three months of
  payments with commission and MercadoPago fee, a full and a partial refund,
  reviews, and an encrypted, sealed clinical record. Dry run by default; it only
  writes with `--apply` and `DEMO_SEED_HOST` matching the target database. It
  only replaces its own rows (deterministic ids), never changes prices, and its
  payments have no MercadoPago id so reconciliation ignores them.
- Linked MercadoPago account: on linking and on every token refresh the backend reads
  the account holder (`GET /users/me`) and stores their name and a masked email
  (`ju***@gmail.com`), returned as `holderName` and `holderEmail` so the professional
  can recognize which account they linked. A failed lookup never blocks linking.
  Unlinking clears them. Migration `20261216000000_titular_cuenta_mp`.
- AI draft of a clinical record entry from a study PDF the patient uploaded
  (off by default, `AI_STUDY_DRAFTS_ENABLED`). The professional asks for it,
  reviews the pseudonymized text before anything is sent, and compares, fixes
  and signs the result, which becomes an `ESTUDIO` entry marked as extracted
  from that document with AI and reviewed by them. Scanned PDFs (no text) and
  studies whose DNI or name don't match the patient are rejected. Values the
  model returns that aren't in the PDF verbatim are flagged. Text and drafts
  are encrypted with the patient's key, every step is audited, and the
  `purge-ai-data` job also discards unfinished drafts after 30 days.
- `ai-pipeline`: PDF text extraction with pdf.js (`unpdf`), study-specific
  pseudonymization patterns (protocol numbers, requesting physician,
  third-party licenses) and `eval:study-pdf`, which fails CI if an identifier
  from the fictitious test PDFs leaks.

### Fixed
- `seed-demo`: the cleanup no longer deletes appointments whose payment has a
  real MercadoPago id.
- Auth: `POST /auth/password/forgot` now takes at least 3 s to respond whether
  or not the account exists (including the 503 when Supabase is down), so
  response time no longer reveals which emails are registered (ENG-146).
- Payments: an approved payment now confirms the appointment even when the
  MercadoPago notification fails its signature check (seen with QR payments
  from the MercadoPago app). While the patient's payment screen checks the
  status, the backend searches MercadoPago for an approved payment of the
  appointment, at most every 10 s, and applies it like the webhook. Rejected
  notifications now log their topic and whether the payment is split.

## 2.0.0 - 2026-12-13

Covers everything merged since 1.0.0, including what was cut in the
`release/1.2.0` branch, which never got a section of its own.

### Added

#### Accounts, profiles and catalog
- Patient profile, professional public profile with photo, education and
  specialties taken from the catalog; license ID number and jurisdiction at
  signup (ENG-47, ENG-48, ENG-243, ENG-252)
- Password recovery, optional TOTP two-factor authentication, and recording of
  terms and consent acceptance (ENG-88, ENG-140, ENG-142)
- Public professional catalog with search and filters, and public profile
  (ENG-49, ENG-50)

#### Appointments
- Weekly schedule, availability, booking up to two months ahead, cancellation
  and rescheduling under the professional's cancellation policy, with platform
  limits (ENG-53 to ENG-55, ENG-66, ENG-67, ENG-203, ENG-205)
- Cancellation by the professional with full refund, blocking time that already
  has bookings, no-show and technical failure handling, and closing the
  appointment (ENG-189, ENG-204, ENG-206, ENG-237)
- Unpaid bookings are released after 15 minutes (ENG-101)
- Add to calendar: `.ics` download and attachment in the confirmation email
  (ENG-193)

#### Payments
- MercadoPago Checkout Pro, automatic and retried refunds, duplicate payment
  refunds and payment receipt (ENG-63, ENG-65, ENG-144, ENG-199)
- Platform commission, professional debts, MercadoPago account linking and
  payouts reports (ENG-209, ENG-210, ENG-212, ENG-213, ENG-251, ENG-256,
  ENG-258)
- Split payments, behind `PAYMENTS_SPLIT_ENABLED` (off by default) with a pilot
  list in `PAYMENTS_SPLIT_PILOT_PROFESSIONALS` (ENG-210)
- Daily reconciliation against MercadoPago and notices about the linked account
  and the split activation (ENG-254, ENG-255, ENG-257, ENG-259)
- Chargebacks: a `charged_back` payment becomes `CONTRACARGO`, closes its open
  refunds and the debts they generated, shows in earnings and revenue with net 0
  and a `contracargos` total, and notifies admins and the professional (ENG-260)
- Refunds MercadoPago could not return are listed for admins to pay back by
  transfer, after checking MercadoPago so nothing is returned twice; the patient
  is told and notified. A professional cannot unlink or switch their MercadoPago
  account while they have upcoming split-paid appointments (ENG-261)

#### Video consultation
- Daily private rooms for paid appointments, a camera and microphone test room,
  and the patient's vital data during the call (ENG-51, ENG-56, ENG-147,
  ENG-188, ENG-191)
- Recording consent before joining and audio upload from each participant's own
  microphone, encrypted per patient. Revoking the consent deletes what was
  uploaded. Behind `CONSULTATION_RECORDING_ENABLED` (off by default) and requires
  `DATA_ENCRYPTION_KEYS` (ENG-125)

#### Clinical record
- Append-only entries chained by hash, corrections, patient-provided documents,
  IPS health summary, access history and PDF download log (ENG-57 to ENG-60,
  ENG-100, ENG-164, ENG-165, ENG-231, ENG-246)
- Weekly integrity check of the hash chain with an external anchor (ENG-85,
  ENG-123)

#### MediPass
- Rotating code, emergency view and printable card, consent over what a viewer
  sees, open access revocation, access history and notice to the patient
  (ENG-72 to ENG-76, ENG-103, ENG-104, ENG-134, ENG-149, ENG-176, ENG-177)

#### Chat, notifications and reviews
- Patient-professional chat over Supabase Realtime with attachments, typing and
  read receipts (ENG-70, ENG-102, ENG-184)
- In-app notifications, push for new messages, and appointment emails. Emails
  are only sent when `RESEND_API_KEY` and `EMAIL_FROM` are configured (ENG-68,
  ENG-69, ENG-71, ENG-208)
- In-app notifications in real time over Supabase Realtime (the event carries no
  content) and "mark all as read" (ENG-264)
- Reviews, published on creation, with professional replies and an offensive
  language filter (ENG-80 to ENG-82, ENG-106, ENG-107, ENG-190)

#### Reports and administration
- Patient and professional reports with CSV and Excel export (ENG-194,
  ENG-196 to ENG-198)
- Administrator role: license validation, professional suspension, platform
  metrics and revenue (ENG-192, ENG-195, ENG-240, ENG-241, ENG-251)
- REFEPS lookup at professional signup and in the license review queue, and a
  weekly recheck of validated licenses that flags differences for review. It
  never validates, rejects or suspends on its own, and requires `SISA_USER` and
  `SISA_PASSWORD` (ENG-244, ENG-245)

#### AI consultation summaries
- Queue, pipeline on GitHub Actions (transcription, pseudonymization and
  summary) and review by the professional: accept with edits into the clinical
  record, discard or retry. Audio is purged after 72 hours and transcripts after
  30 days. It only runs on consultations recorded with consent (ENG-125), so
  nothing is produced while recording is off (ENG-214, ENG-215)

#### Platform
- Scheduled jobs (pg_cron, with GitHub Actions as backup) with a run log, and
  `/health` checks the database (ENG-228)
- Sentry error monitoring and business rules served to web and mobile
  (ENG-97, ENG-229)
- Expo Push receipts are checked and unregistered device tokens are deleted
  (ENG-249)

#### Authentication foundations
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

### Changed
- Production does not boot when critical configuration is missing (ENG-230)
- Session cookies use `SameSite=None` in production so the session survives
  across the web and API origins
- Supabase client types are generated from the database schema (ENG-248)

### Security
- Prevent privilege escalation at signup: `handle_new_user` now clamps the role
  from client-controlled `raw_user_meta_data` to non-privileged roles
  (PACIENTE / PROFESIONAL); MODERADOR can only be assigned by service_role (ENG-37)
- FORCE ROW LEVEL SECURITY on profiles/patients/professionals, mirrored in the
  Supabase migrations. It does not protect the backend's own queries, because
  the backend connects with a role that bypasses RLS: authorization is enforced
  in application code (ENG-37)
- SQL script for a least-privilege runtime role that owns no tables and cannot
  alter or delete the append-only logs. It still has `BYPASSRLS` and has to be
  applied by hand (ENG-138)
- New clinical record entries, patient documents and chat attachments are
  encrypted with a per-patient key when `DATA_ENCRYPTION_KEYS` is set (ENG-216).
  Clinical record entries stored before that can be encrypted in place with a
  script that keeps the hash chain and audits each entry; it is run by hand
  (ENG-263)
- Whoever opens a MediPass record is identified: a name is required and the
  license number, if sent, is validated for format. Professionals with a
  validated license can enter with their account and are marked as verified, and
  each access is written to the audit log (ENG-139)
- Append-only audit and MediPass access logs with server-side timestamps
  (ENG-87, ENG-145)
- Personal data rights under Argentine Law 25,326: access/export, preferences
  and account deletion (ENG-86)
- Helmet headers, dependency audit and secret scanning in CI, rejection of PDFs
  with active content and audit of file downloads (ENG-166, ENG-217)
- Global rate limit of 60 requests/minute, stricter on login, refresh and other
  sensitive routes, keyed on the real client IP (`CF-Connecting-IP`)
  (ENG-44, ENG-84)
- Rate limit `POST /auth/refresh` to 5 requests/minute per IP, as a stopgap
  while Supabase's refresh-token reuse-detection is confirmed non-functional on
  this project (see `docs/security/refresh-token-reuse-risk-plan.md`)
- `POST /auth/refresh` now maps Supabase infra failures (network / 5xx) to 503
  without clearing the session cookies, so a transient Supabase outage no longer
  logs the user out; only a genuinely invalid/reused token (400) clears cookies
- `RequestLoggerMiddleware` logs the request path without its query string, so a
  future secret-in-query route (e.g. an OAuth `?code=`) can't leak into logs
- Strip a trailing slash from `SUPABASE_URL` when building the JWKS issuer, so a
  `https://…/` value doesn't produce a `//auth/v1` issuer that fails JWT checks

## 1.0.0 - 2026-07-06

### Added
- Patient registration and login with email verification (ENG-42)
- Professional registration with license number pending manual validation (ENG-43)
- Docker Compose setup with PostgreSQL 15 for local integration tests (ENG-39)
- GitHub Actions workflow running integration tests against a service container (ENG-39)
- Automatic Prisma schema sync before each integration suite (ENG-39)

### Changed
- Prisma client generator switched to prisma-client-js for CommonJS compatibility (ENG-39)