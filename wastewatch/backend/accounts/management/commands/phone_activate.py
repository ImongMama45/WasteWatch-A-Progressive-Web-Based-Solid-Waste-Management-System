from django.core.management.base import BaseCommand, CommandError

from accounts.phone_claims import (
    ActivationRefused, PhoneControlError, activate, activation_blockers, audit, format_audit,
)


class Command(BaseCommand):
    help = (
        'Permanently activate canonical phone claims. Dry run unless --execute is given. '
        'Executing needs gate 7 approval. There is no way to switch it off.'
    )

    def add_arguments(self, parser):
        parser.add_argument('--execute', action='store_true', help='Activate (approved runs only).')

    def report_unresolved(self, result):
        for code in ('A1', 'A3'):
            for pk in result[code]:
                self.stdout.write(f'UNRESOLVED {code}: account ID {pk}')
        for ids in result['A4']:
            self.stdout.write(f'UNRESOLVED A4: account IDs {ids}')

    def handle(self, *args, **options):
        if not options['execute']:
            result = audit()
            self.stdout.write(format_audit(result))
            self.report_unresolved(result)
            if result['control'] == 'invalid':
                raise CommandError('The control row is missing or duplicated.')
            blockers = activation_blockers(result)
            self.stdout.write(
                'DRY RUN: not activated. ' +
                (f'Blocked by {", ".join(blockers)}.' if blockers else 'No blocking findings.'))
            return
        try:
            already, result = activate()
        except (ActivationRefused, PhoneControlError) as exc:
            if getattr(exc, 'result', None):
                self.report_unresolved(exc.result)
            raise CommandError(str(getattr(exc, 'detail', exc)))
        self.report_unresolved(result)
        self.stdout.write('Already activated.' if already else 'Activated.')
