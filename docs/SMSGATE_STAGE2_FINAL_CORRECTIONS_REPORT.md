# SMSGate Stage 2 final corrections report

Date: December 4, 2026. Branch: `codex-refactored` (uncommitted). Supersedes the "Duplicate numbers" section and decision 4 of `SMSGATE_STAGE2_IMPLEMENTATION_REPORT.md`.

## Result

- A number already held by another account is now rejected on registration, the self-service API and Profile page, Django Admin, and User Management.
- A phone number can be saved from the Profile page without filling in names or username.
- **This is application-level enforcement. It cannot guarantee uniqueness when two requests arrive at the same moment.** A database constraint would, and needs your approval (see below). No migration was created or applied.

## Existing records inspected

Read-only query on the local `db.sqlite3`; counts only.

| Measure | Count |
|---|---|
| Accounts | 115 |
| Accounts with a number | 1 (in canonical form) |
| Invalid stored numbers | 0 |
| Numbers held by more than one account, after normalization | 0 |

Hosted and production databases were not inspected or connected to. The local pre-cutover backup file was not examined.

## Files changed in this task

All under `wastewatch/`.

| File | Change |
|---|---|
| `backend/accounts/validators.py` | `ensure_phone_available`; `clean_phone_change` now refuses a number held by another account |
| `backend/accounts/serializers.py` | All three serializers use the shared check |
| `backend/accounts/admin.py` | Passes the account being edited, so it is not its own duplicate |
| `backend/accounts/tests_phone.py` | Now 28 tests; the test that expected duplicates to be allowed was replaced |
| `backend/sms/phone.py` | Docstring only: the outdated explanation was corrected |
| `frontend/src/pages/Profile.jsx` | Name and username fields sent and required only when edited; error handling |

## Duplicate rule

- Numbers are compared as `+639XXXXXXXXX`. Older records stored in another format are normalized for the comparison and left as stored.
- The account being edited is excluded, so it can keep or reformat its own number.
- The error appears on the phone field: "This mobile number is already registered to an account."
- An empty number is never a duplicate.
- A value resubmitted unchanged is not checked or rewritten. If two accounts already shared a number, both could keep it until one changes it. None do locally.
- Reformatting an older value counts as a change: if another account holds the same number, it is refused.
- Authorization is unchanged. Self-service edits only the signed-in account.

## Profile save behavior

**Cause.** `/api/auth/me/` does not return `username`, `first_name` or `last_name`. The Profile form therefore started with those three fields empty for **every** account, and all three were required, so any save meant retyping them. The earlier report wrongly limited this to accounts without names.

Removing the requirement alone would have been unsafe, because every save also rebuilt `full_name` from the two name fields.

**Correction.**

- First name, last name and username are sent only when edited.
- Editing a name still requires both names. Editing the username still requires a value.
- `full_name` is rebuilt only when a name is edited.
- A rejected save shows the server's validation message and keeps the form open. Other failures show "Failed to update profile." No success message appears on failure.

**Not fixed:** the three fields still appear empty on the Profile page, in both view and edit modes. See decision 2.

## Database uniqueness: proposal for approval

Application checks are sufficient for ordinary, one-at-a-time account management. They are **not** sufficient as a guarantee: two simultaneous requests can both pass the check before either saves. Writes that skip these forms and serializers (shell, scripts, bulk updates) are also unchecked.

If one number per account must be guaranteed, the requirement is:

```python
# User.Meta, with a new accounts migration after 0016
constraints = [
    models.UniqueConstraint(
        fields=['phone_number'],
        condition=~models.Q(phone_number=''),
        name='unique_nonblank_phone_number',
    ),
]
```

| Aspect | Implication |
|---|---|
| Existing duplicates | The migration fails if two accounts store the same value. `build.sh` runs `migrate`, so a hosted deployment would fail. |
| Older formats | The constraint compares stored text, so `09...` and `+639...` would not collide. The application check remains necessary. |
| Pre-deployment | Run an approved read-only duplicate count on each hosted database first. |
| Data cleanup | None needed locally. Any hosted duplicate needs a policy decision; none should be merged or cleared automatically. |
| Code | A simultaneous collision raises a database error, which must be turned into the same field message instead of a server error. |
| Database | Partial unique constraints work on SQLite and PostgreSQL; concurrency should be verified on PostgreSQL. |
| Rollback | Removing the constraint changes no data. |

## Tests

SQLite, in-memory or throwaway databases only.

| Run | Result |
|---|---|
| `manage.py test accounts sms` | 95 passed (includes 28 phone tests and 27 Stage 1 tests) |
| `makemigrations --check --dry-run` | No changes detected |
| `node --test src/utils/__tests__/*.test.js` | 112 passed |
| `vite build` to a temporary folder | Succeeded |
| Headless Edge, isolated servers on ports 8010 and 3010 | 27 of 27 checks passed on the final run |

Covered: duplicate rejection on registration, self-service, Django Admin (add and change) and User Management (API and form); keeping one's own number; claiming another account's number; a second account claiming the same number in turn; Profile phone save without names; the name requirement when editing; ownership and authorization; SMS disabled and consent denied.

An earlier browser run failed 7 checks and exposed the empty username field; the fix above followed it.

Not run: truly simultaneous claims, PostgreSQL, the full backend suite, and a browser check of registration or live Django Admin (covered by backend tests).

## Remaining limitations

- Simultaneous claims are not prevented.
- Someone can still register another person's number first; ownership is unverified, and the rightful owner would then be refused.
- The error reveals that a number is registered. Registration already did; signed-in users can now learn it through profile updates too, and there is no rate limit specific to this.
- Checking older formats scans the non-canonical records on each phone change. This is small today.

## Decisions for the PM

1. Approve the uniqueness migration, or accept application-level enforcement for now.
2. Approve adding the signed-in user's `username`, `first_name` and `last_name` to `/api/auth/me/`, so the Profile page shows them.

## Confirmations

- No SMSGate request, message submission or SMS. `SMS_ENABLED` was not set; the consent policy is unchanged.
- No migration created or applied. The local `db.sqlite3` checksum is unchanged; no hosted database was accessed.
- A checksum comparison of tracked and untracked, non-ignored files shows only the six files above changed, plus this report. `CLAUDE.md` was not modified.
- Nothing staged, committed, pushed or deployed (0 staged; HEAD `fc6e4cb`).

Stage 3 has not been started.
