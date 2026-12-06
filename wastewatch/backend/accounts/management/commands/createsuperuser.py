"""
Django's createsuperuser with an optional phone number.

`phone_number` is deliberately not in REQUIRED_FIELDS: it is never mandatory.
"""

import os

from django.contrib.auth.management.commands import createsuperuser
from django.core.management.base import CommandError
from django.db import IntegrityError

from accounts.managers import pending_superuser_phone
from accounts.phone_claims import PhoneControlError, is_phone_claim_violation
from accounts.validators import PHONE_TAKEN_MESSAGE


class Command(createsuperuser.Command):
    def add_arguments(self, parser):
        super().add_arguments(parser)
        parser.add_argument('--phone_number', help='Optional Philippine mobile number.')

    def handle(self, *args, **options):
        supplied = options.get('phone_number')

        def phone():
            if supplied is not None:
                return supplied.strip()
            if options['interactive']:
                return input('Phone number (optional, leave blank for none): ').strip()
            return os.environ.get('DJANGO_SUPERUSER_PHONE_NUMBER', '').strip()

        token = pending_superuser_phone.set(phone)
        try:
            # Django turns a ValidationError into a CommandError itself.
            return super().handle(*args, **options)
        except IntegrityError as exc:
            if not is_phone_claim_violation(exc):
                raise
            raise CommandError(PHONE_TAKEN_MESSAGE) from None
        except PhoneControlError as exc:
            raise CommandError(str(exc.detail)) from None
        finally:
            pending_superuser_phone.reset(token)
