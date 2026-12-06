"""
Parsing for SMS environment flags. Imported by settings.py, so no Django imports.

Anything other than the exact word that relaxes a protection keeps it in place.
"""


def parse_sms_enabled(value):
    """Enabled only for "true" (any case). Unset or unrecognized means disabled."""
    return str(value or '').strip().lower() == 'true'


def parse_sandbox_only(value):
    """Allowlist-only unless the value is exactly "false" (any case)."""
    return str(value or '').strip().lower() != 'false'


def parse_allowlist(value):
    """Comma-separated numbers. Normalization happens at eligibility time."""
    return tuple(part.strip() for part in str(value or '').split(',') if part.strip())
