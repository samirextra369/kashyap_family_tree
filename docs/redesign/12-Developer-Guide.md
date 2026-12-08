# 12 · Developer guide

## 1. Repository layout (as of HEAD `393a7ff`)

```
apps/mobile/              Flutter app (screens in lib/screens, feature permits in lib/services/review_features.dart)
apps/admin/               Next.js admin portal
services/api/             NestJS 11 (Express adapter), raw pg repositories, ws; 17 modules in src/modules/*
  src/database/           MigrationService (runs migrations on API start), repositories
  test/                   *.spec.ts (unit) and *.integration.spec.ts (Postgres)
packages/contracts/       Shared TS DTOs (e.g. GenealogyImportPayload)
packages/localization/    Strings and the BS calendar table (src/calendar.ts, BS 2000–2090)
packages/design-tokens/   Shared design tokens
packages/test-fixtures/   Fictional fixtures shared by suites
database/migrations/      NNN_name.sql + NNN_name.down.sql: the schema authority
scripts/                  generate-bs-calendar.py (Dart copy of the calendar; never hand-edit bs_calendar_data.dart),
                          device and preview build scripts, restore verification
infra/docker/             Local compose (postgres 16, redis 7, minio)
infra/staging/            Staging configuration
docs/development-control/ Evidence ledger: PILOT_PROGRESS_*, DECISION_LOG, REQUIREMENTS_MATRIX, RELEASE_CHECKLIST
```

The repo `README.md` structure section is out of date. Trust the folders.

## 2. Local setup

Prerequisites: Node 20+, pnpm 9, Docker with Compose, Flutter **3.47.5** (pinned in `.github/workflows/*.yml`), and the Android SDK (plus Xcode for iOS).

```bash
git clone https://github.com/rahulgupta32/kashyap_family_tree.git && cd kashyap_family_tree
git switch feat/application-completion
pnpm install --frozen-lockfile
pnpm build:packages
docker compose -f infra/docker/docker-compose.yml up -d          # postgres, redis, minio
cp services/api/.env.example services/api/.env                    # fictional local values only
pnpm --filter @kashyap/api start:dev   # applies pending migrations on start, then serves on :3000
pnpm seed                              # fictional seed data
cd apps/mobile && flutter pub get && flutter run --dart-define=API_BASE_URL=http://10.0.2.2:3000
```

- ClamAV isn't in the local compose. Photo and media scanning **fails closed** without it (`malware-scanner.service.ts`). Run a `clamav/clamav` container when you work on media.
- The email OTP pilot needs `AUTH_EMAIL_PILOT_ENABLED` and an allowlist. Use fictional addresses only.
- Swagger UI is at `http://localhost:3000/api/docs`.

## 3. Everyday commands

| Task | Command (from the repo root) |
|---|---|
| API unit tests | `pnpm --filter @kashyap/api test` (or `test:unit`) |
| API integration (needs Postgres and Redis) | `pnpm --filter @kashyap/api test:integration` |
| API lint and typecheck | `pnpm --filter @kashyap/api lint` · `… typecheck` |
| Whole repo | `pnpm typecheck` · `pnpm lint` · `pnpm test` |
| Browser e2e (Playwright) | `pnpm test:e2e` |
| Regenerate the Dart calendar | `python3 scripts/generate-bs-calendar.py` |
| Mobile analyze and test | `flutter analyze && flutter test` in `apps/mobile`. Not installed on every machine: **CI is the source of truth for Dart.** |
| Production dependency audit | `pnpm audit:production` |

## 4. Coding rules

- **New code follows the target module layout** (03 §4): only import another module through its `index.ts`, keep SQL in `infrastructure/` repositories, and keep pure rules in `domain/`. The boundaries lint rule (being added, 13 §8 G4) fails CI on new violations. Existing code doesn't follow this yet. Improve a file when your story touches it, and never make it worse.
- **Strict TypeScript for new folders.** No new `any`. The CI count of `any` may only go down.
- **Config comes from the typed config module** (13 §8 G2), never from `process.env` directly in new code.
- **Authorization lives in policies, visibility lives in serializers,** and controllers hold neither.
- **Every non-idempotent POST** accepts an `Idempotency-Key`. Every side effect is written as an intent or outbox row in the same transaction.
- **Never call `DateTime.now()` or `new Date()` in domain code.** Inject a `Clock`. Family dates always use `Asia/Kathmandu`.
- **Never invent data.** Unknown dates stay unknown, unknown relationship terms stay neutral, and unavailable Tithi values stay unavailable.
- **No PII in logs.** The logger redacts `email`, `phone`, `dob`, `token`, `code` and `body` by key.
- Feature exposure comes from `capabilities`. A `--dart-define` can only *permit* a feature in a build (for example, to remove calls from a store build). It never turns a feature on.
- Name tests after requirement and edge-case IDs (`EVT-04`, `EC-0013`) so the traceability script can find them.

## 5. Pull request checklist

- [ ] The requirement IDs are listed in the PR description
- [ ] Tests were added at the right layer ([09](09-Testing-Strategy.md)), including a regression test that fails on the old behavior
- [ ] The migration is expand-only, or a contract step is scheduled, and it applies to a populated schema
- [ ] The OpenAPI diff was reviewed, with no breaking change to an existing path
- [ ] Both `ne` and `en` strings were added, and goldens were updated if the UI changed
- [ ] The authz matrix was updated if a new action was added
- [ ] Docs in `docs/` were updated if behavior or the schema changed

## 6. Coding-agent guidance (replaces the original AGENTS.md handoff)

Agents follow the same rules as humans, plus these:

1. Start every session by inspecting the remote HEAD of PR #5, the latest CI runs and the local `git status`. Preserve uncommitted user work.
2. Work in small batches tied to requirement IDs in [01](01-Product-Requirements.md). Prove a gap exists, by a failing test or a reproduced symptom, before replacing code.
3. Use fictional fixtures only. Don't log secrets or PII.
4. These actions need explicit human approval: real data, paid services, production deploys, merges to the release branch, turning on cultural or ritual rules, and changing PR #5 out of draft.
5. At handoff, report: commit SHA, requirement IDs touched, tests run with their results, artifact digest if one was built, and any open blockers.

## 7. Branching and release strategy (A-17)

**Problem.** All work lands on one long-lived branch, `feat/application-completion` (draft PR #5, 400+ commits). That is unreviewable as a whole, every new commit risks conflicts, and nothing reaches `develop` or `main`.

**Plan** (each step needs the owner's approval, because it changes PR #5 and the protected branches):

1. **Freeze a baseline.** Tag the current HEAD of PR #5 (`baseline-r0-<date>`) after a green CI run on that exact SHA.
2. **Split by module into reviewable PRs**, each based on `develop`, landing in this order: platform and migrations up to 074 → identity → genealogy and claims → calendar and events → notifications → chat → community and media → admin → mobile. Each PR must build and pass CI on its own. Migrations land in numeric order and are never renumbered.
3. **After the split, work in short-lived branches:** one branch per backlog story (`story/E3-4-newcomer-commit`), branched from `develop`, merged by squash after review and green CI, and deleted afterwards. The goal is at most 3 days from branch to merge.
4. **Release branches:** `release/r0-pilot` is cut from `develop` when Stage C exits. Only fixes go there, cherry-picked from `develop`. Tags `r0-rc1`, `r0-rc2`… are the SHAs that the evidence refers to.
5. **`main`** receives only released tags (R0 pilot RC accepted, closed beta, GA).
6. **Until step 2 is approved**, keep working on `feat/application-completion` as today. Never push to `main` or `develop`.

| Branch | Purpose | Who merges | Protection |
|---|---|---|---|
| `main` | Released code only | Release manager, after RG-12 or a pilot RC | Required reviews, green CI, signed tags |
| `develop` | Integrated, reviewed work | Tech Lead | Required review and green CI |
| `release/*` | Stabilizing an RC | Release manager | Fixes only |
| `story/*` | One backlog story | The author, after review | Short-lived |
| `feat/application-completion` | Legacy integration branch (PR #5) | — | Retired after the split |
