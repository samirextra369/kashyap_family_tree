# Free staging on Render: setup guide

This runs the API on Render's **free** plan so you can check the app on your phone. The service is defined in [`render.yaml`](../../render.yaml) at the repo root.

> **Fictional data only.** This is a test server and is not suitable for real families. Read [Limits](#limits) before you start.

## What you need

| Item | Where | Cost |
|---|---|---|
| Render account | render.com, sign in with GitHub | Free |
| Supabase Postgres | The existing project, or a new empty one for staging | Free |
| Upstash Redis | The existing database, or a new one for staging | Free |
| Resend API key and a verified sender address | The existing Resend account | Free tier |
| Private S3-compatible bucket | Backblaze B2 or Cloudflare R2 (Supabase Storage won't work: its S3 endpoint has a path the app rejects) | Free tier (check their current terms) |
| Uptime pinger | UptimeRobot (or similar) | Free |

Use a **separate, empty** Supabase database for staging. Don't point staging at the test database that the integration tests use. The API creates all tables itself on first start.

## Step 1: get the connection strings (you do this; don't share them)

1. **Supabase.** Open Project, then **Connect**, then **Session pooler**, and copy the URI. It uses port **5432** and a host like `aws-0-…pooler.supabase.com`.
   - Use the *session* pooler. The direct connection is IPv6-only, and Render can't reach it.
   - Don't use the *transaction* pooler (port 6543). Migrations and job locks need session mode.
   - Put your database password into the URI and add `?sslmode=require` if it isn't already there.
2. **Upstash.** Open the database and copy the `rediss://…` URL (TLS).
3. **Bucket.** Create a **private** bucket, for example `kashyap-staging-media`, and an application key limited to that bucket. Note:
   - the endpoint, which must be the bare host, for example `https://s3.<region>.backblazeb2.com` or `https://<account-id>.r2.cloudflarestorage.com`;
   - the bucket name;
   - the region (`us-west-004` style for B2, `auto` for R2);
   - the key ID and secret.

   The app won't start in production mode without this.
4. **Resend.** Have your API key and the sender address you verified (for example `Kashyap Bansawali <no-reply@your-domain>`).

## Step 2: create the service from the Blueprint

1. In Render, choose **New**, then **Blueprint**, then the repo `rahulgupta32/kashyap_family_tree`.
2. Pick the branch `feat/application-completion`. Render reads `render.yaml` and shows one service, `kashyap-api-staging` (free, Singapore).
3. Render asks for the values marked *sync: false*. Enter:

| Key | Value |
|---|---|
| `DATABASE_URL` | Supabase session-pooler URI from step 1 |
| `REDIS_URL` | Upstash `rediss://` URL |
| `RESEND_API_KEY` | Your Resend key |
| `EMAIL_SENDER` | Your verified sender |
| `MEDIA_S3_ENDPOINT` | Bucket endpoint (bare `https://host`, no path) |
| `MEDIA_S3_BUCKET` | Bucket name |
| `MEDIA_S3_REGION` | Bucket region (`auto` for R2) |
| `AWS_ACCESS_KEY_ID` | Bucket key ID |
| `AWS_SECRET_ACCESS_KEY` | Bucket key secret |
| `AUTH_EMAIL_PILOT_ALLOWLIST` | Comma-separated test mailboxes allowed to sign in, starting with yours |

Render generates `JWT_SECRET`, `EMAIL_OTP_HASH_KEY`, `ACCESS_INVITE_HASH_KEY`, `MEDIA_HMAC_SECRET` and `MFA_ENCRYPTION_KEY` for you. Don't change them later, or every sign-in, code and signed link becomes invalid.

4. Click **Apply**. The first build takes about 5–10 minutes. Auto-deploy is off, so later pushes don't deploy on their own. Use **Manual Deploy**, then **Deploy latest commit**, when you want to update.

## Step 3: check it started

1. In the Render **Logs**, wait for the migrations to finish and the server to start.
2. Open `https://<your-service>.onrender.com/health/ready` in a browser. It should return status 200 with the database and media storage both `up`. If it returns 503, the bucket settings are the usual cause.
3. Note the URL. The app and CI use it as `API_BASE_URL`.

## Step 4: keep it awake

Free services sleep after 15 minutes without traffic. While asleep, reminders and other timed jobs don't run, and the next request takes about a minute.

- In UptimeRobot, add an HTTP monitor for `https://<your-service>.onrender.com/health` every **10 minutes**.
- Running all month uses about 744 of the 750 free hours, so **keep only this one free service** in the Render workspace.

## Step 5: make yourself the first admin

1. Sign in once from the app (or with `POST /auth/email/request` and `POST /auth/email/verify`) using an allowlisted email. This creates your account.
2. In the Supabase **SQL editor** for the staging database, run the query below. Use your own email.

```sql
INSERT INTO user_roles (user_id, role, branch_id, granted_by)
SELECT user_id, 'SUPER_ADMIN', NULL, NULL
FROM account_email_identities WHERE email = lower('you@example.com');
```

3. Sign in again so your new role is in your token. Admin actions may ask you to set up MFA first.
4. From there, issue access invites to your other test accounts in the app. Invites are required (`AUTH_ACCESS_INVITES_ENFORCED=true`).

## Step 6: turn on BS dates (decision DL-20261212-001)

BS conversion is a runtime setting, not an environment variable. As the Super Admin:

1. `GET /admin/settings` and note the `version` of `calendar.bsConversionApproved`.
2. Send this request:

```
PATCH /admin/settings/calendar.bsConversionApproved
{"value": true, "version": <that version>, "reason": "D-04 owner decision 12 Dec 2026: initial release dataset"}
```

The change is audited. To turn it off, send the same request with `false`. Verified years then accept BS dates. Years 2062 and 2084–2090 stay blocked as provisional.

## Step 7: check on your phone

1. In GitHub, open **Actions**, then **Approved internal Android preview**, then **Run workflow** on `feat/application-completion`. First, in the repo settings, open **Environments**, then `internal-preview`, and set these variables: `KASHYAP_STAGING_API_URL` to your Render URL and `KASHYAP_PREVIEW_EMAIL_ONLY=true`. The workflow also needs the signing and approval variables it already lists (`KASHYAP_PREVIEW_APPROVED`, `KASHYAP_ANDROID_APPLICATION_ID`, `KASHYAP_PREVIEW_CERT_SHA256`).
2. Download the APK artifact, install it on an Android phone, and walk through these journeys:
   - sign in;
   - accept an invite;
   - open the tree;
   - create an event with a BS date;
   - RSVP;
   - chat (text);
   - post and comment;
   - receive a notification.
3. Write down which results came from the physical phone. Keep them separate from the CI emulator results.

## Limits

| Limit | Effect | When it matters |
|---|---|---|
| Sleeps without traffic | Mitigated by the pinger | A missed ping can delay a reminder |
| No virus scanner (ClamAV needs about 1–2 GB of memory) | Uploads are held back and never shown | Photos, chat attachments and evidence can't be tested here |
| 0.1 CPU and small memory | Slow under load | Don't load-test this |
| Push notifications | Off unless `PUSH_PROVIDER` and the Firebase keys are added | Add them when testing push |

**Before real families use the app:**
- Move to an always-on paid plan (Render Starter, about $7/month).
- Add a host for the virus scanner (ClamAV), as in `infra/staging/compose.yml`, and enable bucket versioning (`MEDIA_REQUIRE_BUCKET_VERSIONING=true`).
- Get owner approval for the cost.

## Rollback

- **To an earlier build:** in Render, open **Events**, pick an earlier deploy and choose **Rollback**. The data stays.
- **Schema:** migrations only move forward on deploy. The down migrations are tested, but run them by hand only after checking `docs/development-control/R0_RC1_BACKEND.md`.
- **To start fresh:** delete and recreate the staging Supabase database. Staging holds fictional data only.
