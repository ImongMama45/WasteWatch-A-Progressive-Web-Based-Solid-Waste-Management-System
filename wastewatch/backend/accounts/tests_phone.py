"""
Phone number handling across the account write paths. All numbers are invented.
"""

from django.contrib.auth import get_user_model
from django.test import SimpleTestCase, TestCase, override_settings
from django.urls import reverse
from rest_framework.exceptions import ValidationError
from rest_framework.test import APITestCase

from sms.eligibility import Reason, check_eligibility

from .models import Barangay
from .validators import PHONE_TAKEN_MESSAGE, clean_phone_change, normalize_ph_phone

User = get_user_model()

CANONICAL = '+639170000001'
ACCEPTED = ('09170000001', '9170000001', '639170000001', CANONICAL,
            '0917-000-0001', '(0917) 000.0001', '+63 917 000 0001')
REJECTED = (
    '09' + '١' * 9,        # Arabic-Indic digits
    '09' + '１' * 9,        # full-width digits
    '0917000000', '091700000011', '0422000000', '08170000001',
    '+14155550123', '+9170000001', 'not-a-number', '---',
)
LEGACY = '12345'


def make_user(name, role='citizen', **extra):
    return User.objects.create_user(
        username=name, email=f'{name}@example.test', password='pass-for-tests-1',
        full_name=name, role=role, **extra)


class ValidatorTests(SimpleTestCase):
    def test_accepted_formats_normalize(self):
        for value in ACCEPTED:
            self.assertEqual(normalize_ph_phone(value), CANONICAL, value)

    def test_invalid_values_raise(self):
        for value in REJECTED:
            with self.assertRaises(ValidationError, msg=repr(value)):
                normalize_ph_phone(value)


class PhoneChangeTests(TestCase):
    def test_unchanged_value_is_kept_and_new_values_validated(self):
        self.assertEqual(clean_phone_change(LEGACY, LEGACY), LEGACY)
        self.assertEqual(clean_phone_change('09170000001', '09170000001'), '09170000001')
        self.assertEqual(clean_phone_change('09170000001', LEGACY), CANONICAL)
        self.assertEqual(clean_phone_change('', LEGACY), '')
        with self.assertRaises(ValidationError):
            clean_phone_change(LEGACY, None)


class RegistrationPhoneTests(APITestCase):
    def setUp(self):
        self.barangay = Barangay.objects.create(name='Test Barangay')

    def register(self, phone, email='new@example.test'):
        return self.client.post('/api/auth/register/', {
            'first_name': 'New', 'last_name': 'Person', 'email': email,
            'phone_number': phone, 'barangay': self.barangay.pk,
            'password': 'pass-for-tests-1', 'password2': 'pass-for-tests-1',
            'accept_terms': True,
        }, format='json')

    def test_valid_number_is_stored_canonically_without_sms_eligibility(self):
        self.assertEqual(self.register('0917 000 0001').status_code, 201)
        user = User.objects.get(email='new@example.test')
        self.assertEqual(user.phone_number, CANONICAL)
        with override_settings(SMS_ENABLED=True, SMS_SANDBOX_ALLOWLIST=(CANONICAL,)):
            self.assertEqual(check_eligibility(user).reason, Reason.CONSENT_MISSING)

    def test_invalid_numbers_are_rejected(self):
        for value in REJECTED + ('',):
            response = self.register(value)
            self.assertEqual(response.status_code, 400, repr(value))
            self.assertIn('phone_number', response.content.decode())
        self.assertFalse(User.objects.filter(email='new@example.test').exists())

    def test_duplicate_is_still_rejected_at_registration(self):
        make_user('holder', phone_number=CANONICAL)
        response = self.register('09170000001')
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['phone_number'], [PHONE_TAKEN_MESSAGE])

    def test_duplicate_of_an_older_format_is_rejected_and_not_rewritten(self):
        holder = make_user('holder', phone_number='0917-000-0001')
        self.assertEqual(self.register('+639170000001').status_code, 400)
        holder.refresh_from_db()
        self.assertEqual(holder.phone_number, '0917-000-0001')

    def test_second_claim_on_a_number_is_rejected(self):
        self.assertEqual(self.register('09170000001').status_code, 201)
        response = self.register('639170000001', email='second@example.test')
        self.assertEqual(response.status_code, 400)
        self.assertEqual(User.objects.filter(phone_number=CANONICAL).count(), 1)


class SelfServicePhoneTests(APITestCase):
    def setUp(self):
        self.user = make_user('self')
        self.other = make_user('other', phone_number='+639170000009')
        self.client.force_authenticate(self.user)

    def patch(self, data, fmt='multipart'):
        return self.client.patch('/api/auth/me/', data, format=fmt)

    def stored(self, user=None):
        return User.objects.get(pk=(user or self.user).pk).phone_number

    def test_valid_number_persists_canonically(self):
        for fmt in ('multipart', 'json'):
            response = self.patch({'phone_number': '0917-000-0001'}, fmt)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.data['phone_number'], CANONICAL)
            self.assertEqual(self.stored(), CANONICAL)
        self.assertEqual(self.client.get('/api/auth/me/').data['phone_number'], CANONICAL)

    def test_invalid_numbers_are_rejected_and_nothing_changes(self):
        for value in REJECTED:
            response = self.patch({'phone_number': value, 'first_name': 'Changed'})
            self.assertEqual(response.status_code, 400, repr(value))
            self.assertIn('phone_number', response.data)
        self.user.refresh_from_db()
        self.assertEqual((self.user.phone_number, self.user.first_name), ('', ''))

    def test_empty_value_clears_number(self):
        User.objects.filter(pk=self.user.pk).update(phone_number=CANONICAL)
        self.assertEqual(self.patch({'phone_number': ''}).status_code, 200)
        self.assertEqual(self.stored(), '')

    def test_legacy_value_is_left_alone_by_other_edits(self):
        User.objects.filter(pk=self.user.pk).update(phone_number=LEGACY)
        self.user.refresh_from_db()  # a real request loads the user afresh
        self.assertEqual(self.patch({'first_name': 'A'}).status_code, 200)
        self.assertEqual(self.patch({'phone_number': LEGACY}).status_code, 200)
        self.assertEqual(self.stored(), LEGACY)

    def test_only_own_record_can_be_changed(self):
        self.patch({'id': self.other.pk, 'phone_number': '09170000001'})
        self.assertEqual(self.stored(self.other), '+639170000009')
        response = self.client.patch(
            f'/api/accounts/users/{self.other.pk}/', {'phone_number': '09170000002'}, format='json')
        self.assertEqual(response.status_code, 403)
        self.client.force_authenticate(None)
        self.assertIn(self.patch({'phone_number': '09170000002'}).status_code, (401, 403))

    def test_number_of_another_account_is_rejected(self):
        response = self.patch({'phone_number': '09170000009'})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.data['phone_number'], [PHONE_TAKEN_MESSAGE])
        self.assertEqual((self.stored(), self.stored(self.other)), ('', '+639170000009'))

    def test_own_number_can_be_kept_or_reformatted(self):
        User.objects.filter(pk=self.user.pk).update(phone_number=CANONICAL)
        self.user.refresh_from_db()
        for value in (CANONICAL, '09170000001'):
            self.assertEqual(self.patch({'phone_number': value}).status_code, 200, value)
        self.assertEqual(self.stored(), CANONICAL)

    def test_two_accounts_claiming_one_number(self):
        self.assertEqual(self.patch({'phone_number': '09170000001'}).status_code, 200)
        self.client.force_authenticate(self.other)
        self.assertEqual(self.patch({'phone_number': CANONICAL}).status_code, 400)
        self.assertEqual(self.stored(self.other), '+639170000009')

    def test_existing_shared_number_is_kept_until_changed(self):
        User.objects.filter(pk=self.user.pk).update(phone_number='+639170000009')
        self.user.refresh_from_db()
        self.assertEqual(self.patch({'first_name': 'A'}).status_code, 200)
        self.assertEqual(self.patch({'phone_number': '+639170000009'}).status_code, 200)
        self.assertEqual(self.stored(), '+639170000009')

    def test_phone_saves_without_names_and_keeps_full_name(self):
        self.assertEqual((self.user.first_name, self.user.last_name), ('', ''))
        self.assertEqual(self.patch({'phone_number': '09170000001'}).status_code, 200)
        self.user.refresh_from_db()
        self.assertEqual((self.user.phone_number, self.user.full_name), (CANONICAL, 'self'))


class UserManagementPhoneTests(APITestCase):
    def setUp(self):
        self.client.force_authenticate(make_user('boss', role='admin'))

    def create(self, **extra):
        return self.client.post('/api/accounts/users/', {
            'username': 'managed', 'email': 'managed@example.test', 'full_name': 'Managed',
            'role': 'watcher', 'password': 'pass-for-tests-1', **extra,
        }, format='multipart')

    def test_create_normalizes_and_number_stays_optional(self):
        response = self.create(phone_number='9170000001')
        self.assertEqual(response.status_code, 201, response.data)
        self.assertEqual(response.data['phone_number'], CANONICAL)
        User.objects.get(username='managed').delete()
        self.assertEqual(self.create().status_code, 201)
        self.assertEqual(User.objects.get(username='managed').phone_number, '')

    def test_create_rejects_invalid(self):
        for value in REJECTED:
            response = self.create(phone_number=value)
            self.assertEqual(response.status_code, 400, repr(value))
            self.assertIn('phone_number', response.data)
        self.assertFalse(User.objects.filter(username='managed').exists())

    def test_duplicate_rejected_on_create_and_update(self):
        make_user('holder', phone_number=CANONICAL)
        response = self.create(phone_number='09170000001')
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.data['phone_number'], [PHONE_TAKEN_MESSAGE])
        self.assertFalse(User.objects.filter(username='managed').exists())
        target = make_user('target', phone_number='+639170000002')
        url = f'/api/accounts/users/{target.pk}/'
        self.assertEqual(self.client.patch(url, {'phone_number': CANONICAL}, format='json').status_code, 400)
        self.assertEqual(self.client.patch(url, {'phone_number': '09170000002'}, format='json').status_code, 200)
        target.refresh_from_db()
        self.assertEqual(target.phone_number, '+639170000002')

    def test_update(self):
        user = make_user('target', phone_number=LEGACY)
        url = f'/api/accounts/users/{user.pk}/'
        for data, code, stored in (
            ({'full_name': 'Renamed'}, 200, LEGACY),
            ({'phone_number': LEGACY}, 200, LEGACY),
            ({'phone_number': '54321'}, 400, LEGACY),
            ({'phone_number': '639170000001'}, 200, CANONICAL),
            ({'phone_number': ''}, 200, ''),
        ):
            self.assertEqual(self.client.patch(url, data, format='multipart').status_code, code, data)
            user.refresh_from_db()
            self.assertEqual(user.phone_number, stored, data)


class DjangoAdminPhoneTests(TestCase):
    def setUp(self):
        self.client.force_login(User.objects.create_superuser(
            email='root@example.test', username='root', full_name='Root',
            password='pass-for-tests-1'))
        self.user = make_user('target')

    def change(self, phone):
        """Resubmit the rendered change form with a new phone value."""
        url = reverse('admin:accounts_user_change', args=[self.user.pk])
        form = self.client.get(url).context['adminform'].form
        data = {}
        for name in form.fields:
            bound = form[name]
            value = bound.value()
            if name == 'password' or value in (None, False):
                continue
            if name in ('date_joined', 'last_login', 'email_verified_at', 'terms_accepted_at'):
                data[f'{name}_0'] = value.strftime('%Y-%m-%d')
                data[f'{name}_1'] = value.strftime('%H:%M:%S')
            elif hasattr(bound.field, 'queryset') and isinstance(value, list):
                data[name] = [getattr(item, 'pk', item) for item in value]
            else:
                data[name] = value
        data['phone_number'] = phone
        return self.client.post(url, data)

    def errors(self, response):
        return response.context['adminform'].form.errors

    def test_change_normalizes(self):
        response = self.change('0917 000 0001')
        self.assertEqual(response.status_code, 302,
                         response.status_code == 200 and self.errors(response))
        self.user.refresh_from_db()
        self.assertEqual(self.user.phone_number, CANONICAL)

    def test_change_rejects_invalid(self):
        for value in ('12345', '09' + '١' * 9, '+14155550123'):
            response = self.change(value)
            self.assertEqual(response.status_code, 200, repr(value))
            self.assertEqual(list(self.errors(response)), ['phone_number'], repr(value))
        self.user.refresh_from_db()
        self.assertEqual(self.user.phone_number, '')

    def test_change_leaves_unchanged_legacy_value(self):
        User.objects.filter(pk=self.user.pk).update(phone_number=LEGACY)
        self.assertEqual(self.change(LEGACY).status_code, 302)
        self.user.refresh_from_db()
        self.assertEqual(self.user.phone_number, LEGACY)

    def test_duplicate_rejected_on_change_and_add(self):
        make_user('holder', phone_number=CANONICAL)
        for response in (self.change('09170000001'), self.add('639170000001')):
            self.assertEqual(response.status_code, 200)
            self.assertEqual(self.errors(response)['phone_number'], [PHONE_TAKEN_MESSAGE])
        self.assertFalse(User.objects.filter(username='added').exists())
        self.assertEqual(User.objects.filter(phone_number=CANONICAL).count(), 1)

    def test_own_number_is_not_a_duplicate(self):
        User.objects.filter(pk=self.user.pk).update(phone_number=CANONICAL)
        for value in (CANONICAL, '09170000001'):
            self.assertEqual(self.change(value).status_code, 302, value)

    def add(self, phone):
        return self.client.post(reverse('admin:accounts_user_add'), {
            'username': 'added', 'email': 'added@example.test', 'full_name': 'Added',
            'role': 'citizen', 'password1': 'Str0ng-pass-for-tests', 'password2': 'Str0ng-pass-for-tests',
            'phone_number': phone,
        })

    def test_add_rejects_invalid_then_normalizes(self):
        response = self.add('12345')
        self.assertEqual(list(self.errors(response)), ['phone_number'])
        self.assertFalse(User.objects.filter(username='added').exists())
        self.assertEqual(self.add('09170000001').status_code, 302)
        self.assertEqual(User.objects.get(username='added').phone_number, CANONICAL)


class CurrentUserResponseTests(APITestCase):
    FIELDS = {'username': 'resident1', 'first_name': 'Juana', 'last_name': 'Santos'}
    EXISTING = {
        'id', 'full_name', 'email', 'role', 'employee_type', 'barangay', 'barangay_id',
        'barangay_name', 'dumpsite', 'dumpsite_id', 'dumpsite_name', 'phone_number',
        'address_line', 'email_verified', 'email_verified_at', 'is_active', 'is_staff',
        'profile_pic', 'created_at',
    }

    def setUp(self):
        self.user = User.objects.create_user(
            email='resident1@example.test', password='pass-for-tests-1',
            full_name='Juana Santos', role='citizen', email_verified=True, **self.FIELDS)
        make_user('someone-else', first_name='Other')

    def assertOwnFields(self, data):
        self.assertLessEqual(self.EXISTING, set(data))
        self.assertNotIn('password', data)
        self.assertEqual({key: data[key] for key in self.FIELDS}, self.FIELDS)

    def login(self):
        return self.client.post('/api/auth/login/', {
            'email': 'resident1@example.test', 'password': 'pass-for-tests-1'}, format='json')

    def test_login_then_session_restore_and_already_signed_in(self):
        response = self.login()
        self.assertEqual(response.status_code, 200)
        self.assertOwnFields(response.json()['user'])
        restored = self.client.get('/api/auth/me/')
        self.assertEqual(restored.status_code, 200)
        self.assertOwnFields(restored.data)
        again = self.login()
        self.assertEqual(again.status_code, 400)
        self.assertOwnFields(again.json()['user'])

    def test_patch_response_includes_fields_and_keeps_them(self):
        self.client.force_authenticate(self.user)
        response = self.client.patch('/api/auth/me/', {'phone_number': '09170000001'}, format='json')
        self.assertEqual(response.status_code, 200)
        self.assertOwnFields(response.data)
        self.assertEqual(response.data['full_name'], 'Juana Santos')

    def test_anonymous_receives_nothing(self):
        response = self.client.get('/api/auth/me/')
        self.assertIn(response.status_code, (401, 403))
        self.assertNotIn('username', response.data)
