"""
Stage 1 SMS foundation. All numbers are invented. Nothing here can reach a network.
"""

import socket
from pathlib import Path
from unittest import mock

from django.conf import settings
from django.contrib.auth import get_user_model
from django.test import SimpleTestCase, TestCase, override_settings

from accounts.tests_phone_support import set_phone_state_for_test

from .config import parse_allowlist, parse_sandbox_only, parse_sms_enabled
from .consent import DenyAllConsentPolicy
from .eligibility import Reason, check_eligibility
from .fake import FakeSmsGateway
from .gateway import GatewayOutcome
from .phone import to_e164_ph_mobile
from .service import SendStatus, SmsService

User = get_user_model()

NUMBER = '+639170000001'
OTHER_NUMBER = '+639170000002'
MESSAGE = 'Test message body'


class GrantedConsent:
    """Test fixture only. Production has no way to grant consent."""

    def has_consent(self, user, phone_number):
        return True


class FlagParsingTests(SimpleTestCase):
    def test_enabled_only_for_true(self):
        for value in (None, '', 'false', '0', '1', 'yes', 'on', 'enabled'):
            self.assertFalse(parse_sms_enabled(value), value)
        self.assertTrue(parse_sms_enabled(' True '))

    def test_sandbox_only_unless_false(self):
        for value in (None, '', 'true', '0', 'no', 'off', 'disabled'):
            self.assertTrue(parse_sandbox_only(value), value)
        self.assertFalse(parse_sandbox_only('FALSE'))

    def test_allowlist(self):
        self.assertEqual(parse_allowlist(None), ())
        self.assertEqual(parse_allowlist(' a, ,b,'), ('a', 'b'))

    def test_project_defaults(self):
        # Assumes the test environment sets no SMS variables.
        self.assertIs(settings.SMS_ENABLED, False)
        self.assertIs(settings.SMS_SANDBOX_ALLOWLIST_ONLY, True)
        self.assertEqual(settings.SMS_SANDBOX_ALLOWLIST, ())


class PhoneNormalizationTests(SimpleTestCase):
    def test_accepted_formats(self):
        for value in ('09170000001', '9170000001', '639170000001', NUMBER,
                      '0917-000-0001', ' (0917) 000.0001 '):
            self.assertEqual(to_e164_ph_mobile(value), NUMBER, value)

    def test_rejected_values(self):
        arabic_indic_digits = '09' + '١' * 9
        for value in (None, '', '   ', '12345', 'not-a-number', '0917000000', '091700000011',
                      '+14155550123', '0422000000', arabic_indic_digits):
            self.assertIsNone(to_e164_ph_mobile(value), repr(value))


@override_settings(SMS_ENABLED=True, SMS_SANDBOX_ALLOWLIST_ONLY=True,
                   SMS_SANDBOX_ALLOWLIST=('09170000001',))
class SmsServiceTests(TestCase):
    def setUp(self):
        self.user = User.objects.create(
            username='sms-user', email='sms-user@example.test', role='citizen',
        )
        # An older stored format, which save() would now normalize.
        set_phone_state_for_test(self.user, '09170000001')
        self.user.refresh_from_db()
        self.gateway = FakeSmsGateway()
        self.service = SmsService(self.gateway, consent_policy=GrantedConsent())

    def assertBlocked(self, reason, service=None, message=MESSAGE, user=None):
        result = (service or self.service).send(user or self.user, message)
        self.assertEqual((result.status, result.reason), (SendStatus.BLOCKED, reason))
        self.assertEqual(self.gateway.attempts, [])

    def set_phone(self, value):
        set_phone_state_for_test(self.user, value)

    @override_settings(SMS_ENABLED=False)
    def test_disabled_never_invokes_gateway(self):
        self.assertBlocked(Reason.SMS_DISABLED)

    def test_non_boolean_enabled_value_stays_disabled(self):
        for value in ('True', 'False', 1, None):
            with override_settings(SMS_ENABLED=value):
                self.assertBlocked(Reason.SMS_DISABLED)

    def test_missing_phone(self):
        self.set_phone('')
        self.assertBlocked(Reason.PHONE_MISSING)

    def test_invalid_phone(self):
        self.set_phone('12345')
        self.assertBlocked(Reason.PHONE_INVALID)

    def test_default_policy_denies_even_with_terms_accepted(self):
        User.objects.filter(pk=self.user.pk).update(terms_accepted_at='2026-01-01T00:00:00Z')
        self.assertBlocked(Reason.CONSENT_MISSING, service=SmsService(self.gateway))
        self.assertFalse(DenyAllConsentPolicy().has_consent(self.user, NUMBER))

    def test_consent_policy_error_or_non_true_answer_denies(self):
        for answer in ({'return_value': 'yes'}, {'return_value': None},
                       {'side_effect': RuntimeError}):
            policy = mock.Mock()
            policy.has_consent.configure_mock(**answer)
            self.assertBlocked(Reason.CONSENT_MISSING, service=SmsService(self.gateway, policy))

    def test_not_allowlisted(self):
        self.set_phone(OTHER_NUMBER)
        self.assertBlocked(Reason.NOT_ALLOWLISTED)

    def test_empty_or_malformed_allowlist_blocks_everyone(self):
        for allowlist in ((), ('',), ('junk',), None, NUMBER):
            with override_settings(SMS_SANDBOX_ALLOWLIST=allowlist):
                self.assertBlocked(Reason.NOT_ALLOWLISTED)

    def test_only_boolean_false_lifts_the_allowlist(self):
        with override_settings(SMS_SANDBOX_ALLOWLIST=(), SMS_SANDBOX_ALLOWLIST_ONLY='False'):
            self.assertBlocked(Reason.NOT_ALLOWLISTED)
        with override_settings(SMS_SANDBOX_ALLOWLIST=(), SMS_SANDBOX_ALLOWLIST_ONLY=False):
            self.assertTrue(check_eligibility(self.user, GrantedConsent()).eligible)
            self.assertEqual(check_eligibility(self.user).reason, Reason.CONSENT_MISSING)

    def test_inactive_or_unsaved_recipient(self):
        self.assertBlocked(Reason.RECIPIENT_UNAVAILABLE, user=User(phone_number=NUMBER))
        User.objects.filter(pk=self.user.pk).update(is_active=False)
        self.assertBlocked(Reason.RECIPIENT_UNAVAILABLE)

    def test_empty_message(self):
        for message in ('', '   ', None):
            self.assertBlocked(Reason.EMPTY_MESSAGE, message=message)

    def test_stale_user_object_is_not_trusted(self):
        self.set_phone(OTHER_NUMBER)
        self.assertEqual(self.user.phone_number, '09170000001')
        self.assertBlocked(Reason.NOT_ALLOWLISTED)

    def test_accepted_with_safe_metadata_and_stored_number_unchanged(self):
        result = self.service.send(self.user, MESSAGE)
        self.assertEqual(result.status, SendStatus.ACCEPTED)
        self.assertEqual(result.gateway_message_id, f'fake-{result.reference}')
        [attempt] = self.gateway.attempts
        self.assertEqual(attempt.reference, result.reference)
        self.assertEqual(attempt.masked_phone, '*********0001')
        self.assertEqual(attempt.message_length, len(MESSAGE))
        self.user.refresh_from_db()
        self.assertEqual(self.user.phone_number, '09170000001')

    def test_gateway_receives_normalized_number(self):
        gateway = mock.Mock(wraps=FakeSmsGateway())
        SmsService(gateway, GrantedConsent()).send(self.user, MESSAGE)
        self.assertEqual(gateway.send.call_args.kwargs['phone_number'], NUMBER)

    def test_eligibility_repr_hides_number(self):
        self.assertNotIn(NUMBER, repr(check_eligibility(self.user, GrantedConsent())))

    def test_rejected_and_uncertain_are_attempted_once(self):
        for outcome, status in ((GatewayOutcome.REJECTED, SendStatus.REJECTED),
                                (GatewayOutcome.UNCERTAIN, SendStatus.UNCERTAIN)):
            gateway = FakeSmsGateway(outcome=outcome)
            result = SmsService(gateway, GrantedConsent()).send(self.user, MESSAGE)
            self.assertEqual((result.status, len(gateway.attempts)), (status, 1))
            self.assertEqual(result.gateway_message_id, '')

    def test_gateway_exception_is_uncertain_once_and_not_leaked(self):
        gateway = FakeSmsGateway(error=TimeoutError(f'secret {NUMBER} {MESSAGE}'))
        with self.assertLogs('sms', 'INFO') as logs:
            result = SmsService(gateway, GrantedConsent()).send(self.user, MESSAGE)
        self.assertEqual((result.status, len(gateway.attempts)), (SendStatus.UNCERTAIN, 1))
        output = '\n'.join(logs.output)
        self.assertIn('TimeoutError', output)
        for private in ('secret', NUMBER, '9170000001', MESSAGE):
            self.assertNotIn(private, output)

    def test_invalid_gateway_result_is_uncertain(self):
        gateway = mock.Mock()
        gateway.send.return_value = None
        result = SmsService(gateway, GrantedConsent()).send(self.user, MESSAGE)
        self.assertEqual(result.status, SendStatus.UNCERTAIN)
        self.assertEqual(gateway.send.call_count, 1)

    def test_logs_for_accepted_and_blocked_carry_no_private_data(self):
        with self.assertLogs('sms', 'INFO') as logs:
            self.service.send(self.user, MESSAGE)
            self.set_phone(OTHER_NUMBER)
            self.service.send(self.user, MESSAGE)
        output = '\n'.join(logs.output)
        for private in ('917000000', MESSAGE, self.user.email):
            self.assertNotIn(private, output)

    def test_send_opens_no_network_connection(self):
        refuse = AssertionError('network use')
        with mock.patch.object(socket.socket, 'connect', side_effect=refuse) as connect, \
                mock.patch.object(socket, 'create_connection', side_effect=refuse) as create:
            result = self.service.send(self.user, MESSAGE)
        self.assertEqual(result.status, SendStatus.ACCEPTED)
        connect.assert_not_called()
        create.assert_not_called()


class NoTransportTests(SimpleTestCase):
    def test_package_imports_no_network_library(self):
        banned = ('requests', 'urllib', 'http', 'socket', 'httpx', 'aiohttp', 'smtplib', 'subprocess')
        for path in Path(__file__).parent.glob('*.py'):
            if path.name == 'tests.py':
                continue
            for line in path.read_text(encoding='utf-8').splitlines():
                words = line.split()
                if words[:1] in (['import'], ['from']):
                    self.assertNotIn(words[1].split('.')[0], banned, f'{path.name}: {line}')
