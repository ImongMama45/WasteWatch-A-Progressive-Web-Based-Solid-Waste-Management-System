"""
Regression tests for the correction pass. All numbers and files are invented;
Cloudinary is replaced, so nothing leaves the machine.
"""

import io
from datetime import datetime
from unittest import mock

import cloudinary
from cloudinary import CloudinaryResource
from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import IntegrityError
from django.forms import MultiWidget
from django.test import TestCase
from django.urls import reverse
from rest_framework.test import APITestCase

from dumpsite.models import Dumpsite

from . import phone_claims
from .management.commands import phone_populate  # noqa: F401 - bound before any patch
from .emails import generate_password_reset_token, generate_verification_token
from .managers import PhoneBulkWriteError, PhoneControlWriteError
from .models import Barangay, PhoneUniquenessControl
from .phone_claims import activate, populate
from .tests_phone_support import set_phone_state_for_test
from .validators import PHONE_TAKEN_MESSAGE

User = get_user_model()

A, B, C = '+639170000001', '+639170000002', '+639170000003'
LEGACY = '12345'
PASSWORD = 'Str0ng-pass-for-tests'


def make(name, phone='', **extra):
    return User.objects.create_user(
        username=name, email=f'{name}@example.test', password=PASSWORD,
        full_name=name, phone_number=phone, **extra)


def state(user):
    return User._base_manager.filter(pk=user.pk).values_list('phone_number', 'phone_canonical').get()


def png(size=64):
    from PIL import Image
    buffer = io.BytesIO()
    Image.effect_noise((size, size), 50).save(buffer, 'PNG')
    return SimpleUploadedFile('p.png', buffer.getvalue(), content_type='image/png')


class PictureReferenceTests(APITestCase):
    VICTIM = 'image/upload/v7/victim_asset.jpg'
    REFERENCES = (
        VICTIM,
        'victim_asset',
        'https://res.cloudinary.com/test-only/image/upload/v7/victim_asset.jpg',
    )

    def setUp(self):
        config = cloudinary.config()
        previous = config.cloud_name
        cloudinary.config(cloud_name='test-only')
        self.addCleanup(cloudinary.config, cloud_name=previous)
        self.barangay = Barangay.objects.create(name='Test Barangay')
        self.victim, self.attacker = make('victim'), make('attacker')
        self.boss = make('boss', role='admin', is_staff=True, is_superuser=True)
        for user, value in ((self.victim, self.VICTIM), (self.attacker, 'image/upload/v1/mine.png')):
            User._base_manager.filter(pk=user.pk).update(profile_pic=value)
        uploads = mock.patch(
            'cloudinary.uploader.upload_resource',
            return_value=CloudinaryResource(public_id='fresh', format='png', version='2',
                                            type='upload', resource_type='image'))
        destroys = mock.patch('cloudinary.uploader.destroy', return_value={'result': 'ok'})
        self.upload, self.destroy = uploads.start(), destroys.start()
        self.addCleanup(uploads.stop)
        self.addCleanup(destroys.stop)

    def picture_of(self, user):
        value = User.objects.get(pk=user.pk).profile_pic
        return getattr(value, 'public_id', None) or None

    def send(self, method, url, data, as_user=None, format='multipart'):
        if as_user:
            self.client.force_authenticate(User.objects.get(pk=as_user.pk))
        with self.captureOnCommitCallbacks(execute=True):
            return getattr(self.client, method)(url, data, format=format)

    def assertRefused(self, response):
        self.assertEqual(response.status_code, 400, response.content)
        self.assertIn('profile_pic', response.json())

    def test_self_service_cannot_name_a_stored_picture(self):
        for value in self.REFERENCES:
            for format in ('json', 'multipart'):
                self.assertRefused(self.send(
                    'patch', '/api/auth/me/', {'profile_pic': value}, self.attacker, format))
        self.assertEqual(self.picture_of(self.attacker), 'mine')
        # The reported attack: a later upload must not touch anyone's file.
        response = self.send('patch', '/api/auth/me/', {'profile_pic': png()}, self.attacker)
        self.assertEqual(response.status_code, 200)
        self.destroy.assert_not_called()
        self.assertEqual(self.picture_of(self.victim), 'victim_asset')
        self.assertEqual(self.picture_of(self.attacker), 'fresh')

    def test_user_management_and_registration_cannot_name_a_stored_picture(self):
        self.assertRefused(self.send(
            'patch', f'/api/accounts/users/{self.attacker.pk}/', {'profile_pic': self.VICTIM}, self.boss))
        self.assertRefused(self.send('post', '/api/accounts/users/', {
            'username': 'm', 'email': 'm@example.test', 'full_name': 'M', 'role': 'watcher',
            'password': PASSWORD, 'profile_pic': self.VICTIM}, self.boss))
        self.client.force_authenticate(None)
        self.assertRefused(self.send('post', '/api/auth/register/', {
            'first_name': 'N', 'last_name': 'P', 'email': 'n@example.test', 'phone_number': A,
            'barangay': self.barangay.pk, 'password': PASSWORD, 'password2': PASSWORD,
            'accept_terms': True, 'profile_pic': self.VICTIM}))
        self.assertFalse(User.objects.filter(username__in=('m', 'n')).exists())
        self.assertEqual(self.picture_of(self.attacker), 'mine')
        self.upload.assert_not_called()
        self.destroy.assert_not_called()

    def test_ordinary_sized_upload_is_accepted_and_the_old_picture_is_kept(self):
        file = png(128)
        self.assertGreater(file.size, 5000)
        response = self.send('patch', '/api/auth/me/', {'profile_pic': file}, self.attacker)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertIn('fresh', response.json()['profile_pic'])
        self.destroy.assert_not_called()

    def test_clearing_keeps_the_stored_file(self):
        for url, actor, value, format in (
            ('/api/auth/me/', self.attacker, '', 'multipart'),
            ('/api/auth/me/', self.attacker, None, 'json'),
            (f'/api/accounts/users/{self.attacker.pk}/', self.boss, '', 'multipart'),
        ):
            User._base_manager.filter(pk=self.attacker.pk).update(profile_pic='image/upload/v1/mine.png')
            response = self.send('patch', url, {'profile_pic': value}, actor, format)
            self.assertEqual(response.status_code, 200, response.content)
            self.assertIsNone(self.picture_of(self.attacker), (url, value))
        self.destroy.assert_not_called()

    def test_omitted_picture_is_untouched_and_reads_are_unchanged(self):
        response = self.send('patch', '/api/auth/me/', {'first_name': 'x'}, self.attacker, 'json')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.picture_of(self.attacker), 'mine')
        listed = self.send('get', f'/api/accounts/users/{self.victim.pk}/', None, self.boss, None)
        self.assertEqual(listed.json()['profile_pic'], self.VICTIM)


class BulkUpsertTests(TestCase):
    def test_upsert_cannot_erase_or_change_a_number(self):
        victim = make('victim', '09170000001')
        twin = User(username='victim', email='victim@example.test', full_name='v')
        for fields in (['phone_number'], ['phone_canonical'], ['full_name', 'phone_number'],
                       iter(['phone_number'])):
            with self.assertRaises(PhoneBulkWriteError):
                User.objects.bulk_create(
                    [twin], update_conflicts=True, update_fields=fields, unique_fields=['email'])
        with self.assertRaises(PhoneBulkWriteError):  # positional arguments
            User.objects.bulk_create([twin], None, False, True, ['phone_number'], ['email'])
        self.assertEqual(state(victim), (A, None))

    def test_harmless_conflict_options_still_work(self):
        victim = make('victim', A)
        twin = User(username='victim', email='victim@example.test', full_name='renamed')
        User.objects.bulk_create(
            [twin], update_conflicts=True, update_fields=['full_name'], unique_fields=['email'])
        self.assertEqual(User.objects.get(pk=victim.pk).full_name, 'renamed')
        User.objects.bulk_create([twin], ignore_conflicts=True)
        self.assertEqual(state(victim), (A, None))

    def test_related_managers_are_guarded_too(self):
        barangay = Barangay.objects.create(name='Test Barangay')
        make('resident', barangay=barangay)
        with self.assertRaises(PhoneBulkWriteError):
            barangay.residents.update(phone_number=A)


class ControlRowGuardTests(TestCase):
    def assertStillOn(self):
        self.assertEqual(
            list(PhoneUniquenessControl.objects.values_list('pk', 'activated')), [(1, True)])

    def test_queryset_and_bulk_writes_are_refused(self):
        activate()
        control = PhoneUniquenessControl.objects.get()
        for manager in (PhoneUniquenessControl.objects, PhoneUniquenessControl._base_manager,
                        PhoneUniquenessControl._default_manager):
            for call in (
                lambda: manager.update(activated=False),
                lambda: manager.filter(pk=1).update(activated=False),
                lambda: manager.all().delete(),
                lambda: manager.filter(pk=1).delete(),
                lambda: manager.bulk_update([control], ['activated']),
                lambda: manager.bulk_create([PhoneUniquenessControl(id=1)]),
                lambda: manager.bulk_create(
                    [PhoneUniquenessControl(id=1)], update_conflicts=True,
                    update_fields=['activated'], unique_fields=['id']),
            ):
                with self.assertRaises(PhoneControlWriteError):
                    call()
        self.assertStillOn()

    def test_save_paths_cannot_switch_it_off(self):
        stale = PhoneUniquenessControl.objects.get()  # loaded while OFF
        activate()
        for call in (
            stale.save,
            lambda: stale.save(update_fields=['activated']),
            lambda: PhoneUniquenessControl.objects.update_or_create(id=1, defaults={'activated': False}),
            stale.delete,
        ):
            with self.assertRaises(ValueError):
                call()
        with self.assertRaises((ValueError, IntegrityError)):
            PhoneUniquenessControl.objects.create(id=1, activated=False)
        self.assertStillOn()


class PopulationSkipTests(TestCase):
    """The audit is made stale on purpose, as when data changes after it."""

    def stale(self, *users):
        result = {'control': 'off', 'A5': [], 'A6': [], 'A2': [u.pk for u in users]}
        return mock.patch.object(phone_claims, 'audit', return_value=result)

    def test_number_cleared_after_the_audit_is_reported_not_claimed(self):
        cleared, gone, kept = make('cleared'), make('gone'), make('kept', C)
        with self.stale(cleared, gone, kept):
            User._base_manager.filter(pk=gone.pk).delete()
            done = populate()
        self.assertEqual(done['claimed'], [kept.pk])
        self.assertEqual(done['reasons'], {cleared.pk: 'number removed', gone.pk: 'account removed'})
        self.assertEqual(state(cleared), ('', None))

    def test_duplicate_and_invalid_numbers_are_skipped(self):
        first, second, bad = make('first'), make('second'), make('bad')
        set_phone_state_for_test(first, A)
        set_phone_state_for_test(second, '09170000001')
        set_phone_state_for_test(bad, LEGACY)
        with self.stale(first, second, bad):
            done = populate()
        self.assertEqual(done['claimed'], [])
        self.assertEqual(done['skipped'], [first.pk, second.pk, bad.pk])
        self.assertEqual(set(done['reasons'].values()), {'invalid or duplicate number'})

    def test_constraint_error_is_skipped_and_the_run_continues(self):
        holder, blocked, free = make('holder'), make('blocked'), make('free', C)
        set_phone_state_for_test(holder, B, A)
        set_phone_state_for_test(blocked, A)
        with self.stale(blocked, free), mock.patch('accounts.validators.ensure_phone_available'):
            done = populate()
        self.assertEqual(done['claimed'], [free.pk])
        self.assertEqual(done['reasons'], {blocked.pk: 'claim conflict'})
        self.assertEqual(state(blocked), (A, None))

    def test_unrelated_integrity_errors_are_not_swallowed(self):
        user = make('user', A)
        with mock.patch.object(phone_claims, '_write_claim_for_population',
                               side_effect=IntegrityError('something else')):
            with self.assertRaises(IntegrityError):
                populate()
        self.assertEqual(state(user), (A, None))

    def test_command_reports_ids_and_reasons_only(self):
        cleared = make('cleared')
        out = io.StringIO()
        # The command keeps its own reference to the real audit; only the one
        # populate() calls is made stale.
        with self.stale(cleared):
            call_command('phone_populate', '--execute', stdout=out)
        self.assertIn(f'SKIPPED account ID {cleared.pk}: number removed', out.getvalue())
        for secret in ('917', '@', 'example'):
            self.assertNotIn(secret, out.getvalue())


class RefusedActivationReportTests(TestCase):
    def test_unresolved_findings_are_listed_when_activation_is_refused(self):
        claimable = make('claimable', C)
        invalid, first, second = make('invalid'), make('first'), make('second')
        set_phone_state_for_test(invalid, LEGACY)
        set_phone_state_for_test(first, '09170000002')
        set_phone_state_for_test(second, B)
        out = io.StringIO()
        with self.assertRaises(CommandError) as caught:
            call_command('phone_activate', '--execute', stdout=out)
        text = out.getvalue()
        self.assertIn('A2=1', str(caught.exception))
        self.assertIn(f'UNRESOLVED A1: account ID {invalid.pk}', text)
        for user in (first, second):
            self.assertIn(f'UNRESOLVED A3: account ID {user.pk}', text)
        self.assertIn(f'UNRESOLVED A4: account IDs [{first.pk}, {second.pk}]', text)
        for secret in ('917', LEGACY, '@', 'example'):
            self.assertNotIn(secret, text + str(caught.exception))
        self.assertFalse(PhoneUniquenessControl.objects.get().activated)
        self.assertEqual(state(claimable), (C, None))


class AdminFormSubmissionTests(TestCase):
    """Real GET and POST through Django Admin, not a stand-in view."""

    def setUp(self):
        self.boss = make('boss', role='admin', is_staff=True, is_superuser=True)
        make('holder', A)
        self.client.force_login(self.boss)

    def add(self, name, phone):
        return self.client.post(reverse('admin:accounts_user_add'), {
            'username': name, 'email': f'{name}@example.test', 'full_name': name, 'role': 'citizen',
            'password1': PASSWORD, 'password2': PASSWORD, 'phone_number': phone})

    def change_data(self, user, **changes):
        url = reverse('admin:accounts_user_change', args=[user.pk])
        form = self.client.get(url).context['adminform'].form
        data = {}
        for bound in form:
            value, widget = bound.value(), bound.field.widget
            if isinstance(widget, MultiWidget) or hasattr(widget, 'widgets'):
                parts = widget.decompress(value) if isinstance(value, datetime) else (value or [None, None])
                for index, part in enumerate(parts):
                    data[f'{bound.name}_{index}'] = '' if part is None else str(part)
            elif value is True:
                data[bound.name] = 'on'
            elif value not in (None, False):
                data[bound.name] = value
        data.update(changes)
        return url, data

    def assertFieldError(self, response):
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.context['adminform'].form.errors.get('phone_number'),
                         [PHONE_TAKEN_MESSAGE])

    def test_add_valid_and_duplicate(self):
        self.assertEqual(self.add('fine', '09170000002').status_code, 302)
        self.assertEqual(state(User.objects.get(username='fine')), (B, None))
        self.assertFieldError(self.add('dupe', '09170000001'))
        self.assertFalse(User.objects.filter(username='dupe').exists())

    def test_add_after_activation_claims_the_number(self):
        populate()
        activate()
        self.assertEqual(self.add('fine', B).status_code, 302)
        self.assertEqual(state(User.objects.get(username='fine')), (B, B))

    def test_change_valid_duplicate_and_unchanged_legacy(self):
        user = make('target')
        url, data = self.change_data(user, phone_number='09170000002')
        self.assertEqual(self.client.post(url, data).status_code, 302)
        self.assertEqual(state(user), (B, None))

        url, data = self.change_data(user, phone_number='639170000001', full_name='Changed')
        self.assertFieldError(self.client.post(url, data))
        self.assertEqual(state(user), (B, None))
        self.assertEqual(User.objects.get(pk=user.pk).full_name, 'target')

        set_phone_state_for_test(user, LEGACY)
        url, data = self.change_data(user, full_name='Renamed')
        self.assertEqual(self.client.post(url, data).status_code, 302)
        self.assertEqual(state(user), (LEGACY, None))
        self.assertEqual(User.objects.get(pk=user.pk).full_name, 'Renamed')

    def test_change_that_loses_a_race_shows_a_message(self):
        populate()
        activate()
        user = make('target')
        url, data = self.change_data(user, phone_number=A, full_name='Changed')
        with mock.patch('accounts.validators.ensure_phone_available'):
            response = self.client.post(url, data, follow=True)
        self.assertEqual(response.status_code, 200)
        self.assertIn(PHONE_TAKEN_MESSAGE, [str(m) for m in response.context['messages']])
        self.assertEqual(User.objects.get(pk=user.pk).full_name, 'target')


class OtherAccountPathTests(APITestCase):
    """Paths elsewhere that create or save users under the changed model."""

    def setUp(self):
        self.barangay = Barangay.objects.create(name='Test Barangay')
        self.boss = make('boss', role='admin', is_staff=True, is_superuser=True)
        self.person = make('person')
        set_phone_state_for_test(self.person, LEGACY)

    def test_dumpsite_account_creation(self):
        site = Dumpsite.objects.create(
            name='Site', barangay=self.barangay, latitude=13.9, longitude=121.6)
        self.client.force_authenticate(self.boss)
        response = self.client.post(f'/api/dumpsite/dumpsites/{site.pk}/create-account/', {
            'full_name': 'Operator', 'email': 'op@example.test', 'password': PASSWORD}, format='json')
        self.assertEqual(response.status_code, 201, response.content)
        self.assertEqual(state(User.objects.get(email='op@example.test')), ('', None))

    def test_assign_personnel_keeps_a_legacy_number(self):
        self.client.force_authenticate(self.boss)
        response = self.client.patch(
            f'/api/accounts/barangay-management/{self.barangay.pk}/assign-personnel/',
            {'user_id': self.person.pk, 'role': 'watcher'}, format='json')
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(state(self.person), (LEGACY, None))
        self.assertEqual(User.objects.get(pk=self.person.pk).role, 'watcher')

    def test_email_verification_and_password_reset_keep_a_legacy_number(self):
        response = self.client.post('/api/auth/verify-email/', {
            'token': generate_verification_token(self.person)}, format='json')
        self.assertEqual(response.status_code, 200, response.content)
        uid, token = generate_password_reset_token(User.objects.get(pk=self.person.pk))
        response = self.client.post('/api/auth/reset-password/', {
            'uid': uid, 'token': token, 'password': 'An0ther-long-secret',
            'password2': 'An0ther-long-secret'}, format='json')
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(state(self.person), (LEGACY, None))

    def test_login_keeps_a_legacy_number(self):
        User.objects.filter(pk=self.person.pk).update(email_verified=True)
        response = self.client.post('/api/auth/login/', {
            'email': 'person@example.test', 'password': PASSWORD}, format='json')
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(state(self.person), (LEGACY, None))
