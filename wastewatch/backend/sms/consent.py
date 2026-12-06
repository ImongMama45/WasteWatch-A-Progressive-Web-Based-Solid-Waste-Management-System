"""
SMS consent.

There is no approved consent mechanism, so the only production policy denies
everyone. Accepting the terms of service and having a phone number are not consent.
"""


class DenyAllConsentPolicy:
    def has_consent(self, user, phone_number):
        """`phone_number` is the normalized number consent would have to cover."""
        return False
