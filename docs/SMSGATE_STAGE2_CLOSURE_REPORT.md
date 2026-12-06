# SMSGate Stage 2 closure report

Date: December 4, 2026. Branch: `codex-refactored` (uncommitted).

## Result

- `/api/auth/me/` now returns `username`, `first_name` and `last_name`, and the Profile page shows the stored values.
- A database uniqueness proposal is below. **No migration was created and no constraint applied.**
- **The hosted-database preflight is outstanding.** No hosted database was accessed.

## Change

| File (under `wastewatch/backend/`) | Change |
|---|---|
| `accounts/api_views.py` | Three fields added to `user_to_dict` |
| `accounts/tests_phone.py` | Three tests for the response |

No frontend file changed: the Profile page already read these fields.

`user_to_dict` is shared, so the fields also appear in:

| Response | Whose data |
|---|---|
| `GET` and `PATCH /api/auth/me/` | Signed-in user |
| Login, including the "already signed in" reply | Signed-in user |
| Registration | The newly registered user |
| `user_list_view` | All users; administrators only. No route to it was found in `api_urls.py`. |

All earlier fields are preserved and authorization is unchanged. The browser caches the signed-in user in local storage, so that cache now also holds these three values. A cache written before this change picks them up when the page reloads.

One other consumer is affected: User Management identifies your own row by ID, email or username. The username comparison now has data to work with; usernames are unique, so the result is the same.

## Tests

SQLite, in-memory or throwaway databases only.

| Run | Result |
|---|---|
| `manage.py test accounts sms` | 98 passed |
| `makemigrations --check --dry-run` | No changes detected |
| Browser: Profile display, saving and session restore (headless Edge, ports 8010 and 3010) | 9 of 9 passed |
| Browser: earlier phone and duplicate checks, repeated | 0 failures |
| `node --test src/utils/__tests__/*.test.js` | 112 passed |
| `vite build` to a temporary folder | Succeeded |

The 98 tests cover the response fields, login then session restoration, anonymous access, phone validation, duplicate rejection, account authorization and the Stage 1 SMS safeguards.

Not run: the full backend suite, PostgreSQL, simultaneous requests.

## Database inspection

Only the local configured `db.sqlite3` was inspected, through a connection opened read-only. The local pre-cutover backup file was not examined.

| Measure (local) | Result |
|---|---|
| Accounts | 115 |
| Accounts with a number | 1 |
| Invalid stored values | None |
| Valid values not in `+639...` form | None |
| Numbers shared by several accounts | None |

There are no records to identify, redacted or otherwise.

**Hosted databases: not accessed, preflight outstanding.** Their duplicates and invalid values are unknown.

## Uniqueness proposal (for approval)

**Why.** The current check reads, then writes. Two simultaneous requests can both pass it, and direct writes (shell, scripts, bulk updates) skip it.

**Constraint,** in a new `accounts` migration after `0016`:

```python
# User.Meta
constraints = [
    models.UniqueConstraint(
        fields=['phone_number'],
        condition=~models.Q(phone_number=''),
        name='unique_nonblank_phone_number',
    ),
]
```

**What it covers.** Identical stored text among non-empty values. Because every checked write path stores `+639XXXXXXXXX`, this closes the race between them.

**What it does not cover.** The same number held in two formats, for example an older `09...` value and a `+639...` value. The application check must remain. Full database-level uniqueness of the normalized number needs every older value brought to canonical form (a data change needing its own approval) or a separate normalized column.

**Required with the migration**

1. Turn the database integrity error from a simultaneous collision into the same phone field message, in registration, both serializers and Django Admin. Without this the second request gets a server error.
2. Add a concurrency test and run it on PostgreSQL.

**Deployment**

1. Authorize read-only access to each hosted database and run the preflight below.
2. If numbers are shared, decide how to resolve each one. Do not merge or clear them automatically.
3. Back up the database.
4. Deploy. `build.sh` runs `migrate`, so a remaining exact duplicate makes the deployment fail.
5. On a large table, consider creating the index concurrently. At the local size this is not a concern.

Rollback removes the constraint and changes no data.

## Preflight script

Run from `wastewatch/backend` in the target environment with `python manage.py shell < preflight.py`, preferably using a read-only database role. It prints counts and account IDs, never numbers. It requires this branch's validator. It was tested with invented duplicates on a throwaway database.

```python
# Read-only: prints counts and account IDs, never phone numbers.
from collections import defaultdict
from rest_framework.exceptions import ValidationError
from accounts.models import User
from accounts.validators import normalize_ph_phone

groups, invalid, older, total = defaultdict(list), [], [], 0
for pk, raw in User.objects.exclude(phone_number='').order_by('pk').values_list('pk', 'phone_number').iterator():
    total += 1
    try:
        normalized = normalize_ph_phone(raw)
    except ValidationError:
        invalid.append(pk)
        continue
    groups[normalized].append(pk)
    if raw != normalized:
        older.append(pk)
shared = [ids for ids in groups.values() if len(ids) > 1]
print('accounts:', User.objects.count(), '| with a number:', total)
print('invalid values, account IDs:', invalid)
print('valid but not canonical, account IDs:', older)
print('numbers shared by several accounts:', len(shared))
for number, ids in enumerate(shared, 1):
    print(f'  group {number}: account IDs {ids}')
```

## Outstanding

- Hosted-database preflight.
- Approval of the uniqueness migration, or acceptance of application-level enforcement.
- Phone ownership remains unverified.
- `CLAUDE.md` still lists the earlier phone defects as open; it was not edited.

## Confirmations

- No migration, constraint or database write. The local `db.sqlite3` checksum is unchanged.
- No SMSGate request or SMS; SMS settings were not changed.
- A checksum comparison of tracked and untracked, non-ignored files shows only the two files above changed, plus this report. `.env` was not modified.
- Nothing staged, committed, pushed or deployed (0 staged; HEAD `fc6e4cb`).

Stage 3 has not been started.
