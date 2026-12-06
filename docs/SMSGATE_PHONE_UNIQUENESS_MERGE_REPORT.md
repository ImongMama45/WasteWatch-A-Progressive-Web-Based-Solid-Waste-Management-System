# Phone uniqueness: merge into the main working tree

Date: December 5, 2026. Main tree `D:\Coding\Waste Watch`, branch `codex-refactored`, HEAD `fc6e4cb`. Source: isolated worktree `D:\Coding\ww-sms-baseline` (detached at `fc6e4cb`, unchanged since December 4, 21:59).

Nothing was staged, committed, pushed or deployed. Migration `accounts/0017` was **not applied** to any persistent database.

## 1. Integrity gate: closed

The phone-uniqueness correction pass stayed open on one point: `.env`, `settings.py` and the local `db.sqlite3` changed on December 5 with no Claude session recorded as making them.

The Project Owner has confirmed that they made or authorized these changes. `.env` and `settings.py` were changed for administrator-login access, including the backend port change from 8000 to 8001. The Project Manager recorded this attribution and closed the gate on December 5, 2026. The correction pass is closed, and its test evidence stands.

None of those three files was changed in this task, except one authorized merge edit to `settings.py` (section 3).

## 2. Status of the implementation

| Item | Status |
|---|---|
| Revision 9 design, with the picture amendment | ACCEPTED by the PM |
| Implementation in the isolated worktree | IMPLEMENTED, TESTED, independently reviewed and corrected |
| Merge into the main working tree | IMPLEMENTED, TESTED (this report). Uncommitted |
| Migration `accounts/0017_phone_uniqueness.py` | Created; **unapplied** (`showmigrations` shows `[ ]`). Applying it needs release authorization |
| Hosted phone preflight | Not performed (BLOCKED: no hosted access) |
| Canonical population and activation | Not performed; production activation not authorized |

## 3. How the merge was done

**Merge base:** the backend copy saved immediately before the uniqueness implementation. Comparing it with the worktree shows the implementation changed seven existing files and added twelve. It did not touch `api_views.py`, `permissions.py` or any frontend file.

**Method:**
- Each changed file was merged three ways with `git merge-file`: base, then the main tree ("ours"), then the worktree ("theirs"). The merge ran on copies with the line endings removed, and each result was written back with its original's line endings.
- The main tree is authoritative for administrator deactivation and CSRF.

| File (`wastewatch/backend/`) | Main tree since base | Result |
|---|---|---|
| `accounts/admin.py`, `models.py`, `serializers.py`, `validators.py`, `tests_phone.py`; `sms/tests.py` | Unchanged | No conflict. Byte-identical to the worktree |
| `wastewatch/settings.py` | 58 owner lines changed | No conflict. The only change is the worktree's: `accounts` moves ahead of `django.contrib.auth` in `INSTALLED_APPS`, so the project's `createsuperuser` (Revision 8: optional phone number) takes precedence. All owner changes are kept |

**Twelve new files** were copied unchanged, and none existed in the main tree:
- `managers.py`, `phone_claims.py`, `pictures.py`;
- `migrations/0017_phone_uniqueness.py`;
- the commands `createsuperuser`, `phone_report`, `phone_populate` and `phone_activate`;
- the tests `tests_phone_uniqueness`, `tests_phone_concurrency`, `tests_phone_corrections` and `tests_phone_support`.

**Conflicts:** none. The divergence in `api_views.py`, `permissions.py` and `UserManagement.jsx` belongs entirely to administrator deactivation, CSRF and the phone field, which uniqueness never touched. Those files were not changed.

**Interaction checks:**
- Administrator deactivation saves only `update_fields=['is_active']`, so it takes no phone lock.
- The new guarded manager blocks bulk writes only to phone fields. No main-tree code outside `accounts` writes phone fields in bulk or creates users with a number.
- `0017` depends only on `accounts/0016`. Driver `0051` and `0052` are untouched and unrelated.

## 4. Tests

| Command (from `wastewatch/backend`) | Result |
|---|---|
| `manage.py check` | No issues |
| `manage.py makemigrations --check --dry-run` | No changes detected |
| `manage.py test accounts sms dumpsite.tests_facility_operations --noinput` (SQLite) | 236 run: 211 passed, 19 failed, 6 skipped. **The 19 failures are exactly the `PostgresPhoneConcurrencyTests` class.** Its `setUp` asserts PostgreSQL ("SQLite cannot demonstrate row locking"), so it fails on SQLite by design |
| `manage.py test accounts.test_admin_deactivation accounts.tests_phone_concurrency --noinput` on a disposable PostgreSQL 17 cluster (127.0.0.1:55440; deleted afterwards) | 36 run: **36 passed**, 0 skipped. That is 17 administrator-deactivation tests (mutual-deactivation race included) and 19 phone concurrency tests |

**What the SQLite run covers:**
- normalization and validation;
- duplicate rejection on registration, self-service, User Management, Django Admin and `createsuperuser`;
- the database constraint;
- population and activation, including the fail-closed control row;
- the bulk-write guard and picture handling;
- administrator deactivation and authorization;
- CSRF;
- the SMS safeguards;
- the dumpsite operator updates through the users endpoint.

**Why PostgreSQL was run once:** `User.save()` changed under the administrator-deactivation path, so its concurrency test was rerun with the merged model.

**Frontend:** no frontend file changed in this merge, so the earlier build and browser evidence stands.

## 5. Release notes for `0017`

- **Deployment instructions updated:** `SMSGATE_PHONE_UNIQUENESS_MIGRATION_PROPOSAL.md` (now the latest version, including the picture amendment) is corrected for the current deployment architecture. `build.sh` runs no migrations, and migration is an explicit, separately authorized release step.
- **Order of release:** new code cannot run against the old schema, so `0017` must be applied **before** the new code serves traffic. The proposal (7.1) gives two ways; choosing one is part of the owner's release authorization.
- **Release contents:** use a named-file manifest. `driver/0051` must stay out of it.

## 6. Still requires authorization

- Staging and committing the merged work.
- Release authorization, including applying `0017` and the choice of migration ordering.
- Read-only hosted access for the phone preflight.
- Canonical population and activation (separate gates).
- SMS Stage 3 onward.
