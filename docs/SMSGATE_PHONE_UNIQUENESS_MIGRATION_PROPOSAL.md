# Phone number uniqueness: migration proposal

Date: December 4, 2026. Revision 9, with the picture-handling amendment in section 5.1. Status: **Project Manager decisions recorded. Implementation is not authorized.** Design only: nothing described here exists or has been run. Hosted data is unknown because the preflight is blocked (`SMSGATE_HOSTED_PHONE_PREFLIGHT_REPORT.md`). Hosted deployment switch-over behavior is **unverified and untested**.

Revision 6 records the decisions on readiness review gaps G1 to G4 (`SMSGATE_PHONE_UNIQUENESS_READINESS_REVIEW.md`). Revision 5 decisions are unchanged. Revision 7 records further clarifications on G1 to G4; Revision 5 and 6 decisions remain. Revision 8 closes the `createsuperuser` phone input question and adds implementation requirements; earlier accepted decisions are preserved. Revision 9 corrects the wording on claims before activation and clarifies the explicit primary key requirement; no earlier decision or safeguard is changed.

A Project Manager amendment to Revision 9 (December 4, 2026) replaces the rule on removing previous profile pictures; see section 5.1. No other Revision 9 decision changes, and the activation rules are unchanged. The "Status" line above describes the design as first recorded; implementation was authorized separately and is not described by this proposal.

**Deployment update (December 5, 2026; not a new revision).** Since the December 5 `build.sh` correction, the build runs no migrations; migrations are an explicit, separately authorized release step (`DEPLOYMENT_RELEASE_PROCEDURE.md`). Sections 1, 7.1, 7.2, 7.4, 7.6 and 10.3 are corrected for this. Because new code cannot run against the old schema (7.2), `accounts/0017` must be applied **before** the new code serves traffic. The implementation is merged into the main working tree, uncommitted, with `0017` unapplied (`SMSGATE_PHONE_UNIQUENESS_MERGE_REPORT.md`). No decision or safeguard of Revision 9 changes.

Open items are in section 10. Release blockers outside G1 to G4 are in section 10.3.

## 1. Decisions

**Architecture**

- A nullable canonical phone field, unique in the database where not null.
- Existing `phone_number` values stay exactly as stored.
- Invalid and conflicting legacy records start unclaimed; invalid ones are reported as unresolved audit findings.
- A check constraint prevents a claim beside a blank number.
- Bulk ORM changes to the phone fields are blocked.
- Inactive accounts keep reserving their numbers.
- The message stays "This mobile number is already registered to an account."

**Activation and rollback**

- Canonical activation is one-way.
- **Minimum rollback version:** the first release that maintains both phone fields atomically across all write paths, handles uniqueness violations correctly and preserves canonical values.
- **Rollback boundary: the first canonical value populated**, not activation. From that moment, any version that does not maintain `phone_number` and `phone_canonical` atomically is **prohibited**. Fix forward, pausing phone-number changes if necessary.
- **From deployment of the compatible release**, every approved phone-number write path keeps both fields synchronized atomically. Existing canonical values must never become stale, even while activation is off.
- Activation may be considered with unresolved findings, only under the conditions in section 6.2. Final acceptance (6.3) is unchanged.
- A **valid, eligible number** is any valid Philippine mobile number on any account, active or inactive, regardless of SMS consent.
- Migrations are applied by the explicit, separately authorized release step, not by `build.sh` (corrected December 5, 2026), subject to section 7.4. `0017` is applied before the new code serves traffic (7.1).
- **`driver/0051` is excluded** from this release. It requires separate review and authorization.
- Release assembly uses a named-file manifest and **stops if `driver/0051` appears**.
- Schema migration, canonical population and activation remain **separate approval gates**.

**Readiness review gaps (Revision 6)**

| Gap | Decision | Detail |
|---|---|---|
| G1 Activation control row and concurrency | The schema migration creates exactly one persistent control row, initially OFF, as an **explicitly approved exception** to the earlier no-data-row design. Phone writes and activation coordinate through that row. Missing or duplicated row fails closed | 7.3 |
| G2 Central duplicate enforcement | Duplicate checks run in the central model save path, in addition to form and serializer validation | 3 |
| G3 Existing test changes | Approved to update the seven test lines that use guarded bulk updates. The production guard is not weakened | 9 |
| G4 Irreversible schema migration | The migration is irreversible in Django migration code. Recovery is fix-forward | 7.5 |

**Clarifications (Revision 7)**

| Topic | Decision | Detail |
|---|---|---|
| Central validation | `User.save()` validates and normalizes every new or changed non-empty number, and rejects invalid ones. Legacy invalid values survive unrelated saves | 3 |
| Duplicate sources | Compare with every other account's stored `phone_number` **and** every non-null `phone_canonical` | 3 |
| Lock scope | The control row is locked only to create, change or clear a number, never across uploads or other external work | 5, 7.3 |
| `createsuperuser` | Invalid or duplicate phone input gives a clear message, not a traceback | 3 |

**Additions (Revision 8)**

| Topic | Decision | Detail |
|---|---|---|
| `createsuperuser` input | Optional `--phone_number` argument and optional interactive prompt. Phone input is never mandatory | 3 |
| Unloaded instances | An update of an existing object whose row is missing fails; it is not treated as a new account or inserted as a fallback. Deliberate inserts with an explicit primary key are distinguished (Revision 9) | 4.1 |
| Picture storage | Upload before the control row lock; no external operation while it is held; previous pictures are never automatically deleted (amended, 5.1) | 5 |

## 2. Data model

```python
# accounts.User
phone_canonical = models.CharField(max_length=13, null=True, blank=True, editable=False)

class Meta:
    constraints = [
        models.UniqueConstraint(fields=['phone_canonical'], name='uniq_user_phone_canonical'),
        models.CheckConstraint(
            check=models.Q(phone_canonical__isnull=True) | ~models.Q(phone_number=''),
            name='phone_claim_needs_number',
        ),
    ]
```

| Column | Meaning |
|---|---|
| `phone_number` | The stored value, as today |
| `phone_canonical` | `+639XXXXXXXXX`, or `NULL` when the account holds no claim. Never an empty string |

The check constraint is a small extra safeguard: it stops a number being cleared while its claim remains.

| Guarantee | Enforced by |
|---|---|
| No two accounts hold the same claim | **Database** |
| A claim never exists beside a blank number | **Database** |
| A claim equals the normalized `phone_number` | **Application**, verified by audit |
| Unclaimed legacy numbers cannot be taken | **Application check** (section 3) |
| Every canonical number is unique across all accounts | Only once the final audit in section 6.3 passes |

Rejected alternatives: constraining raw `phone_number` (formats do not collide); a normalizing database expression (differs by engine and duplicates the Python rules); rewriting stored numbers (not allowed); a separate claims table (more joins; revisit only if verification needs it).

## 3. Unresolved legacy conflicts stay reserved

`NULL` claims do not make a number available. Every new or changed number must pass `ensure_phone_available` **before** the database constraint is reached. It exists today and must remain, for as long as any record can hold a valid number without a claim.

It excludes the account being edited, then:

1. Rejects if any other account's `phone_number` equals the canonical value.
2. Reads every other non-blank `phone_number` that is not already in `+639XXXXXXXXX` form, normalizes each, and rejects on a match. This catches `09...`, `639...`, `9...` and punctuated forms.

The check reads `phone_number`, so it covers unclaimed, conflicting and inactive accounts. It must **also** reject a match on any other account's non-null `phone_canonical` (approved in Revision 7; to be added). This protects an existing reservation even when that record's two columns disagree.

### Central validation and duplicate enforcement in `save()` (decision G2)

`User.save()` validates, normalizes and checks the number, **in addition to** the form and serializer checks, which stay for friendly errors.

| Case | Rule |
|---|---|
| New non-empty number | Validate and normalize. Reject if invalid |
| Changed non-empty number | Validate and normalize. Reject if invalid, including a change from one invalid value to another |
| Unchanged value, including a legacy invalid one | Preserved as stored. Not validated, checked or rewritten, so unrelated saves succeed |
| Number cleared | Allowed where the number is optional. `phone_number` and `phone_canonical` are cleared atomically |
| Registration | The number remains required there |
| Other records | Never rewritten as a side effect |

A new or changed number is stored in normalized form, as the current approved paths already do.

**Duplicate check.** The proposed normalized number is compared with both:

1. Every other account's stored `phone_number`, including unclaimed, conflicting and inactive accounts, after normalizing all supported Philippine formats.
2. Every other account's non-null `phone_canonical`.

A match in **either** rejects the new claim. Legacy conflicts stay reserved while unresolved. The database constraint remains the final authority for concurrent canonical claims. Errors are ordinary validation errors on `phone_number`; duplicates use the existing message.

**Scope of implementation and tests:** registration, self-service, User Management, Django Admin, `create_user` and `createsuperuser`. Each caller of `save()` must be checked for how the validation error reaches the person.

**`createsuperuser` (approved in Revision 8).** The command takes an optional phone number. `phone_number` is **not** added to `REQUIRED_FIELDS`, and phone input is never mandatory.

| Mode | Input | Behavior |
|---|---|---|
| Interactive | No `--phone_number` | May prompt. An empty response means no phone number |
| Interactive | `--phone_number` supplied | The optional prompt is skipped |
| Non-interactive | `--phone_number` or `DJANGO_SUPERUSER_PHONE_NUMBER` | Used as the number |
| Non-interactive | Neither | The superuser may be created with a blank number |

- Invalid or duplicate input gives a clear, actionable error and a **non-zero exit**, never an unhandled traceback.
- The command handles both `ValidationError` and the expected phone uniqueness `IntegrityError`.
- Database errors are caught **outside** the failed atomic transaction. Only the known phone uniqueness constraint is translated (identified as in section 5); unrelated integrity errors are re-raised.
- Tests cover interactive and non-interactive valid, blank, invalid and duplicate input.

From reading the code, not running it: today the command has no phone input, because `REQUIRED_FIELDS` is `username` and `full_name`. Django 4.2.30's command converts a `ValidationError` raised during creation into a `CommandError`, but does not convert an `IntegrityError`. The phone argument and handling are to be built.

Writes that skip `save()` do not run these checks (4.3).

| Path | Where the check runs today |
|---|---|
| Registration | `RegisterSerializer.validate_phone_number` |
| Profile and self-service API | `UserSerializer.validate_phone_number` |
| User Management, create and update | `AdminUserSerializer.validate_phone_number` |
| Django Admin, add and change | `PhoneNumberFormMixin.clean_phone_number` |
| Every `save()` that sets or changes the number, including `create_user` and `createsuperuser` | `User.save()` (to be added) |

**Behavior for a conflicting group**

| Action | Result |
|---|---|
| A new or other account tries the number, in any format | Rejected |
| A member saves something else, or resubmits the stored text unchanged | Allowed; stays unclaimed |
| A member re-enters the number in a different format | Rejected while another member holds it |
| A member changes to a free number | Allowed. An unclaimed member gets a claim only after activation, otherwise at population. A member that already holds a claim has it moved, before or after activation |
| One holder remains | Stays protected by the check; gets a claim at the next approved population run, or, after activation, when that user re-enters it in a different format |

No account is chosen and no number is rewritten.

**Concurrency:** legacy values are already committed, so every later check sees them. For two *new* writes, approved write paths on PostgreSQL now lock the control row before the check (7.3). The second write should therefore wait and then see the first, before as well as after activation. This is a design expectation that the PostgreSQL tests must prove; it is not claimed for SQLite. It does not cover code that takes no lock: old instances during a rollout, or a bypass (4.3). The constraint is the final authority for every claim that is written, including a claim moved before activation. Population and the audit address the rest.

**Limit:** a stored value that the validator rejects (for example non-ASCII digits, which registration formerly accepted) is not treated as equivalent to any number. The audit lists these for review.

## 4. Atomic consistency

### 4.1 One place, one statement

Both columns are set in `User.save()` and written by the **same `INSERT` or `UPDATE` statement**, so one cannot be committed without the other. Callers never set `phone_canonical`.

Two terms:

- **Claimed account:** the stored row has a canonical value.
- **Activated:** the activation control row is ON (section 7.3).

Two different operations:

- **Creating a claim** gives a canonical value to an account that was unclaimed, including a new account.
- **Maintaining or moving a claim** changes or clears the canonical value of an account that already holds one. It enrolls no account.

| When a number is set, changed or removed | Before activation | After activation |
|---|---|---|
| New account | No claim is created. Invalid is rejected | Claim created for a valid number; `NULL` if blank. Invalid is rejected |
| Existing unclaimed account, new valid number | Stays unclaimed; no claim is created | Claim created |
| Existing claimed account, new valid number | **Existing claim moves to the new normalized value, in the same statement as the number** | Claim moves in the same way |
| Number removed | An existing claim is cleared with it | An existing claim is cleared with it |
| Changed to an invalid number | Rejected; number and claim unchanged | Rejected; number and claim unchanged |

So the compatible release **maintains and moves existing claims from the moment it is deployed**, and **saves create claims for unclaimed accounts only after activation**. Before activation, the approved population command is the only operation that creates a claim for a previously unclaimed account. After activation, every new or changed valid number receives a claim.

**No approved write path may leave an existing claim stale**, with activation off or on. Each one writes the number and its claim in one statement, or fails without writing either. Paths that skip `save()` are blocked or prohibited (4.3); direct database writes cannot be prevented and are detected only by the audit.

| Other situations | What `save()` does |
|---|---|
| `phone_number` unchanged on an existing row | **Write neither column** (build `update_fields` without them) |
| `update_fields` names `phone_number` | Add `phone_canonical` when a claim is to be created, moved or cleared |
| `phone_number` was deferred and not assigned | Write neither column |
| Deferred `phone_number` that was then assigned | Compare with the stored value |
| Instance with a primary key that was not loaded from the database | Compare with the stored value; if equal, it is unchanged |
| `update_fields` omits `phone_number` | Write neither column; no phone check or lock |
| New account with a blank number | No claim; no lock |
| Update of an existing object whose row is missing | **Fail.** Not treated as a new account and not inserted as a fallback |

**Unloaded instances (Revisions 7 to 9).** When an existing object was not loaded from the database, its proposed phone value is compared with the persisted value before deciding whether it changed. An update of an existing object whose row is missing must **fail**; it must not silently become an insert. Add a targeted regression test.

**Implementation verification requirement.** A primary key with no row does not by itself show which case applies. Implementation review must distinguish:

| Case | Required behavior |
|---|---|
| An update-like existing object whose row has disappeared | Fail; insert nothing |
| A deliberate new-object insert with an explicitly assigned primary key, including legitimate `force_insert` or manager creation such as `create(id=...)` | Not prohibited by this rule |

Before choosing how to tell them apart, inspect actual project usage and Django model state semantics (for example `_state.adding` and `force_insert`). This is not decided by this documentation review. A deliberate insert is a new account, so the validation, duplicate check, lock and claim rules for new accounts apply.

Deciding whether the number changed takes no lock. When a number is created, changed or cleared, `save()` locks and inspects the activation control row, re-reads the stored values, runs the duplicate check where a number is being set, and writes both columns, **all in one transaction** (7.3). The value written to `phone_canonical` follows the table above, so it stays `NULL` for an unclaimed account before activation. It must not rely on the claim held by the object, which may have been loaded before population.

The model records the loaded number in `from_db` and `refresh_from_db`, and after each successful save. Writing neither column when unchanged stops an object loaded earlier from writing back an old `NULL` over a claim made in the meantime. Because limiting `update_fields` changes how Django saves, this needs its own tests (a row deleted meanwhile raises instead of being re-inserted).

Clearing a claim because the user removed the number is a normal, atomic change. It is different from clearing claims during rollback or repair, which is forbidden (section 7.5).

### 4.2 Write paths

| Path | How it writes today | Under this design |
|---|---|---|
| Registration | `User(...)` then `save()` | Covered by `save()` |
| Profile and self-service (`PATCH /api/auth/me/`) | Serializer update, `save()` | Covered |
| User Management create | `User(...)`, `save()` inside a transaction | Covered |
| User Management update | Attributes set, `save()` inside a transaction | Covered |
| Django Admin add and change | Model forms, `save()` | Covered |
| `createsuperuser`, `create_user`, `seed_data.py` | Manager, then `save()` | Covered |
| Email verification, login, password changes, other saves | `save()`, often with `update_fields` | Phone columns untouched |
| Activity tracking (`User.objects...update(last_activity=...)`, two places) | Queryset update | Does not touch phone columns |

### 4.3 Paths that skip `save()`

| Mechanism | Control |
|---|---|
| `QuerySet.update()`, `bulk_update` | A user queryset that **raises** if either phone column is named |
| `bulk_create` | The same queryset raises if any object has a number or claim |
| Fixtures (`loaddata`) | Not allowed to load users with numbers; audit after any load |
| Data migrations (historical models have no custom `save`, so no lock or duplicate check) | Review rule; audit after deploy |
| Raw SQL, database console, external tools | Cannot be blocked by the application; check constraint covers clearing only; audit |

The guarded queryset must extend Django's `UserManager`. Changing the manager may add a manager operation to the schema migration. The one approved writer that bypasses `save()` is the population command, which uses a clearly named internal method. The guard does not cover `_base_manager`; application code must not use it to write these columns. There is no production bypass. A test should fail if application code writes these columns by any other route. No bulk write of users was found in a search of the current application code.

A PostgreSQL trigger would close the raw SQL gap but would duplicate the normalizer in SQL; it is not proposed.

## 5. Concurrent claims

**The unique constraint is the final authority, for claimed values**, including claims moved before activation. It does not cover unclaimed accounts; saves create claims for them only after activation (section 7.3). The control row lock orders approved writes on PostgreSQL, and the application checks give the friendly answer. Neither replaces the constraint.

Two writes may still both pass the checks, for example if one takes no lock. With PostgreSQL at its default isolation, the second write waits for the first to commit and then fails with `IntegrityError`. If the first rolls back, the second succeeds.

### Transaction boundaries

`ATOMIC_REQUESTS` is not set, so each path needs an explicit boundary:

| Path | Boundary | After a violation |
|---|---|---|
| Registration | `atomic()` around the save | 400; no account; verification email only after a successful commit, as the view sends it after saving |
| Self-service | `atomic()` around the serializer save | 400; none of that request's changes are kept |
| User Management | The existing `atomic()` blocks | 400; role and dumpsite changes roll back with the user |
| Django Admin | Catch **outside** the admin's own transaction, around the add and change views | Rolled back; error message and redirect, not a server error. The message is not attached to the field because validation has already passed |

### Phone changes combined with external work

**Warning: saving the model can upload a file.** Django's `FileField.pre_save()` uploads an uncommitted file to storage during model saving. The profile picture here (`User.profile_pic`) is a `CloudinaryField`, which is not a `FileField` subclass; its own `pre_save()` likewise uploads when the value is still an uploaded file (read in the installed packages, not run). Either way, calling `save()` with a raw upload would perform external work inside the save.

So the new picture is uploaded **before** the phone change acquires the control row lock, and the model is given an **already-stored reference**, not the uploaded file, before the locked save. This applies to the Profile and self-service path **and** to Django Admin, whose form otherwise passes the raw upload to `save()`.

The upload must be separated from the phone transaction. No storage upload or deletion, network request or other external operation happens while the control row is locked.

| Step | Action | On failure |
|---|---|---|
| 1 | Validate the request; the checks here are advisory | Nothing is uploaded or written |
| 2 | Upload the new picture, with no lock held | Nothing is written; the request fails with an upload error |
| 3 | One transaction: lock, authoritative duplicate check, write the phone columns, the picture reference and the other fields | Roll back, then delete the newly uploaded file |
| 4 | Nothing further. The previous picture is kept (5.1) | Not applicable |

- Cleanup of newly uploaded files in step 3 is best effort. If it fails, record the file reference for later removal, without any phone number, and still return the original error.
- The previous picture is never removed automatically. A failed database write leaves it in place and referenced.
- A failed cleanup never conceals the original error.
- No code deleting a replaced picture existed before this design, and none is to be built (5.1).
- Django Admin wraps `changeform_view()` in an outer transaction. The lock is held until that transaction ends, so **no external operation may follow lock acquisition within that request**. A failure later in the same request also rolls back, so cleanup of the new upload must cover it and run after the transaction has ended. The previous picture is kept.
- A lock lasts until the outermost transaction ends. Where a caller, such as Django Admin, wraps the request in a transaction, external work must finish **before** the lock is taken, and nothing external may follow inside that transaction. Review save signals and model field hooks for this.
- Where a caller locks other rows in the same transaction, it must take the control row lock first.

These are requirements for a future implementation. None of this is implemented or tested.

### 5.1 Amendment: stored pictures (approved by the Project Manager, December 4, 2026)

This amends the Revision 8 rule that the previous picture is removed after commit.

- A previous picture is **never** automatically deleted after a successful replacement or clearing. Other accounts or environments may still use the stored file.
- The only file that may be removed automatically is one newly uploaded by an operation that then failed to save.
- A client may submit only an uploaded file or an empty value for a profile picture. An arbitrary stored reference or URL is rejected. An omitted field leaves the picture unchanged.

Unused files may therefore accumulate in storage. Removing them is outside this design and needs its own authorization.

The paragraph above about requirements for a future implementation was written before implementation was authorized.

### Safe handling

- Catch `IntegrityError` outside the `atomic()` block, never inside it.
- Translate only this constraint: PostgreSQL reports `uniq_user_phone_canonical`; SQLite reports `accounts_user.phone_canonical`. Re-raise anything else.
- Return the existing message on the `phone_number` field, in the same shape as a validation error. For the three API paths the status is 400.
- No automatic retry.
- Do not log the raw database error: it can contain the number.

### PostgreSQL concurrency regression test (part of implementation)

- A separate module using `TransactionTestCase` against a real, disposable PostgreSQL database. Like the project's existing concurrency tests, it fails rather than passes on SQLite.
- Run the cases with activation on and off, including claimed accounts before activation.
- **Lock coordination:** run concurrent phone changes, and a phone change against activation, with the real lock. Show that the second waits; that activation waits for an in-flight write; that a write starting during activation sees ON afterwards; and that unclaimed accounts cannot both take one number before activation.
- **Constraint:** test it separately, with the lock and duplicate checks bypassed by a test-only arrangement. A barrier placed after the lock would deadlock.
- A missing or duplicated control row refuses phone changes and activation.
- Demonstrate that approved phone writes serialize **before and after** activation.
- Unrelated saves and uploads proceed while the control row is locked by another transaction.
- Cases: two registrations; two profile updates; registration against User Management; the same number in two formats; first transaction rolls back and the second succeeds.
- Assert for competing claims, including before activation: exactly one success, the other receives the phone field error (not 500), one row holds the number (and the claim, where one is created or moved), the loser has no partial change, repeated several times.

## 6. Integrity audit

A read-only command. **Output is counts and account IDs only; never a number.**

| Code | Finding | Meaning |
|---|---|---|
| A1 | Invalid source number | Non-blank `phone_number` the validator rejects |
| A2 | Claim missing, claimable | Valid number, only holder, no claim |
| A3 | Claim missing, conflicted | Valid number shared with another account, no claim |
| A4 | Normalized duplicate | Groups of accounts whose numbers normalize the same |
| A5 | Source mismatch | Claim differs from the normalized `phone_number`, or a claim exists beside a blank or invalid number |
| A6 | Malformed claim | Claim not in `+639XXXXXXXXX` form |

It also reports the number of claims and whether activation is on. It runs in one read-only transaction and exits unsuccessfully on A5 or A6. At gate 2, claims must be zero. IDs are internal data; share output accordingly. Before the column exists, only A1 and A4 apply, which the existing preflight script reports.

### 6.1 Required before population

| Condition | Required |
|---|---|
| Gates 1 to 4 | Passed |
| A5, A6 | **Zero** |
| Dry run | Reviewed; accounts to be claimed and skipped are known |
| A1, A3, A4 | Listed and reviewed. They do not block population; those accounts are skipped |
| Backup | Taken, restore confirmed |
| Approval | Gate 5, for this environment |

### 6.2 Required before activation

Activation may be **considered** only when all of these hold. Meeting them does not grant approval.

| Condition | How it is shown |
|---|---|
| No canonical and source mismatches | A5 = 0 and A6 = 0 |
| No valid, unique, claimable number left unpopulated | A2 = 0 |
| Every unresolved normalized conflict stays reserved against new claims | The running release checks all stored numbers (section 3), proven by its tests; each conflict is listed under A3 and A4 |
| Invalid legacy values and conflicts explicitly reported | A report by **account ID and finding type** (A1, A3, A4), attached to the activation request |
| Nothing unresolved is presented as resolved | The report states each such finding as **unresolved** |
| Old web instances, workers and background processes stopped | Confirmed, again if anything was deployed since gate 3 |
| Approval | Gate 7 |

The activation command runs the audit itself, refuses if A2, A5 or A6 is not zero, and prints the unresolved findings by account ID and type. Activating does not close, accept or except any of them.

### 6.3 Final acceptance

A clean final audit must show **all** of the following:

| Rule | Audit result |
|---|---|
| No normalized duplicate numbers | A4 = 0, or excepted by account ID |
| No missing canonical values for valid, eligible numbers | A2 = 0 |
| No unresolved conflicts | A3 = 0, or excepted by account ID |
| No source and canonical mismatches | A5 = 0 and A6 = 0 |
| No invalid legacy values | A1 = 0, **unless the Project Manager has explicitly approved a specific exception** |

"Valid, eligible number" means any valid Philippine mobile number on any account, active or inactive, regardless of SMS consent.

Final acceptance requires every conflict and invalid value to be **resolved, or covered by an explicit Project Manager exception that identifies the account IDs**. An exception names the environment, the account IDs, the finding type, the reason, the approver and the date. It covers only those records; a new finding fails the audit again. Where an exception covers a conflict, the corresponding A3 and A4 entries are excepted for those accounts only, and uniqueness must not be reported as guaranteed for them.

Activation with unresolved findings is **not** final acceptance.

Until final acceptance, uniqueness across all accounts must not be reported as guaranteed. Afterwards, repeat the audit after each deploy, rollback, data load or manual database work, and periodically.

## 7. Deployment compatibility plan

### 7.1 There is always an interval

`build.sh` no longer runs `migrate` (since December 5, 2026). The migration is applied by an authorized operator as a release step, and it must be applied **before** the new code serves traffic, because new code cannot run against the old schema (7.2). Old code can run against the new schema while canonical values are empty, so the order is: apply `0017` with old code still serving, then deploy the new code. Two ways, chosen by the owner when authorizing the release:

1. **One-time pre-deploy command** in the Render dashboard for this release only, `python manage.py migrate accounts 0017`, removed again afterwards. Render runs it with the new build before switching traffic.
2. **Maintenance window:** stop serving user traffic, deploy, apply the migration in the Render Shell following `DEPLOYMENT_RELEASE_PROCEDURE.md` steps 3 to 7, then resume.

How the hosting service switches from the old release to the new one is **unverified**.

### 7.2 Ordering and old code

| Combination | Safe? |
|---|---|
| Old code, old schema | Today |
| Old code, new schema | Yes **while canonical values are empty** |
| New code, new schema | Yes |
| New code, old schema | **No.** User queries would select a missing column |

The migration and the compatible code ship **in one release**, which excludes `driver/0051`. They have separate approvals (gates 1 and 2). Because the migration must be applied before the new code serves (7.1), **both are needed before anything is deployed**.

| Old code action | No claim on the account | Claim on the account |
|---|---|---|
| Reads users | Unaffected | Unaffected |
| Creates an account | Column defaults to `NULL` | Not applicable |
| Saves unrelated fields | Column untouched | Claim untouched |
| Changes the number | Stays unclaimed | **Stale claim** |
| Clears the number | Allowed | **Rejected by the check constraint**, shown as a server error |

Old code may also add invalid or duplicate numbers during the interval; the release currently hosted may predate the Stage 2 validation (not verified). This is why shutdown verification precedes population.

### 7.3 One-way activation

Activation is recorded in one persistent **activation control row** (decision G1). The project uses a similar pattern for the notification cutover.

**The row**

- The schema migration creates **exactly one** row, initially **OFF**. This is the approved exception to the no-data-row design.
- The database should prevent a second row (for example a fixed key with a check constraint). The code still verifies the count.
- **A missing or duplicated row fails closed.** It is never read as OFF. Phone-number writes and activation are refused with an error, and nothing recreates the row automatically.
- The lock is required **only** to create, change or clear a phone number. Unrelated account saves do not take it.

**Coordination**

- Every approved phone-number write path, including the population command, and the activation operation use the **same row and the same transaction boundary**.
- A write locks and inspects the row **before proceeding**, and holds the lock until its transaction commits or rolls back. `save()` opens a transaction if the caller has none.
- Activation takes the same lock. It therefore waits for earlier in-flight writes, and blocks new phone changes while its final audit and transition run in that transaction.
- Take this lock before other row locks in the same transaction, to avoid deadlocks. Verify the order on every path.
- Phone writes are serialized as a result, so the locked transaction is kept short: no uploads or unrelated network or file work (section 5). The lock, duplicate check and both column writes stay in the same transaction; transaction safety is never weakened to shorten it.

**Engines**

- **Production concurrency guarantees require PostgreSQL row locking.** SQLite `select_for_update()` is not an equivalent mechanism, and no production-equivalent guarantee is claimed for SQLite.
- No alternative lock mechanism is part of this design.
- Old code takes no lock, so gate 3 is still required.

**State**

- **Permanent.** The only operation turns it on; it cannot be switched OFF. No setting, environment variable, admin screen or command turns it off, and rolling back code does not change it. Someone with direct database access could still alter it; that is prohibited and cannot be prevented by the application.
- **Before activation:** saving a number creates no claim for a previously unclaimed account; only the approved population command does. An account that already holds a claim has it moved to its new valid number in the same statement as the number, and cleared if the number is removed (4.1).
- **After activation:** every new or changed valid number receives a canonical claim.
- **Required:** pause phone-number changes from the final population through activation. The lock covers only the activation operation itself; numbers changed earlier on unclaimed accounts reappear as A2 and activation refuses until population is repeated.

### 7.4 Safeguards for the migration release step

| Safeguard | How |
|---|---|
| Additive and safe for old code | Nullable column, two constraints, control table. No existing column changes. All user rows start `NULL`, so existing duplicates cannot fail it |
| No population, no activation | The **only** row written is the single OFF control row (G1). No user row is written and no other data operation is allowed; verify by reviewing the migration before gate 1 closes |
| A failed migration stops the release | With a pre-deploy command, a failure stops the deploy before traffic switches (Render's behavior unverified). In a maintenance window, the operator stops and does not resume traffic on the new code |
| Everything the release step will apply is reviewed | Before gate 2, list unapplied migrations for the target (`migrate --plan`) and review each one |
| No automatic migration | `build.sh` runs no migrations (December 5, 2026). A one-time pre-deploy command, if used, is removed after this release |
| Future destructive or data-changing migrations | Separate PM review before they reach a branch that deploys |
| Reversal | Irreversible in migration code (7.5) |
| Rollback | Never reverses the migration, removes the unique constraint or clears canonical values |

**`driver/0051` is excluded from this release.** `driver/migrations/0051_backfill_schedule_default_team.py` is untracked and writes to collection schedules. It is not to be modified, staged, applied or included here, and needs its own review and authorization.

- Assemble the release from a named-file manifest; never stage the whole working tree. **Stop if `driver/0051` appears.** The tree also holds other uncommitted work, including unrelated changes in `settings.py`, which needs the same care.
- No migration in this release may depend on `driver/0051`.
- Before gate 2, confirm that the release contents and the target's migration plan do not include it. If they do, stop.

Also outside this change but affecting any deploy: the old `build.sh` created demo accounts with repository-stored passwords. It is corrected in the working tree (December 5, 2026, not yet deployed); demo accounts already on the hosted database are a separate matter.

### 7.5 Rollback

**Rule: rollback changes code only. It never reverses the migration, drops the column or constraints, clears claims or disables activation.** Doing so would discard reservations and let numbers be claimed twice with nothing reporting it.

**The boundary is the first canonical value populated (gate 5), not activation.** A population run that stops part way has crossed it. It is permanent: it still applies if claims are later removed by ordinary user changes.

| State | Rollback |
|---|---|
| No canonical value ever populated | The previous release may be redeployed. Confirm claims are zero first, and repeat gate 3 before any later population |
| **First canonical value populated**, activation off | Any version that does not maintain both fields atomically is **prohibited** |
| Activated | Same prohibition |
| Fault in claim maintenance | Pause phone-number changes, or the service, and fix forward |

There is no emergency exception. **Recovery is fix-forward.** Do not reverse the schema migration, drop the uniqueness constraint, clear canonical values or disable activation as an emergency workaround.

The minimum rollback version must be recorded (commit or release identifier) when gate 2 passes, after its tests show it meets the definition in section 1.

**Correcting a claim** is never automatic and never part of rollback. It needs explicit approval, a backup and a record of the account IDs.

### Irreversible schema migration (decision G4)

A normal reverse migration must not be able to remove the canonical field, the uniqueness constraint or the activation record.

- The operation that inserts the control row is a `RunPython` with **no reverse function**, placed **last** in the migration's operations. Django therefore meets it before any schema operation when reversing.
- In the installed Django 4.2.30 source, `Migration.unapply` checks every operation for reversibility and raises `IrreversibleError` before reversing any of them. The ordering is kept as required and does not depend on that check alone. This was read, not run.
- Keep all of these schema operations and the insert in this one migration.
- Test on a disposable database: reversal raises, and the field, constraints and row remain.

**What this does not prevent:** `migrate --fake`, manual SQL or editing the migration. Reversing to an earlier point may also unapply **later** migrations before reaching this one and stopping. All of these are prohibited by policy for recovery.

The irreversibility applies as soon as the migration is applied. The version restriction in the table above still begins at the first canonical value.

### 7.6 Deployment failure after the migration has applied

Examples: the deploy fails after a pre-deploy migration, or the new instances do not start.

1. Leave the schema in place. **Do not reverse the migration.**
2. Confirm which release is serving and that registration and profile saves work.
3. On the first release, confirm claims are zero and exactly one control row exists, OFF.
4. Confirm the migration state with `showmigrations`.
5. Fix the cause and redeploy. Applied migrations are not run again.
6. Run the audit after the successful switch.

Once any canonical value has been populated, the release that keeps serving must be at or above the minimum rollback version.

If the migration itself fails, the release stops. A normal migration on PostgreSQL or SQLite is expected to roll back completely; check before retrying. A concurrent, non-atomic index build can leave an invalid index that must be removed first.

### 7.7 Population command

- Dry run unless an explicit flag is given.
- Writing is refused unless A5 and A6 are zero. It is run only with gate 5 approval, after old processes are stopped.
- **Only fills empty claims.** Never changes or clears an existing one; never edits `phone_number`.
- Claims a number only when exactly one account holds its canonical form.
- Skips conflicting, invalid and blank records.
- Writes one row at a time, in a transaction that locks the control row first and then the user row, only if `phone_number` is still what was read.
- Reports an integrity error as a conflict and continues.
- Prints counts and account IDs only; safe to repeat. A partial run is simply run again.

### 7.8 Final implementation sequence

Each environment is approved separately. A gate does not open the next one.

| Gate | Step | Writes | Exit condition | PM approval |
|---|---|---|---|---|
| Entry | Authorization to implement; hosted preflight (blocked today) | None | Build and tests complete, including PostgreSQL concurrency | **Required** |
| 1 | **Schema migration** reviewed | None until deployed | Additive; irreversible; the single OFF control row is the only data written | **Required** |
| 2 | **Compatible application release** (applies gate 1) | Schema | Deployed without `driver/0051`; migration state confirmed; synchronization of both fields tested on every write path; minimum rollback version recorded; claims zero; exactly one control row, OFF | **Required** |
| 3 | **Old instances and workers stopped** | None | Written confirmation covering web instances, workers, scheduled jobs, shells and one-off processes | Sign-off |
| 4 | **Dry-run population and conflict review** | None | A1 to A6 reviewed; conflicts assigned to people | Access to that environment |
| 5 | **Approval for canonical population**, then run it. **Rollback boundary starts at the first value written** | `phone_canonical` only | Conditions in 6.1 met | **Required** |
| 6 | **Integrity audit** | None | A2, A5, A6 zero; remaining A1, A3, A4 reported by account ID and finding type as unresolved | Review |
| 7 | **Approval for one-way activation**, then activate | Control row, OFF to ON (permanent) | Conditions in 6.2 met | **Required** |
| 8 | **Post-activation verification** | None | Audit; registration and phone updates checked; A5, A6 zero. Final acceptance only if 6.3 passes | Sign-off |

Conflict resolution is done by people, with the affected users, and may happen at any point after gate 4. It is a separate approval for any change to a phone number. Repeat population (gate 5) and the audit after resolutions.

## 8. Database engines

| Topic | SQLite (development) | PostgreSQL (production, assumed) |
|---|---|---|
| Several `NULL` claims | Allowed | Allowed |
| Adding constraints | Table rebuilt; back up first | Locks while building |
| Concurrency | `select_for_update()` locks no rows; **no equivalent guarantee** | Row locking on the control row; required for guarantees and tests |
| Violation identified by | Column in message | Constraint name |

At the local size (115 accounts) index build time is negligible. Production size is unknown; a large table would call for building the index concurrently in a non-atomic migration.

## 9. Other tests for implementation

Behavior before and after activation, including claimed accounts before activation (every write path maintains or moves the existing claim, or atomically rejects) and unclaimed accounts before activation (no write path creates a claim), activation refusing on A2, A5 or A6 and reporting unresolved findings, and objects loaded before population; old-style writes (that omit the column) against the new schema; equivalent formats collide; conflicted numbers rejected on all four paths while unclaimed; unchanged legacy values untouched; stale full saves do not erase a claim; `update_fields` handling; guarded bulk operations raise; check constraint; violation translation, with unrelated integrity errors not swallowed; audit categories with no numbers in output; population repeatable, filling empty claims only and never editing `phone_number`.

Also required (Revisions 6 to 8):

- Control row: created once and OFF by the migration; missing or duplicated fails closed; cannot be turned OFF.
- `save()` validation: new and changed invalid numbers rejected; legacy invalid values preserved on unrelated saves; clearing clears both columns; registration still requires a number.
- `save()` duplicate check against stored numbers and canonical values, for claimed, unclaimed, conflicting, inactive and mismatched holders.
- Manager-based `create_user`; interactive and non-interactive `createsuperuser` with valid, blank, invalid and duplicate input: clear messages, non-zero exit on error, no traceback; the uniqueness `IntegrityError` translated and unrelated ones re-raised.
- Partial saves, deferred fields and instances not loaded from the database; no lock on unrelated saves.
- Combined phone and picture update, through Profile/self-service and Django Admin: no storage operation occurs while the control row lock is held; failed writes preserve the previous picture; new uploads are cleaned up; a failed cleanup does not hide the original error; the previous picture is never deleted, and a submitted stored reference is rejected (5.1).
- An update of an existing object whose row is missing fails and inserts nothing; deliberate explicit-primary-key inserts are verified separately (4.1).
- PostgreSQL concurrent phone changes and activation (section 5).
- Migration reversal is refused (7.5).

**Existing tests (decision G3).** Approved: update the seven lines that use bulk updates the guard will block (6 in `accounts/tests_phone.py`, 1 in `sms/tests.py`). Prefer ordinary model saves. Where a test genuinely needs invalid, legacy or otherwise exceptional database state, which `save()` validation, its duplicate check or normal behavior would not produce, a clearly named **test-only** helper may set it up. It lives in test code. No production bypass is added and the production guard is not weakened.

If the normalizer's rules change later, re-run the audit.

## 10. Open items

### 10.1 Needs separate authorization

- Implementation of this proposal.
- Review of `driver/0051`, outside this release.

The earlier questions on the rollback boundary, synchronization before activation, activation with unresolved findings, `driver/0051` and readiness gaps G1 to G4, including whether `save()` rejects invalid numbers and how `createsuperuser` receives a phone number, are decided (sections 1 and 3).

### 10.2 Depend on hosted findings

Whether conflicts or invalid values exist and how many; who resolves them and when; any exception; index build method; actual database engine and version; which workers, scheduled jobs or outside processes write user records.

### 10.3 Outstanding release blockers

These are separate from G1 to G4 and are **not** resolved by them.

| Blocker | State |
|---|---|
| No committed release baseline for SMS Stage 1 and 2 | Baseline prepared and tested in the isolated worktree; the implementation is now merged into the main working tree, uncommitted. Committing needs authorization |
| The separated Stage 1 and 2 subset has not passed its own complete test run | Done in the isolated worktree (December 4, 2026) |
| `build.sh` creates demo accounts with repository-stored credentials | Corrected in the working tree (December 5, 2026), not yet deployed |
| Hosted database contents, deployed version, deployment draining, background processes and shell access | Unverified |
| Hosted deployment switch-over behavior | Unverified and untested |

## 11. Limits

- No proof that a number belongs to its holder. Someone can claim another person's number first. Verification and consent are later stages.
- The database cannot detect a wrong claim written around the application.
- Nothing here is tested. Statements about Django and database behavior should be confirmed during implementation. Hosted switch-over behavior is unverified.
