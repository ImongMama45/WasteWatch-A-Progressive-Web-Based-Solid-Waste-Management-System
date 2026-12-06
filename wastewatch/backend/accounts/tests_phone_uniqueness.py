"""
Phone uniqueness (proposal Revision 9). All numbers are invented.

PostgreSQL row locking and races are in tests_phone_concurrency.py.
"""

import io
from importlib import import_module
from unittest import mock

import cloudinary
from cloudinary import CloudinaryResource
from django.contrib import admin
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.core.files.uploadedfile import SimpleUploadedFile
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import DatabaseError, IntegrityError, connection, migrations, transaction
from django.test import RequestFactory, TestCase
from django.urls import reverse
from rest_framework.test import APITestCase

from . import phone_claims
from .managers import PhoneBulkWriteError
from .models import Barangay, PhoneUniquenessControl
from .phone_claims import ActivationRefused, PhoneControlError, activate, audit, populate
from .tests_phone_support import remove_control_row_for_test, set_phone_state_for_test
from .validators import PHONE_TAKEN_MESSAGE

User = get_user_model()

A, B, C = '+639170000001', '+639170000002', '+639170000003'
A_FORMATS = ('09170000001', '9170000001', '639170000001', '0917-000-0001', A)
LEGACY = '12345'
PASSWORD = 'Str0ng-pass-for-tests'


def make(name, phone='', **extra):
    return User.objects.create_user(
        username=name, email=f'{name}@example.test', password=PASSWORD,
        full_name=name, phone_number=phone, **extra)


def state(user):
    return User._base_manager.filter(pk=user.pk).values_list('phone_number', 'phone_canonical').get()


def turn_on():
    activate()


class ClaimRulesTests(TestCase):
    def assertRejected(self, call):
        with self.assertRaises(ValidationError) as caught:
            with transaction.atomic():
                call()
        self.assertIn('phone_number', caught.exception.message_dict)
        return caught.exception.message_dict['phone_number']

    def test_equivalent_formats_cannot_be_claimed_twice(self):
        for activated in (False, True):
            if activated:
                User.objects.all().delete()
                turn_on()
            make(f'holder{activated}', A)
            for index, value in enumerate(A_FORMATS):
                self.assertEqual(
                    self.assertRejected(lambda: make(f'x{activated}{index}', value)),
                    [PHONE_TAKEN_MESSAGE])

    def test_duplicates_include_legacy_formats_inactive_and_conflicting_accounts(self):
        one, two = make('one'), make('two', is_active=False)
        set_phone_state_for_test(one, '0917-000-0001')
        self.assertRejected(lambda: make('new', A))
        set_phone_state_for_test(one, '')
        set_phone_state_for_test(two, '639170000001')
        self.assertRejected(lambda: make('new', A))
        set_phone_state_for_test(one, '09170000001')
        self.assertRejected(lambda: make('new', A))

    def test_duplicates_include_canonical_claims_that_disagree_with_their_source(self):
        holder = make('holder')
        set_phone_state_for_test(holder, B, A)
        self.assertRejected(lambda: make('new', A))
        self.assertRejected(lambda: make('other', B))

    def test_invalid_new_and_changed_numbers_are_rejected(self):
        self.assertRejected(lambda: make('bad', LEGACY))
        user = make('user', A)
        for value in (LEGACY, '08170000001', '---', '   '):
            user.phone_number = value
            self.assertRejected(user.save)
            self.assertEqual(state(user), (A, None))
        legacy = make('legacy')
        set_phone_state_for_test(legacy, LEGACY)
        legacy.refresh_from_db()
        legacy.phone_number = '99999'
        self.assertRejected(legacy.save)

    def test_unchanged_legacy_value_survives_unrelated_saves_without_a_lock(self):
        user = make('user')
        set_phone_state_for_test(user, LEGACY)
        fresh = User.objects.get(pk=user.pk)
        deferred = User.objects.defer('phone_number').get(pk=user.pk)
        with mock.patch.object(phone_claims, 'lock_control') as lock:
            fresh.first_name = 'a'
            fresh.save()
            deferred.first_name = 'b'
            deferred.save()
            fresh.save(update_fields=['full_name'])
            lock.assert_not_called()
        self.assertEqual(state(user), (LEGACY, None))

    def test_clearing_removes_the_claim(self):
        turn_on()
        user = make('user', A)
        self.assertEqual(state(user), (A, A))
        user.phone_number = ''
        user.save()
        self.assertEqual(state(user), ('', None))
        make('next', A)

    def test_unclaimed_account_gets_no_claim_before_activation(self):
        user = make('user', '09170000001')
        self.assertEqual(state(user), (A, None))
        user.phone_number = '09170000002'
        user.save()
        self.assertEqual(state(user), (B, None))

    def test_claimed_account_moves_its_claim_before_activation(self):
        user = make('user', A)
        populate()
        self.assertEqual(state(user), (A, A))
        user = User.objects.get(pk=user.pk)
        user.phone_number = '09170000002'
        user.save(update_fields=['phone_number'])
        self.assertEqual(state(user), (B, B))
        user.phone_number = ''
        user.save()
        self.assertEqual(state(user), ('', None))

    def test_activation_makes_saves_create_claims(self):
        old = make('old', A)
        populate()
        turn_on()
        self.assertEqual(state(make('new', B)), (B, B))
        old.refresh_from_db()
        self.assertEqual(state(old), (A, A))

    def test_stale_object_does_not_erase_a_claim_or_restore_an_old_number(self):
        user = make('user', A)
        stale = User.objects.get(pk=user.pk)
        populate()
        stale.first_name = 'x'
        stale.save()
        self.assertEqual(state(user), (A, A))
        other = User.objects.get(pk=user.pk)
        other.phone_number = B
        other.save()
        stale.save()
        self.assertEqual(state(user), (B, B))

    def test_callers_cannot_name_the_canonical_column(self):
        user = make('user', A)
        with self.assertRaises(ValueError):
            user.save(update_fields=['phone_canonical'])
        user.phone_canonical = C
        user.save()
        self.assertEqual(state(user), (A, None))

    def test_update_or_create_and_get_or_create_use_the_same_rules(self):
        make('holder', A)
        self.assertRejected(lambda: User.objects.get_or_create(
            email='g@example.test', defaults={'username': 'g', 'phone_number': A}))
        User.objects.update_or_create(email='holder@example.test', defaults={'phone_number': '09170000002'})
        self.assertEqual(User.objects.get(email='holder@example.test').phone_number, B)


class PrimaryKeyTests(TestCase):
    def test_deliberate_inserts_with_an_explicit_key_are_allowed(self):
        turn_on()
        User.objects.create(id=501, email='a@example.test', username='a', phone_number='09170000001')
        User(id=502, email='b@example.test', username='b', phone_number=B).save()
        User(id=503, email='c@example.test', username='c').save(force_insert=True)
        self.assertEqual(User.objects.filter(pk__in=(501, 502, 503)).count(), 3)
        self.assertEqual(state(User.objects.get(pk=501)), (A, A))

    def test_loaded_object_whose_row_disappeared_is_not_reinserted(self):
        for phone in ('', A):
            for change in (None, B):
                user = make('gone', phone)
                user = User.objects.get(pk=user.pk)
                pk = user.pk
                User._base_manager.filter(pk=pk).delete()
                if change:
                    user.phone_number = change
                with self.assertRaises(DatabaseError):
                    with transaction.atomic():
                        user.save()
                self.assertFalse(User._base_manager.filter(pk=pk).exists(), (phone, change))

    def test_saved_object_whose_row_disappeared_is_not_reinserted(self):
        user = make('gone', A)
        pk = user.pk
        User._base_manager.filter(pk=pk).delete()
        user.phone_number = B
        with self.assertRaises(DatabaseError):
            with transaction.atomic():
                user.save()
        self.assertFalse(User._base_manager.filter(pk=pk).exists())

    def test_constructed_object_for_an_existing_row_compares_with_the_stored_value(self):
        user = make('user')
        set_phone_state_for_test(user, LEGACY)
        built = User(pk=user.pk, email=user.email, username='user', full_name='Renamed',
                     phone_number=LEGACY, created_at=user.created_at, password=user.password)
        with mock.patch.object(phone_claims, 'lock_control') as lock:
            built.save()
            lock.assert_not_called()
        self.assertEqual(state(user), (LEGACY, None))
        self.assertEqual(User.objects.get(pk=user.pk).full_name, 'Renamed')


class BulkGuardTests(TestCase):
    def test_bulk_paths_that_skip_save_are_refused(self):
        user = make('user')
        for call in (
            lambda: User.objects.filter(pk=user.pk).update(phone_number=A),
            lambda: User.objects.filter(pk=user.pk).update(phone_canonical=A),
            lambda: User.objects.bulk_update([user], ['phone_number']),
            lambda: User.objects.bulk_create(
                [User(email='b@example.test', username='b', phone_number=A)]),
        ):
            with self.assertRaises(PhoneBulkWriteError):
                call()
        self.assertEqual(state(user), ('', None))
        self.assertEqual(User.objects.filter(pk=user.pk).update(first_name='ok'), 1)
        User.objects.bulk_create([User(email='c@example.test', username='c')])

    def test_database_enforces_uniqueness_and_the_blank_number_check(self):
        one, two = make('one'), make('two')
        set_phone_state_for_test(one, A, A)
        with self.assertRaises(IntegrityError) as caught:
            with transaction.atomic():
                set_phone_state_for_test(two, A, A)
        self.assertTrue(phone_claims.is_phone_claim_violation(caught.exception))
        with self.assertRaises(IntegrityError) as caught:
            with transaction.atomic():
                set_phone_state_for_test(two, '', B)
        self.assertFalse(phone_claims.is_phone_claim_violation(caught.exception))

    def test_unrelated_integrity_errors_are_not_translated(self):
        make('user')
        with self.assertRaises(IntegrityError):
            phone_claims.run_phone_write(
                lambda: User.objects.create(email='user@example.test', username='zzz'))


class ControlRowTests(TestCase):
    def test_migration_created_one_row_off_and_is_irreversible(self):
        self.assertEqual(list(PhoneUniquenessControl.objects.values_list('pk', 'activated')), [(1, False)])
        module = import_module('accounts.migrations.0017_phone_uniqueness')
        last = module.Migration.operations[-1]
        self.assertIsInstance(last, migrations.RunPython)
        self.assertFalse(last.reversible)

    def test_missing_row_fails_closed_and_is_not_recreated(self):
        make('existing', A)
        remove_control_row_for_test()
        existing = User.objects.get(email='existing@example.test')
        existing.phone_number = C
        with self.assertRaises(PhoneControlError):
            existing.save()
        with self.assertRaises(PhoneControlError):
            make('new', B)
        with self.assertRaises(PhoneControlError):
            activate()
        with self.assertRaises(PhoneControlError):
            populate()
        self.assertEqual(audit()['control'], 'invalid')
        make('no-phone')  # saves that concern no phone number still work
        existing.refresh_from_db()
        existing.first_name = 'still fine'
        existing.save()
        self.assertFalse(PhoneUniquenessControl._base_manager.exists())

    def test_duplicated_row_fails_closed(self):
        # The database forbids a second row, so duplication is simulated.
        two = [PhoneUniquenessControl(id=1), PhoneUniquenessControl(id=2)]
        with mock.patch.object(phone_claims, '_control_rows', return_value=two):
            with self.assertRaises(PhoneControlError):
                make('new', B)
            with self.assertRaises(PhoneControlError):
                activate()
        with self.assertRaises(IntegrityError):
            with transaction.atomic():
                PhoneUniquenessControl._base_manager.create(id=2)

    def test_activation_cannot_be_switched_off(self):
        turn_on()
        control = PhoneUniquenessControl.objects.get()
        control.activated = False
        with self.assertRaises(ValueError):
            control.save()
        with self.assertRaises(ValueError):
            control.delete()
        self.assertTrue(PhoneUniquenessControl.objects.get().activated)


class AuditPopulationActivationTests(TestCase):
    def setUp(self):
        self.good = make('good', A)
        self.invalid, self.first, self.second = make('invalid'), make('first'), make('second')
        set_phone_state_for_test(self.invalid, LEGACY)
        set_phone_state_for_test(self.first, '09170000002')
        set_phone_state_for_test(self.second, B)
        self.blank = make('blank')

    def run_command(self, name, *args):
        out = io.StringIO()
        call_command(name, *args, stdout=out)
        return out.getvalue()

    def assertNoPersonalData(self, text):
        for secret in ('917', LEGACY, '@', 'example'):
            self.assertNotIn(secret, text)

    def test_audit_categories(self):
        result = audit()
        self.assertEqual(result['A1'], [self.invalid.pk])
        self.assertEqual(result['A2'], [self.good.pk])
        self.assertEqual(result['A3'], [self.first.pk, self.second.pk])
        self.assertEqual(result['A4'], [[self.first.pk, self.second.pk]])
        self.assertEqual((result['A5'], result['A6'], result['claimed']), ([], [], []))
        output = self.run_command('phone_report')
        self.assertIn(f'[{self.good.pk}]', output)
        self.assertNoPersonalData(output)

    def test_mismatched_and_malformed_claims_stop_audit_and_population(self):
        set_phone_state_for_test(self.blank, C, 'bad')
        result = audit()
        self.assertEqual((result['A5'], result['A6']), ([self.blank.pk], [self.blank.pk]))
        for name, args in (('phone_report', ()), ('phone_populate', ('--execute',))):
            with self.assertRaises(CommandError):
                self.run_command(name, *args)
        with self.assertRaises(ActivationRefused):
            populate()
        self.assertEqual(state(self.good), (A, None))

    def test_population_is_a_dry_run_by_default(self):
        output = self.run_command('phone_populate')
        self.assertIn('DRY RUN', output)
        self.assertNoPersonalData(output)
        self.assertFalse(User.objects.filter(phone_canonical__isnull=False).exists())

    def test_population_fills_only_unambiguous_claims_and_is_repeatable(self):
        output = self.run_command('phone_populate', '--execute')
        self.assertNoPersonalData(output)
        self.assertEqual(state(self.good), (A, A))
        for user, number in ((self.invalid, LEGACY), (self.first, '09170000002'), (self.second, B)):
            self.assertEqual(state(user), (number, None))
        self.assertEqual(populate()['claimed'], [])

    def test_activation_needs_the_explicit_option_and_no_claimable_leftovers(self):
        self.assertIn('Blocked by A2', self.run_command('phone_activate'))
        with self.assertRaises(CommandError):
            self.run_command('phone_activate', '--execute')
        self.assertFalse(PhoneUniquenessControl.objects.get().activated)
        populate()
        self.assertIn('DRY RUN', self.run_command('phone_activate'))
        self.assertFalse(PhoneUniquenessControl.objects.get().activated)

    def test_activation_proceeds_and_reports_unresolved_findings(self):
        populate()
        output = self.run_command('phone_activate', '--execute')
        self.assertIn(f'UNRESOLVED A1: account ID {self.invalid.pk}', output)
        self.assertIn(f'UNRESOLVED A4: account IDs [{self.first.pk}, {self.second.pk}]', output)
        self.assertIn('Activated.', output)
        self.assertNoPersonalData(output)
        self.assertEqual(state(self.first), ('09170000002', None))
        with self.assertRaises(ValidationError):
            make('late', B)  # the conflicted number stays reserved
        self.assertIn('Already activated.', self.run_command('phone_activate', '--execute'))


class TTY(io.StringIO):
    def isatty(self):
        return True


class CreateSuperuserTests(TestCase):
    def run_command(self, interactive, *args, answer='', env=None):
        environ = {'DJANGO_SUPERUSER_PASSWORD': PASSWORD, **(env or {})}
        base = ['--email=root@example.test', '--username=root', '--full_name=Root', *args]
        prompts = []

        def fake_input(prompt=''):
            prompts.append(prompt)
            return answer

        with mock.patch.dict('os.environ', environ), \
                mock.patch('builtins.input', fake_input), \
                mock.patch('getpass.getpass', return_value=PASSWORD):
            if not interactive:
                base.append('--noinput')
            call_command('createsuperuser', *base, stdin=TTY(), stdout=io.StringIO(), stderr=io.StringIO())
        return [p for p in prompts if 'Phone' in p]

    def root(self):
        return User.objects.filter(email='root@example.test').first()

    def assertRefused(self, interactive, *args, text, **kwargs):
        with self.assertRaises(CommandError) as caught:
            self.run_command(interactive, *args, **kwargs)
        self.assertIn(text, str(caught.exception))
        self.assertIsNone(self.root())

    def test_phone_is_not_a_required_field(self):
        self.assertNotIn('phone_number', User.REQUIRED_FIELDS)

    def test_interactive_valid_and_blank(self):
        self.assertEqual(len(self.run_command(True, answer='09170000001')), 1)
        self.assertEqual(self.root().phone_number, A)
        self.root().delete()
        self.run_command(True, answer='', env={'DJANGO_SUPERUSER_PHONE_NUMBER': B})
        self.assertEqual(self.root().phone_number, '')  # the variable is non-interactive only

    def test_interactive_argument_skips_the_prompt(self):
        self.assertEqual(self.run_command(True, '--phone_number=09170000001'), [])
        self.assertEqual(self.root().phone_number, A)

    def test_interactive_invalid_and_duplicate(self):
        self.assertRefused(True, answer=LEGACY, text='valid Philippine mobile')
        make('holder', A)
        self.assertRefused(True, answer='09170000001', text=PHONE_TAKEN_MESSAGE)

    def test_non_interactive_valid_and_blank(self):
        self.run_command(False)
        self.assertEqual(self.root().phone_number, '')
        self.root().delete()
        self.run_command(False, env={'DJANGO_SUPERUSER_PHONE_NUMBER': '09170000002'})
        self.assertEqual(self.root().phone_number, B)
        self.root().delete()
        self.run_command(False, '--phone_number=09170000001',
                         env={'DJANGO_SUPERUSER_PHONE_NUMBER': B})
        self.assertEqual(self.root().phone_number, A)

    def test_non_interactive_invalid_and_duplicate(self):
        self.assertRefused(False, f'--phone_number={LEGACY}', text='valid Philippine mobile')
        make('holder', A)
        self.assertRefused(False, env={'DJANGO_SUPERUSER_PHONE_NUMBER': '09170000001'},
                           text=PHONE_TAKEN_MESSAGE)

    def test_constraint_violation_is_reported_and_unrelated_errors_are_not(self):
        turn_on()
        make('holder', A)
        with mock.patch('accounts.validators.ensure_phone_available'):
            self.assertRefused(False, f'--phone_number={A}', text=PHONE_TAKEN_MESSAGE)
        with mock.patch.object(User, 'save', side_effect=IntegrityError('something else')):
            with self.assertRaises(IntegrityError):
                self.run_command(False)

    def test_missing_control_row_is_a_message(self):
        remove_control_row_for_test()
        self.assertRefused(False, f'--phone_number={A}', text='temporarily unavailable')


class ApiAndAdminErrorTests(APITestCase):
    """A claim that slips past the application checks, as in a race."""

    def setUp(self):
        self.barangay = Barangay.objects.create(name='Test Barangay')
        turn_on()
        make('holder', A)
        self.user = make('user')
        self.boss = make('boss', role='admin', is_staff=True, is_superuser=True)
        self.bypass = [
            mock.patch('accounts.validators.ensure_phone_available'),
            mock.patch('accounts.serializers.ensure_phone_available'),
        ]
        for patcher in self.bypass:
            patcher.start()
            self.addCleanup(patcher.stop)

    def register_payload(self, **extra):
        return {
            'first_name': 'New', 'last_name': 'Person', 'email': 'new@example.test',
            'phone_number': A, 'barangay': self.barangay.pk, 'password': PASSWORD,
            'password2': PASSWORD, 'accept_terms': True, **extra,
        }

    def assertTaken(self, response):
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json(), {'phone_number': [PHONE_TAKEN_MESSAGE]})

    def test_registration(self):
        with mock.patch('accounts.api_views.send_verification_email') as send:
            self.assertTaken(self.client.post('/api/auth/register/', self.register_payload(), format='json'))
            send.assert_not_called()
        self.assertFalse(User.objects.filter(email='new@example.test').exists())

    def test_self_service_keeps_none_of_the_request(self):
        self.client.force_authenticate(self.user)
        self.assertTaken(self.client.patch(
            '/api/auth/me/', {'phone_number': A, 'first_name': 'Changed'}, format='json'))
        self.user.refresh_from_db()
        self.assertEqual((self.user.phone_number, self.user.first_name), ('', ''))

    def test_user_management_create_and_update(self):
        self.client.force_authenticate(self.boss)
        self.assertTaken(self.client.post('/api/accounts/users/', {
            'username': 'm', 'email': 'm@example.test', 'full_name': 'M', 'role': 'watcher',
            'password': PASSWORD, 'phone_number': A}, format='json'))
        self.assertTaken(self.client.patch(
            f'/api/accounts/users/{self.user.pk}/', {'phone_number': A, 'full_name': 'Z'}, format='json'))
        self.assertFalse(User.objects.filter(username='m').exists())
        self.assertEqual(User.objects.get(pk=self.user.pk).full_name, 'user')

    def test_django_admin_add_shows_a_message(self):
        self.client.force_login(self.boss)
        url = reverse('admin:accounts_user_add')
        response = self.client.post(url, {
            'username': 'added', 'email': 'added@example.test', 'full_name': 'Added', 'role': 'citizen',
            'password1': PASSWORD, 'password2': PASSWORD, 'phone_number': A}, follow=True)
        self.assertEqual(response.status_code, 200)
        self.assertIn(PHONE_TAKEN_MESSAGE, [str(m) for m in response.context['messages']])
        self.assertFalse(User.objects.filter(username='added').exists())

    def test_django_admin_change_errors_are_caught(self):
        user_admin = admin.site._registry[User]
        request = RequestFactory().post('/admin/accounts/user/1/change/')

        def failing_view(request):
            with transaction.atomic():
                set_phone_state_for_test(self.user, A, A)

        with mock.patch.object(user_admin, 'message_user') as message:
            response = user_admin._guard_phone(failing_view, request)
        self.assertEqual(response.status_code, 302)
        self.assertEqual(message.call_args.args[1], PHONE_TAKEN_MESSAGE)

    def test_django_admin_forms_have_no_picture_upload(self):
        user_admin = admin.site._registry[User]
        request = RequestFactory().get('/')
        request.user = self.boss
        for obj in (None, self.user):
            self.assertNotIn('profile_pic', user_admin.get_form(request, obj).base_fields)

    def test_missing_control_row_returns_503(self):
        remove_control_row_for_test()
        self.client.force_authenticate(self.user)
        response = self.client.patch('/api/auth/me/', {'phone_number': C}, format='json')
        self.assertEqual(response.status_code, 503)


class ProfilePictureTests(APITestCase):
    """Cloudinary is replaced; nothing leaves the machine."""

    def setUp(self):
        self.events = []
        self.barangay = Barangay.objects.create(name='Test Barangay')
        self.user = make('user')
        User._base_manager.filter(pk=self.user.pk).update(profile_pic='image/upload/v1/old.png')
        self.user.refresh_from_db()
        config = cloudinary.config()
        previous_name = config.cloud_name
        cloudinary.config(cloud_name='test-only')
        self.addCleanup(cloudinary.config, cloud_name=previous_name)
        real_lock = phone_claims.lock_control

        def upload(file, **options):
            self.events.append('upload')
            return CloudinaryResource(public_id='new', format='png', version='2',
                                      type='upload', resource_type='image')

        def destroy(public_id, **options):
            self.events.append(f'destroy {public_id}')
            return {'result': 'ok'}

        def lock(*args, **kwargs):
            self.events.append('lock')
            return real_lock(*args, **kwargs)

        self.upload = mock.patch('cloudinary.uploader.upload_resource', upload)
        self.destroy = mock.patch('cloudinary.uploader.destroy', destroy)
        for patcher in (self.upload, self.destroy, mock.patch.object(phone_claims, 'lock_control', lock),
                        mock.patch('accounts.serializers.lock_control', lock)):
            patcher.start()
            self.addCleanup(patcher.stop)

    def picture(self):
        buffer = io.BytesIO()
        from PIL import Image
        Image.new('RGB', (2, 2)).save(buffer, 'PNG')
        return SimpleUploadedFile('p.png', buffer.getvalue(), content_type='image/png')

    def stored_picture(self):
        return User.objects.get(pk=self.user.pk).profile_pic.public_id

    def patch_me(self, **data):
        self.client.force_authenticate(User.objects.get(pk=self.user.pk))
        with self.captureOnCommitCallbacks(execute=True):
            return self.client.patch('/api/auth/me/', data, format='multipart')

    def assertUploadBeforeLock(self, deleted=()):
        self.assertEqual(self.events[0], 'upload')
        self.assertIn('lock', self.events)
        self.assertEqual(self.events.count('upload'), 1)
        self.assertEqual([e for e in self.events if e.startswith('destroy')], list(deleted))

    def test_self_service_uploads_before_the_lock_and_keeps_the_old_one(self):
        response = self.patch_me(phone_number=A, profile_pic=self.picture())
        self.assertEqual(response.status_code, 200)
        self.assertUploadBeforeLock()
        self.assertEqual(self.stored_picture(), 'new')

    def test_failed_write_keeps_the_old_picture_and_removes_the_new_upload(self):
        turn_on()
        make('holder', A)
        self.events.clear()
        with mock.patch('accounts.validators.ensure_phone_available'):
            response = self.patch_me(phone_number=A, profile_pic=self.picture())
        self.assertEqual(response.status_code, 400)
        self.assertUploadBeforeLock(['destroy new'])
        self.assertEqual(self.stored_picture(), 'old')

    def test_cleanup_failure_does_not_hide_the_original_error(self):
        turn_on()
        make('holder', A)
        with mock.patch('accounts.validators.ensure_phone_available'), \
                mock.patch('cloudinary.uploader.destroy', side_effect=RuntimeError('offline')), \
                self.assertLogs('accounts.pictures', 'WARNING') as logs:
            response = self.patch_me(phone_number=A, profile_pic=self.picture())
        self.assertEqual(response.json(), {'phone_number': [PHONE_TAKEN_MESSAGE]})
        self.assertNotIn('917', ''.join(logs.output))

    def test_upload_failure_writes_nothing(self):
        with mock.patch('cloudinary.uploader.upload_resource', side_effect=RuntimeError):
            response = self.patch_me(phone_number=A, profile_pic=self.picture())
        self.assertEqual(response.status_code, 400)
        self.assertIn('profile_pic', response.json())
        self.assertNotIn('lock', self.events)
        self.assertEqual(state(self.user), ('', None))

    def test_registration_and_user_management_upload_before_the_lock(self):
        with mock.patch('accounts.api_views.send_verification_email'):
            response = self.client.post('/api/auth/register/', {
                'first_name': 'N', 'last_name': 'P', 'email': 'n@example.test', 'phone_number': A,
                'barangay': self.barangay.pk, 'password': PASSWORD, 'password2': PASSWORD,
                'accept_terms': True, 'profile_pic': self.picture()}, format='multipart')
        self.assertEqual(response.status_code, 201, response.content)
        self.assertEqual((self.events[0], self.events.count('upload')), ('upload', 1))
        self.client.logout()
        self.client.force_authenticate(make('boss', role='admin'))
        self.events.clear()
        with self.captureOnCommitCallbacks(execute=True):
            response = self.client.patch(
                f'/api/accounts/users/{self.user.pk}/',
                {'phone_number': B, 'profile_pic': self.picture()}, format='multipart')
        self.assertEqual(response.status_code, 200, response.content)
        self.assertUploadBeforeLock()
        self.events.clear()
        response = self.client.post('/api/accounts/users/', {
            'username': 'm', 'email': 'm@example.test', 'full_name': 'M', 'role': 'watcher',
            'password': PASSWORD, 'phone_number': C, 'profile_pic': self.picture()}, format='multipart')
        self.assertEqual(response.status_code, 201, response.content)
        self.assertEqual((self.events[0], self.events.count('upload')), ('upload', 1))
