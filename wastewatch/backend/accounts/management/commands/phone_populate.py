from django.core.management.base import BaseCommand, CommandError

from accounts.phone_claims import (
    ActivationRefused, PhoneControlError, audit, format_audit, populate,
)


class Command(BaseCommand):
    help = (
        'Fill empty canonical phone claims. Dry run unless --execute is given. '
        'Executing needs gate 5 approval and starts the rollback boundary.'
    )

    def add_arguments(self, parser):
        parser.add_argument('--execute', action='store_true', help='Write claims (approved runs only).')

    def handle(self, *args, **options):
        result = audit()
        self.stdout.write(format_audit(result))
        if result['control'] == 'invalid':
            raise CommandError('The control row is missing or duplicated.')
        if result['A5'] or result['A6']:
            raise CommandError('Population refused: resolve A5 and A6 first.')
        if not options['execute']:
            self.stdout.write(
                f"DRY RUN: nothing written. Eligible to claim: {len(result['A2'])} "
                f"account IDs {result['A2']}")
            return
        try:
            done = populate()
        except (ActivationRefused, PhoneControlError) as exc:
            raise CommandError(str(exc))
        self.stdout.write(f"claimed: {len(done['claimed'])} account IDs {done['claimed']}")
        self.stdout.write(f"skipped: {len(done['skipped'])} account IDs {done['skipped']}")
        for pk, reason in done['reasons'].items():
            self.stdout.write(f'SKIPPED account ID {pk}: {reason}')
