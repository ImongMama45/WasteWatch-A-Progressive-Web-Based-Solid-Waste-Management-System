"""The single decision on whether an SMS may be handed to a gateway."""

from dataclasses import dataclass, field
from enum import Enum

from django.conf import settings

from .consent import DenyAllConsentPolicy
from .phone import to_e164_ph_mobile


class Reason(str, Enum):
    ELIGIBLE = 'eligible'
    SMS_DISABLED = 'sms_disabled'
    EMPTY_MESSAGE = 'empty_message'
    RECIPIENT_UNAVAILABLE = 'recipient_unavailable'
    PHONE_MISSING = 'phone_missing'
    PHONE_INVALID = 'phone_invalid'
    CONSENT_MISSING = 'consent_missing'
    NOT_ALLOWLISTED = 'not_allowlisted'


@dataclass(frozen=True)
class Eligibility:
    reason: Reason
    # Excluded from repr so it cannot reach logs or tracebacks by accident.
    phone_number: str = field(default='', repr=False)

    @property
    def eligible(self):
        return self.reason is Reason.ELIGIBLE


def sms_enabled():
    # Identity check: a string such as "False" or "yes" must not enable sending.
    return getattr(settings, 'SMS_ENABLED', False) is True


def check_eligibility(user, consent_policy=None):
    """
    Evaluate `user` as given. Callers that send must pass a freshly loaded user;
    SmsService does.
    """
    if not sms_enabled():
        return Eligibility(Reason.SMS_DISABLED)
    if user is None or not user.is_active:
        return Eligibility(Reason.RECIPIENT_UNAVAILABLE)

    raw = (user.phone_number or '').strip()
    if not raw:
        return Eligibility(Reason.PHONE_MISSING)
    phone_number = to_e164_ph_mobile(raw)
    if phone_number is None:
        return Eligibility(Reason.PHONE_INVALID)

    if not _has_consent(consent_policy or DenyAllConsentPolicy(), user, phone_number):
        return Eligibility(Reason.CONSENT_MISSING)

    if getattr(settings, 'SMS_SANDBOX_ALLOWLIST_ONLY', True) is not False:
        if phone_number not in _allowlist():
            return Eligibility(Reason.NOT_ALLOWLISTED)

    return Eligibility(Reason.ELIGIBLE, phone_number)


def _has_consent(policy, user, phone_number):
    try:
        return policy.has_consent(user, phone_number) is True
    except Exception:
        return False


def _allowlist():
    entries = getattr(settings, 'SMS_SANDBOX_ALLOWLIST', ())
    if not isinstance(entries, (list, tuple, set, frozenset)):
        return frozenset()
    return frozenset(filter(None, (to_e164_ph_mobile(entry) for entry in entries)))
