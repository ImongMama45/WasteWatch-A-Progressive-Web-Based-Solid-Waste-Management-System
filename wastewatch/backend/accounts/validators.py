"""
accounts/validators.py
----------------------
Validation and normalization helpers for user account information.
"""

import re
from django.contrib.auth import get_user_model
from rest_framework import serializers

# Accepts:
#  - +639171234567
#  - 639171234567
#  - 09171234567
#  - 9171234567
# with optional spaces, dashes, or parentheses
# [0-9], not \d: \d also matches non-ASCII digits.
PH_PHONE_REGEX = re.compile(r'(?:\+?63|0)?9[0-9]{9}')


def normalize_ph_phone(value: str) -> str:
    """
    Cleans and normalizes a Philippine mobile number into +639XXXXXXXXX format.
    Raises serializers.ValidationError if invalid.
    """
    if not value:
        return ''

    # Strip whitespace, dashes, parens
    cleaned = re.sub(r'[\s\-\(\)\.]', '', str(value).strip())

    if not PH_PHONE_REGEX.fullmatch(cleaned):
        raise serializers.ValidationError(
            'Please enter a valid Philippine mobile number (e.g. 09171234567 or +639171234567).'
        )

    # Standardize to +639XXXXXXXXX
    if cleaned.startswith('+63'):
        return cleaned
    elif cleaned.startswith('63'):
        return f'+{cleaned}'
    elif cleaned.startswith('0'):
        return f'+63{cleaned[1:]}'
    elif cleaned.startswith('9'):
        return f'+63{cleaned}'

    return cleaned



PHONE_TAKEN_MESSAGE = 'This mobile number is already registered to an account.'


def ensure_phone_available(normalized, account_pk=None, using=None):
    """
    Raise if an account other than `account_pk` holds the same number.

    `normalized` is +639XXXXXXXXX. Older records may hold the number in another
    format, so those are normalized for comparison and left as stored. Another
    account's canonical claim also reserves the number, even if its stored
    number disagrees.

    On its own this is advisory. User.save() repeats it under the control row
    lock, and the database constraint is the final authority for claims.
    """
    accounts = get_user_model()._base_manager.all()
    if using:
        accounts = accounts.using(using)
    if account_pk is not None:
        accounts = accounts.exclude(pk=account_pk)
    if accounts.filter(phone_canonical=normalized).exists():
        raise serializers.ValidationError(PHONE_TAKEN_MESSAGE)
    others = accounts.exclude(phone_number='')
    if others.filter(phone_number=normalized).exists():
        raise serializers.ValidationError(PHONE_TAKEN_MESSAGE)

    older = others.exclude(phone_number__regex=r'^\+639[0-9]{9}$')
    for stored in older.values_list('phone_number', flat=True).iterator():
        try:
            same = normalize_ph_phone(stored) == normalized
        except serializers.ValidationError:
            continue
        if same:
            raise serializers.ValidationError(PHONE_TAKEN_MESSAGE)


def clean_phone_change(value, current=None, account_pk=None):
    """
    Validate a submitted phone number for an account.

    `current` is the stored value of an existing account. Resubmitting it
    unchanged keeps it as it is, so stored records are never rewritten and an
    older value does not block unrelated edits. Any new value is validated,
    normalized and refused if another account holds it. An empty value clears
    the number.
    """
    if current is not None and value == current:
        return value
    normalized = normalize_ph_phone(value)
    if normalized:
        ensure_phone_available(normalized, account_pk)
    return normalized
