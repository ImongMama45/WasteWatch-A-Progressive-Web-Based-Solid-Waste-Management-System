"""Philippine mobile normalization for SMS, built on the existing account validator."""

import re

from rest_framework.exceptions import ValidationError

from accounts.validators import normalize_ph_phone

_E164_PH_MOBILE = re.compile(r'\+639[0-9]{9}')


def to_e164_ph_mobile(value):
    """
    Return +639XXXXXXXXX, or None when the value is empty or not a PH mobile number.

    The result is checked again as a second safeguard: only ASCII +639XXXXXXXXX
    may reach a gateway, whatever the shared validator accepts.
    """
    try:
        normalized = normalize_ph_phone(value)
    except ValidationError:
        return None
    return normalized if _E164_PH_MOBILE.fullmatch(normalized) else None
