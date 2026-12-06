from django.core.management.base import BaseCommand, CommandError

from accounts.phone_claims import audit, format_audit


class Command(BaseCommand):
    help = 'Read-only phone uniqueness audit. Prints counts and account IDs only.'

    def handle(self, *args, **options):
        result = audit()
        self.stdout.write(format_audit(result))
        if result['control'] == 'invalid':
            raise CommandError('The control row is missing or duplicated.')
        if result['A5'] or result['A6']:
            raise CommandError('Source and claim mismatches found (A5/A6).')
