"""
Phone number uniqueness.

Design: docs/SMSGATE_PHONE_UNIQUENESS_MIGRATION_PROPOSAL.md, Revision 9.

`phone_number` stays the source value. `phone_canonical` is the claim: unique
where not null, and written in the same statement as the number. One control row
records activation and serializes phone writes.

Row locking is what makes the serialization real, and it needs PostgreSQL.
SQLite ignores select_for_update(), so no equivalent guarantee exists there.

Nothing here logs or returns phone numbers; findings are account IDs only.
"""

import re

from django.core.exceptions import ValidationError
from django.db import DatabaseError, IntegrityError, connections, router, transaction
from django.utils import timezone
from rest_framework import exceptions as api_exceptions

UNIQUE_CONSTRAINT = 'uniq_user_phone_canonical'
SQLITE_VIOLATION = 'accounts_user.phone_canonical'
PHONE_FIELDS = ('phone_number', 'phone_canonical')
CANONICAL_FORM = re.compile(r'\+639[0-9]{9}')

# "The stored value is not known to this object."
UNKNOWN = object()


class PhoneControlError(api_exceptions.APIException):
    """The control row is missing or duplicated. Never read as OFF."""

    status_code = 503
    default_detail = 'Phone number changes are temporarily unavailable.'
    default_code = 'phone_control_unavailable'


class ActivationRefused(Exception):
    """`result` is the audit that refused activation, when there is one."""

    def __init__(self, message, result=None):
        super().__init__(message)
        self.result = result


# ---------------------------------------------------------------------------
# Control row
# ---------------------------------------------------------------------------

def _control_rows(using, lock):
    from .models import PhoneUniquenessControl

    rows = PhoneUniquenessControl.objects.using(using)
    if lock:
        rows = rows.select_for_update()
    return list(rows.order_by('pk')[:2])


def _single(rows):
    if len(rows) != 1:
        raise PhoneControlError()
    return rows[0]


def lock_control(using=None):
    """
    Lock the control row until the outermost transaction ends.

    Take it before any other row lock in the same transaction, and do nothing
    external (uploads, network calls) afterwards in that transaction.
    """
    from .models import PhoneUniquenessControl

    using = using or router.db_for_write(PhoneUniquenessControl)
    if not connections[using].in_atomic_block:
        raise RuntimeError('lock_control() must run inside a transaction.')
    return _single(_control_rows(using, lock=True))


# ---------------------------------------------------------------------------
# Saving a user
# ---------------------------------------------------------------------------

def known_phone(user):
    """The number this object loaded or last committed, or UNKNOWN."""
    pk, value = getattr(user, '_phone_loaded', (None, UNKNOWN))
    return value if pk == user.pk else UNKNOWN


def remember_phone(user, value):
    user._phone_loaded = (user.pk, value)


def _normalize(value):
    from .validators import normalize_ph_phone

    try:
        normalized = normalize_ph_phone(value)
    except api_exceptions.ValidationError as exc:
        raise ValidationError({'phone_number': [str(message) for message in exc.detail]})
    if not normalized:
        raise ValidationError({'phone_number': ['Please enter a valid Philippine mobile number.']})
    return normalized


def _ensure_available(normalized, account_pk, using):
    from .validators import ensure_phone_available

    try:
        ensure_phone_available(normalized, account_pk, using=using)
    except api_exceptions.ValidationError as exc:
        raise ValidationError({'phone_number': [str(message) for message in exc.detail]})


def _write(user, write, values, **kwargs):
    """Set both columns and write them in one statement; restore them on failure."""
    before = (user.phone_number, user.phone_canonical)
    user.phone_number, user.phone_canonical = values
    try:
        write(**kwargs)
    except BaseException:
        user.phone_number, user.phone_canonical = before
        raise


def _remember_after_commit(user, using):
    # Until the outermost transaction commits, the stored value is not certain.
    remember_phone(user, UNKNOWN)
    value = user.phone_number
    transaction.on_commit(lambda: remember_phone(user, value), using=using)


def _loaded_fields(user):
    deferred = user.get_deferred_fields()
    return {
        field.attname for field in user._meta.concrete_fields
        if not field.primary_key and field.attname not in deferred
    }


def save_user(user, write, force_insert=False, force_update=False, using=None, update_fields=None):
    """
    The body of User.save(). `write` is Django's own Model.save for this user.

    A new account is: no primary key, an explicit force_insert, or a newly
    constructed object whose assigned key has no row (a deliberate insert).
    Anything else is an existing account. An existing account whose row has
    disappeared fails; it is never inserted as a replacement.
    """
    model = type(user)
    using = using or router.db_for_write(model, instance=user)
    kwargs = {'force_insert': force_insert, 'force_update': force_update, 'using': using}

    if update_fields is not None:
        update_fields = set(update_fields)
        if 'phone_canonical' in update_fields:
            raise ValueError('phone_canonical is maintained by save(); do not name it.')
        if not update_fields:
            return write(update_fields=update_fields, **kwargs)

    rows = model._base_manager.using(using)
    is_new = user.pk is None or force_insert or (
        user._state.adding and not force_update and update_fields is None
        and not rows.filter(pk=user.pk).exists()
    )
    if is_new:
        if update_fields is None and user.pk is not None:
            kwargs['force_insert'] = True
        return _insert(user, write, using, update_fields, kwargs)
    return _update(user, write, using, rows, update_fields, kwargs)


def _insert(user, write, using, update_fields, kwargs):
    if not user.phone_number:
        _write(user, write, (user.phone_number, None), update_fields=update_fields, **kwargs)
        remember_phone(user, user.phone_number)
        return
    with transaction.atomic(using=using):
        control = lock_control(using)
        normalized = _normalize(user.phone_number)
        _ensure_available(normalized, user.pk, using)
        claim = normalized if control.activated else None
        _write(user, write, (normalized, claim), update_fields=update_fields, **kwargs)
    _remember_after_commit(user, using)


def _update(user, write, using, rows, update_fields, kwargs):
    # Does this save concern the phone at all? Deciding this takes no lock.
    if update_fields is not None and 'phone_number' not in update_fields:
        return write(update_fields=update_fields, **kwargs)

    fields = set(update_fields) if update_fields is not None else _loaded_fields(user)
    without_phone = fields - set(PHONE_FIELDS)

    def write_without_phone():
        if without_phone:
            return write(update_fields=without_phone, **kwargs)
        if not rows.filter(pk=user.pk).exists():
            raise DatabaseError('Save of an existing account did not match any row.')

    if 'phone_number' in user.get_deferred_fields():
        return write_without_phone()

    loaded = known_phone(user)
    if loaded is not UNKNOWN and not user._state.adding and user.phone_number == loaded:
        return write_without_phone()
    if loaded is UNKNOWN or user._state.adding:
        stored = list(rows.filter(pk=user.pk).values_list('phone_number', flat=True))
        if stored and stored[0] == user.phone_number:
            write_without_phone()
            remember_phone(user, user.phone_number)
            return

    with transaction.atomic(using=using):
        control = lock_control(using)
        current = list(
            rows.select_for_update().filter(pk=user.pk)
            .values_list('phone_number', 'phone_canonical')
        )
        if not current:
            raise DatabaseError('Save of an existing account did not match any row.')
        stored, claim = current[0]
        if user.phone_number == stored:
            write_without_phone()
        else:
            if user.phone_number:
                number = _normalize(user.phone_number)
                _ensure_available(number, user.pk, using)
                # Move an existing claim; create one only after activation.
                new_claim = number if (claim is not None or control.activated) else None
            else:
                number, new_claim = '', None
            _write(user, write, (number, new_claim),
                   update_fields=without_phone | set(PHONE_FIELDS), **kwargs)
    _remember_after_commit(user, using)


# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------

def is_phone_claim_violation(error):
    """True only for the canonical-claim uniqueness constraint."""
    if not isinstance(error, IntegrityError):
        return False
    diag = getattr(error.__cause__, 'diag', None)
    constraint = getattr(diag, 'constraint_name', None)
    if constraint:
        return constraint == UNIQUE_CONSTRAINT
    message = str(error)
    return message.startswith('UNIQUE constraint failed') and SQLITE_VIOLATION in message


def run_phone_write(write):
    """
    Run an API write in one transaction and report phone errors as field errors.
    Database errors are caught outside the atomic block; others are re-raised.
    """
    from .validators import PHONE_TAKEN_MESSAGE

    try:
        with transaction.atomic():
            return write()
    except IntegrityError as exc:
        if not is_phone_claim_violation(exc):
            raise
        # The database message can contain the number, so it is not chained.
        raise api_exceptions.ValidationError({'phone_number': [PHONE_TAKEN_MESSAGE]}) from None
    except ValidationError as exc:
        errors = getattr(exc, 'error_dict', {})
        if set(errors) != {'phone_number'}:
            raise
        raise api_exceptions.ValidationError(exc.message_dict) from None


# ---------------------------------------------------------------------------
# Audit (account IDs and counts only)
# ---------------------------------------------------------------------------

def _collect(using):
    from .models import User
    from .validators import normalize_ph_phone

    rows = list(
        User._base_manager.using(using).order_by('pk')
        .values_list('pk', 'phone_number', 'phone_canonical')
    )
    normalized, invalid, holders, claimants = {}, [], {}, {}
    for pk, number, claim in rows:
        if number:
            try:
                normalized[pk] = normalize_ph_phone(number) or None
            except api_exceptions.ValidationError:
                normalized[pk] = None
            if normalized[pk] is None:
                invalid.append(pk)
            else:
                holders.setdefault(normalized[pk], []).append(pk)
        if claim is not None:
            claimants.setdefault(claim, []).append(pk)

    claimable, conflicted, mismatched, malformed, claimed = [], [], [], [], []
    for pk, number, claim in rows:
        value = normalized.get(pk)
        if claim is not None:
            claimed.append(pk)
            if claim != value:
                mismatched.append(pk)
            if not CANONICAL_FORM.fullmatch(claim):
                malformed.append(pk)
        elif value is not None:
            if len(holders[value]) > 1 or claimants.get(value):
                conflicted.append(pk)
            else:
                claimable.append(pk)

    controls = _control_rows(using, lock=False)
    return {
        'accounts': len(rows),
        'claimed': claimed,
        'A1': invalid,
        'A2': claimable,
        'A3': conflicted,
        'A4': [ids for ids in holders.values() if len(ids) > 1],
        'A5': mismatched,
        'A6': malformed,
        'control': 'invalid' if len(controls) != 1 else ('on' if controls[0].activated else 'off'),
    }


def audit(using='default'):
    """Read-only. On PostgreSQL it runs as one read-only snapshot when it can."""
    connection = connections[using]
    outermost = not connection.in_atomic_block
    with transaction.atomic(using=using):
        if outermost and connection.vendor == 'postgresql':
            with connection.cursor() as cursor:
                cursor.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
        return _collect(using)


def format_audit(result):
    titles = {
        'A1': 'invalid source number',
        'A2': 'claim missing, claimable',
        'A3': 'claim missing, conflicted',
        'A5': 'claim does not match source',
        'A6': 'malformed claim',
    }
    lines = [
        f"accounts: {result['accounts']}",
        f"control row: {result['control']}",
        f"already claimed: {len(result['claimed'])} account IDs {result['claimed']}",
    ]
    for code, title in titles.items():
        lines.append(f'{code} {title}: {len(result[code])} account IDs {result[code]}')
    lines.append(f"A4 normalized duplicate groups: {len(result['A4'])}")
    lines += [f'  group {n}: account IDs {ids}' for n, ids in enumerate(result['A4'], 1)]
    return '\n'.join(lines)


# ---------------------------------------------------------------------------
# Population (approved gate 5; never automatic)
# ---------------------------------------------------------------------------

def _write_claim_for_population(using, pk, claim):
    """The one approved writer of a claim outside save()."""
    from .models import User

    User._base_manager.using(using).filter(pk=pk, phone_canonical__isnull=True) \
        .update(phone_canonical=claim)


def populate(using='default'):
    """
    Fill empty claims for numbers held by exactly one account. Never changes a
    number, never replaces a claim, never chooses between conflicting accounts.

    Returns claimed and skipped account IDs, and why each was skipped.
    """
    from .models import User
    from .validators import ensure_phone_available, normalize_ph_phone

    before = audit(using)
    if before['control'] == 'invalid':
        raise PhoneControlError()
    if before['A5'] or before['A6']:
        raise ActivationRefused('Population refused: resolve A5 and A6 first.')

    rows = User._base_manager.using(using)
    claimed, skipped = [], {}
    for pk in before['A2']:
        read = rows.filter(pk=pk).values_list('phone_number', flat=True).first()
        if not read:
            # Cleared or deleted since the audit: there is nothing to claim.
            skipped[pk] = 'account removed' if read is None else 'number removed'
            continue
        try:
            with transaction.atomic(using=using):
                lock_control(using)
                current = list(
                    rows.select_for_update().filter(pk=pk)
                    .values_list('phone_number', 'phone_canonical')
                )
                if not current or current[0] != (read, None):
                    skipped[pk] = 'changed meanwhile'
                    continue
                claim = normalize_ph_phone(read)
                ensure_phone_available(claim, pk, using=using)
                _write_claim_for_population(using, pk, claim)
            claimed.append(pk)
        except api_exceptions.ValidationError:
            skipped[pk] = 'invalid or duplicate number'
        except IntegrityError as exc:
            if not is_phone_claim_violation(exc):
                raise
            skipped[pk] = 'claim conflict'
    return {'claimed': claimed, 'skipped': list(skipped), 'reasons': skipped}


# ---------------------------------------------------------------------------
# Activation (approved gate 7; permanent)
# ---------------------------------------------------------------------------

def activation_blockers(result):
    """Revision 9, 6.2: only these block. A1, A3 and A4 stay unresolved."""
    return [code for code in ('A2', 'A5', 'A6') if result[code]]


def activate(using='default'):
    """
    Turn activation on, under the same lock phone writes use, auditing inside
    that transaction. Returns (already_on, audit result). There is no off.
    """
    with transaction.atomic(using=using):
        control = lock_control(using)
        result = audit(using)
        if control.activated:
            return True, result
        blockers = activation_blockers(result)
        if blockers:
            raise ActivationRefused(
                'Activation refused: ' + ', '.join(f'{c}={len(result[c])}' for c in blockers),
                result)
        control.activated = True
        control.activated_at = timezone.now()
        control.save(using=using, update_fields=['activated', 'activated_at'])
        return False, result
