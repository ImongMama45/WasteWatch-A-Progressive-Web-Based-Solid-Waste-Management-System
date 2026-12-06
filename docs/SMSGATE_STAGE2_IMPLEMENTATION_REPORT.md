# SMSGate Stage 2 implementation report: phone-number management

Date: December 4, 2026. Branch: `codex-refactored` (uncommitted).

## Result

Registration, the self-service API, Django Admin, User Management and the Profile page now apply one phone validation rule and store valid numbers as `+639XXXXXXXXX`. The Profile page saves the contact number. No migration was needed. No stop condition was triggered.

One inconsistency remains by design and needs a decision: **only registration rejects duplicate numbers** (see "Duplicate numbers").

## Files

| File (under `wastewatch/`) | Change |
|---|---|
| `backend/accounts/validators.py` | ASCII digits only; added `clean_phone_change` |
| `backend/accounts/serializers.py` | Phone validation on `UserSerializer` and `AdminUserSerializer` |
| `backend/accounts/admin.py` | Add and change forms that validate the phone number |
| `backend/accounts/tests_phone.py` | New: 19 tests |
| `frontend/src/pages/Profile.jsx` | Saves the number, shows errors, displays the stored value |
| `frontend/src/pages/admin/UserManagement.jsx` | Phone field in the add and edit form |
| `docs/SMSGATE_STAGE2_IMPLEMENTATION_REPORT.md` (repository root) | This report |

## Shared validation and normalization

All paths use `normalize_ph_phone` in `accounts/validators.py`.

- **Accepted:** `09XXXXXXXXX`, `9XXXXXXXXX`, `639XXXXXXXXX`, `+639XXXXXXXXX`, with spaces, hyphens, parentheses or dots.
- **Stored:** `+639XXXXXXXXX`.
- **Rejected:** non-ASCII digits (previously accepted), landlines, incomplete or overlong numbers, other prefixes, other countries, text.
- Input over 20 characters is rejected, as before.

`clean_phone_change` handles edits to existing accounts:

- **A resubmitted, unchanged value is kept exactly as stored**, even if it is old or invalid. Stored records are not rewritten, and an old value does not block unrelated edits. It is validated once someone changes it.
- Any new value is validated and normalized.
- An empty value removes the number. Numbers remain optional outside registration.

The Stage 1 `sms` package was not modified. Its own ASCII check is now a second safeguard; the comment in `sms/phone.py` explaining it describes the old validator behavior and is out of date.

## Changes by entry point

**Registration.** No change to the screen or the flow. It gains the non-ASCII rejection through the shared validator. The number is still required. No consent is recorded.

**Self-service API** (`PATCH /api/auth/me/`). Now validates and normalizes, returning 400 with a `phone_number` message and saving nothing else from that request. Authentication, restricted fields and ownership are unchanged: the endpoint edits only the signed-in user.

**Django Admin.** Both the add and change forms validate and normalize, and show the error on the field. Permissions are unchanged.

**User Management.** The API validates and normalizes on create and update. The form has a new optional "Mobile Number" field. On edit, the number is sent only if changed. Errors appear in the existing error notification and the form stays open. Authorization and the protections for administrator accounts are unchanged. The user table does not show numbers.

**Profile page.**

- The number is now sent with Save, only if changed.
- After success, the view shows the stored, normalized value.
- On failure, the server's message appears in the form, editing stays open and no success message is shown. This also applies to other profile save errors, which previously showed only "Failed to update profile."
- The read-only view shows the stored number, so a cancelled edit no longer appears there.

## Duplicate numbers

Existing behavior was preserved:

| Path | Rejects a number already in use |
|---|---|
| Registration | Yes (unchanged) |
| Self-service API, Profile, User Management, Django Admin | No (unchanged) |

A user can register with their own number and then change it to one that another account holds. Adding the check elsewhere would be a new restriction, so it was not added. Normalizing on every path does make the registration check more reliable. There is still no database constraint.

## Tests

SQLite, in-memory or throwaway databases only.

| Run | Result |
|---|---|
| `manage.py test accounts sms` | 86 passed (includes the 19 new tests and the 27 Stage 1 tests) |
| `makemigrations --check --dry-run` | No changes detected |
| `node --test src/utils/__tests__/*.test.js` | 112 passed |
| `vite build` to a temporary folder | Succeeded |
| Headless Edge against an isolated server (ports 8010 and 3010) | 20 of 20 checks passed on the final run |

The browser run covered Profile (invalid, cancel, valid, reload, clear) and User Management (create and update, invalid and valid, prefill). Two earlier runs failed because of the test script: a selector that depended on text capitalization, and a seeded account lacking the required first and last names.

The new tests cover registration, self-service validation and ownership, Django Admin add and change, User Management create and update, non-ASCII and other invalid input, canonical storage, duplicate behavior, and that a registered valid number remains refused for SMS (`consent_missing`).

Not run: the full backend suite, the notification and news suites (their code did not change), PostgreSQL, a browser check of registration or of the live Django Admin pages (both covered by backend tests), and a linter.

## Confirmations

| Statement | How checked |
|---|---|
| No migrations | `makemigrations --check`; file comparison |
| No existing user data modified | Local `db.sqlite3` checksum unchanged; no bulk update code |
| Stage 1 safeguards intact | `sms/` and settings unchanged; its 27 tests pass |
| No SMSGate requests, no SMS sent | No gateway client exists; `SMS_ENABLED` was not set |
| No protected workstreams modified | Checksums of tracked and untracked, non-ignored files differ only for the files above |
| Nothing staged, committed, pushed or deployed | 0 staged; HEAD `fc6e4cb` |

## Unresolved issues and decisions for the PM

1. **Duplicate numbers:** allow shared numbers everywhere, or reject them everywhere? Rejecting reliably needs a policy and probably a migration.
2. **Ownership is not verified.** A valid number may belong to someone else. This affects the Stage 3 consent design.
3. **Existing invalid values** on hosted databases were not inspected. They are kept until edited.
4. **Profile name requirement (pre-existing):** the Profile form requires first and last name, so an account with only a full name cannot save any change, including the number, until both are filled.
5. **`CLAUDE.md` open issues** still list the phone defects. It was not edited in this stage.
6. Backend and frontend changes should be deployed together.

Stage 3 and later stages have not been started.
