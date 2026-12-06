"""
PostgreSQL row locking and races for phone uniqueness. All numbers are invented.

These fail, rather than pass, on SQLite: SQLite ignores select_for_update().
Run them only against a disposable local PostgreSQL.
"""

import threading
import time
from unittest import mock

import cloudinary
from cloudinary import CloudinaryResource
from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.db import IntegrityError, connection, connections, transaction
from django.test import TransactionTestCase
from rest_framework.exceptions import ValidationError as ApiValidationError

from . import phone_claims
from .models import Barangay, PhoneUniquenessControl
from .phone_claims import ActivationRefused, activate, lock_control, populate
from .tests_phone_support import (
    reset_control_row_for_test, set_control_state_for_test, set_phone_state_for_test,
)
from .serializers import AdminUserSerializer, RegisterSerializer, UserSerializer
from .validators import PHONE_TAKEN_MESSAGE

User = get_user_model()

A, B = '+639170000001', '+639170000002'
FORMATS = ('09170000001', '639170000001')
ROUNDS = 5
TIMEOUT = 30


class Worker(threading.Thread):
    def __init__(self, target):
        super().__init__(daemon=True)
        self.target_call, self.error, self.result = target, None, None
        self.start()

    def run(self):
        try:
            self.result = self.target_call()
        except BaseException as exc:  # reported to the test thread
            self.error = exc
        finally:
            connections.close_all()

    def finish(self):
        self.join(TIMEOUT)
        assert not self.is_alive(), 'thread did not finish (deadlock?)'
        return self


class Holder:
    """Runs `work` in a transaction and keeps it open until release()."""

    def __init__(self, work, rollback=False):
        self.ready, self.go = threading.Event(), threading.Event()
        self.work, self.rollback = work, rollback
        self.thread = Worker(self._run)
        assert self.ready.wait(TIMEOUT), self.thread.error

    def _run(self):
        try:
            with transaction.atomic():
                self.work()
                self.ready.set()
                assert self.go.wait(TIMEOUT)
                if self.rollback:
                    transaction.set_rollback(True)
        finally:
            self.ready.set()

    def release(self):
        self.go.set()
        self.thread.finish()
        assert self.thread.error is None, self.thread.error


def make(name, phone='', **extra):
    return User.objects.create_user(
        username=name, email=f'{name}@example.test', password=None,
        full_name=name, phone_number=phone, **extra)


def change(pk, phone):
    def work():
        user = User.objects.get(pk=pk)
        user.phone_number = phone
        user.save()
    return work


def profile_update(pk, **data):
    serializer = UserSerializer(User.objects.get(pk=pk), data=data, partial=True)
    serializer.is_valid(raise_exception=True)
    serializer.save()


def state(pk):
    return User._base_manager.filter(pk=pk).values_list('phone_number', 'phone_canonical').get()


class PostgresPhoneConcurrencyTests(TransactionTestCase):
    def setUp(self):
        self.assertEqual(connection.vendor, 'postgresql',
                         'PostgreSQL is required; SQLite cannot demonstrate row locking.')
        reset_control_row_for_test()
        self.barangay = Barangay.objects.create(name='Test Barangay')

    def _fixture_teardown(self):
        # No flush: PostgreSQL triggers on the attendance tables refuse TRUNCATE.
        # Delete only what these tests create and restore the migration's row.
        User._base_manager.all().delete()
        Barangay.objects.all().delete()
        reset_control_row_for_test()

    def waiting(self):
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() "
                "AND wait_event_type = 'Lock'")
            return cursor.fetchone()[0]

    def assertBlocks(self, worker):
        deadline = time.monotonic() + TIMEOUT
        while time.monotonic() < deadline:
            if self.waiting():
                self.assertTrue(worker.is_alive())
                return
            self.assertTrue(worker.is_alive(), f'finished without waiting: {worker.error!r}')
            time.sleep(0.05)
        self.fail('never waited on a lock')

    def set_activated(self, on):
        set_control_state_for_test(on)

    def reset(self):
        User._base_manager.all().delete()

    def race(self, first, second):
        barrier = threading.Barrier(2)

        def starting(call):
            def run():
                barrier.wait(TIMEOUT)
                return call()
            return run

        return [w.finish() for w in (Worker(starting(first)), Worker(starting(second)))]

    def assertOneWinner(self, workers):
        errors = [w.error for w in workers if w.error is not None]
        self.assertEqual(len(errors), 1, [repr(w.error) for w in workers])
        detail = getattr(errors[0], 'message_dict', None) or getattr(errors[0], 'detail', None)
        self.assertIn(PHONE_TAKEN_MESSAGE, str(detail), repr(errors[0]))
        self.assertEqual(User._base_manager.filter(phone_number=A).count(), 1)

    # -- serialization -----------------------------------------------------

    def test_second_phone_write_waits_before_and_after_activation(self):
        for on in (False, True):
            self.reset()
            self.set_activated(on)
            one, two = make('one'), make('two')
            holder = Holder(change(one.pk, FORMATS[0]))
            second = Worker(change(two.pk, FORMATS[1]))
            self.assertBlocks(second)
            holder.release()
            second.finish()
            self.assertIn(PHONE_TAKEN_MESSAGE, str(second.error), f'activated={on}')
            self.assertEqual(state(one.pk), (A, A if on else None))
            self.assertEqual(state(two.pk), ('', None))

    def test_second_succeeds_when_the_first_rolls_back(self):
        one, two = make('one'), make('two')
        holder = Holder(change(one.pk, A), rollback=True)
        second = Worker(change(two.pk, A))
        self.assertBlocks(second)
        holder.release()
        self.assertIsNone(second.finish().error)
        self.assertEqual((state(one.pk)[0], state(two.pk)[0]), ('', A))

    def test_unrelated_saves_do_not_wait(self):
        one, two = make('one'), make('two', B)
        holder = Holder(lock_control)

        def unrelated():
            user = User.objects.get(pk=two.pk)
            user.first_name = 'x'
            user.save()
            User.objects.filter(pk=two.pk).update(last_activity=None)
            make('three')

        worker = Worker(unrelated)
        worker.join(10)
        self.assertFalse(worker.is_alive(), 'an unrelated save waited on the control row')
        holder.release()
        self.assertIsNone(worker.error)

    # -- activation --------------------------------------------------------

    def test_activation_waits_for_an_in_flight_write_and_audits_it(self):
        user = make('one')
        holder = Holder(change(user.pk, A))  # unclaimed, so claimable once committed
        activation = Worker(activate)
        self.assertBlocks(activation)
        holder.release()
        activation.finish()
        self.assertIsInstance(activation.error, ActivationRefused)
        self.assertFalse(PhoneUniquenessControl.objects.get().activated)

    def test_activation_waits_for_a_claimed_account_to_finish_moving(self):
        user = make('one', A)
        populate()
        holder = Holder(change(user.pk, B))
        activation = Worker(activate)
        self.assertBlocks(activation)
        holder.release()
        self.assertIsNone(activation.finish().error)
        self.assertEqual(state(user.pk), (B, B))
        self.assertTrue(PhoneUniquenessControl.objects.get().activated)

    def test_a_write_starting_during_activation_sees_on(self):
        user = make('one')
        inside, release = threading.Event(), threading.Event()
        real_audit = phone_claims.audit

        def slow_audit(using='default'):
            result = real_audit(using)
            inside.set()
            release.wait(TIMEOUT)
            return result

        with mock.patch.object(phone_claims, 'audit', slow_audit):
            activation = Worker(activate)
            self.assertTrue(inside.wait(TIMEOUT))
            writer = Worker(change(user.pk, A))
            self.assertBlocks(writer)
            release.set()
            activation.finish()
            writer.finish()
        self.assertEqual((activation.error, writer.error), (None, None))
        self.assertEqual(state(user.pk), (A, A))

    def test_population_waits_for_an_in_flight_write(self):
        first, second = make('first', A), make('second')
        holder = Holder(change(first.pk, B))
        worker = Worker(populate)
        self.assertBlocks(worker)
        holder.release()
        self.assertIsNone(worker.finish().error)
        self.assertEqual(state(first.pk), (B, None))  # changed meanwhile: skipped
        self.assertEqual(state(second.pk), ('', None))

    # -- competing claims --------------------------------------------------

    def test_equivalent_formats_racing(self):
        for on in (False, True):
            self.set_activated(on)
            for round_ in range(ROUNDS):
                self.reset()
                self.assertOneWinner(self.race(
                    lambda: make('one', FORMATS[0]), lambda: make('two', FORMATS[1])))

    def test_two_profile_updates_racing(self):
        for on in (False, True):
            self.set_activated(on)
            for round_ in range(ROUNDS):
                self.reset()
                one, two = make('one'), make('two')

                def update(pk, value):
                    def run():
                        serializer = UserSerializer(
                            User.objects.get(pk=pk), data={'phone_number': value}, partial=True)
                        serializer.is_valid(raise_exception=True)
                        serializer.save()
                    return run

                self.assertOneWinner(self.race(update(one.pk, FORMATS[0]), update(two.pk, FORMATS[1])))
                self.assertEqual({state(one.pk)[0], state(two.pk)[0]}, {'', A})

    def test_registration_against_user_management(self):
        def register():
            serializer = RegisterSerializer(data={
                'first_name': 'N', 'last_name': 'P', 'email': 'n@example.test',
                'phone_number': FORMATS[0], 'barangay': self.barangay.pk,
                'password': 'Str0ng-pass-for-tests', 'password2': 'Str0ng-pass-for-tests',
                'accept_terms': True})
            serializer.is_valid(raise_exception=True)
            serializer.save()

        target = make('target')

        def manage():
            serializer = AdminUserSerializer(
                User.objects.get(pk=target.pk), data={'phone_number': FORMATS[1]}, partial=True)
            serializer.is_valid(raise_exception=True)
            serializer.save()

        # User Management holds the claim uncommitted, so registration's early
        # validation cannot see it; only the check under the lock can.
        holder = Holder(manage)
        registration = Worker(register)
        self.assertBlocks(registration)
        holder.release()
        registration.finish()
        self.assertOneWinner([registration, holder.thread])

    def registration(self, name, phone):
        def run():
            serializer = RegisterSerializer(data={
                'first_name': name, 'last_name': 'P', 'email': f'{name}@example.test',
                'phone_number': phone, 'barangay': self.barangay.pk,
                'password': 'Str0ng-pass-for-tests', 'password2': 'Str0ng-pass-for-tests',
                'accept_terms': True})
            serializer.is_valid(raise_exception=True)
            serializer.save()
        return run

    def test_two_registrations_racing(self):
        for on in (False, True):
            self.set_activated(on)
            for round_ in range(ROUNDS):
                self.reset()
                self.assertOneWinner(self.race(
                    self.registration('one', FORMATS[0]), self.registration('two', FORMATS[1])))
                self.assertEqual(User._base_manager.count(), 1)

    def test_registration_waits_for_registration_in_both_states(self):
        for on in (False, True):
            self.reset()
            self.set_activated(on)
            holder = Holder(self.registration('one', FORMATS[0]))
            second = Worker(self.registration('two', FORMATS[1]))
            self.assertBlocks(second)
            holder.release()
            self.assertOneWinner([second.finish(), holder.thread])

    def test_claimed_accounts_competing_for_one_number(self):
        for on in (False, True):
            for round_ in range(ROUNDS):
                self.reset()
                self.set_activated(False)
                one, two = make('one', B), make('two', '+639170000003')
                populate()
                self.set_activated(on)
                workers = self.race(
                    lambda: profile_update(one.pk, phone_number=FORMATS[0]),
                    lambda: profile_update(two.pk, phone_number=FORMATS[1]))
                self.assertOneWinner(workers)
                rows = [state(one.pk), state(two.pk)]
                self.assertEqual(rows.count((A, A)), 1, rows)
                # The loser keeps its number and claim together.
                loser = next(row for row in rows if row != (A, A))
                self.assertEqual(loser[0], loser[1])

    def test_a_cleared_number_is_free_only_after_commit(self):
        for on in (False, True):
            self.reset()
            self.set_activated(on)
            one, two = make('one', A), make('two')
            holder = Holder(change(one.pk, ''))
            second = Worker(change(two.pk, A))
            self.assertBlocks(second)
            holder.release()
            self.assertIsNone(second.finish().error, f'activated={on}')
            self.assertEqual(state(two.pk), (A, A if on else None))

    def test_second_succeeds_after_rollback_when_activated(self):
        self.set_activated(True)
        one, two = make('one'), make('two')
        holder = Holder(change(one.pk, A), rollback=True)
        second = Worker(change(two.pk, A))
        self.assertBlocks(second)
        holder.release()
        self.assertIsNone(second.finish().error)
        self.assertEqual((state(one.pk), state(two.pk)), (('', None), (A, A)))

    def test_repeat_activation_waits_for_a_write_when_already_on(self):
        self.set_activated(True)
        user = make('one')
        holder = Holder(change(user.pk, A))
        activation = Worker(activate)
        self.assertBlocks(activation)
        holder.release()
        activation.finish()
        self.assertIsNone(activation.error)
        self.assertTrue(activation.result[0])
        self.assertEqual(state(user.pk), (A, A))

    def test_uploads_are_not_blocked_by_the_lock(self):
        config = cloudinary.config()
        previous = config.cloud_name
        cloudinary.config(cloud_name='test-only')
        self.addCleanup(cloudinary.config, cloud_name=previous)
        uploaded = []

        def upload(file, **options):
            uploaded.append(1)
            return CloudinaryResource(public_id=f'n{len(uploaded)}', format='png', version='1',
                                      type='upload', resource_type='image')

        def picture():
            return SimpleUploadedFile('p.png', b'x' * 100, content_type='image/png')

        one, two = make('one'), make('two')
        with mock.patch('cloudinary.uploader.upload_resource', upload):
            holder = Holder(lock_control)
            plain = Worker(lambda: profile_update(one.pk, profile_pic=picture()))
            self.assertIsNone(plain.finish().error)  # finished while the lock is held
            with_phone = Worker(lambda: profile_update(two.pk, phone_number=A, profile_pic=picture()))
            self.assertBlocks(with_phone)
            self.assertEqual(len(uploaded), 2)  # uploaded before waiting for the lock
            holder.release()
            self.assertIsNone(with_phone.finish().error)

    # -- the constraint on its own -----------------------------------------

    def test_database_constraint_with_lock_and_checks_bypassed(self):
        self.set_activated(True)
        for round_ in range(ROUNDS):
            self.reset()
            one, two = make('one'), make('two')
            barrier = threading.Barrier(2)
            unlocked = PhoneUniquenessControl(id=1, activated=True)

            def no_checks(*args, **kwargs):
                barrier.wait(TIMEOUT)  # both are past the checks before either writes

            def update(pk):
                def run():
                    serializer = UserSerializer(
                        User.objects.get(pk=pk), data={'phone_number': A}, partial=True)
                    serializer.is_valid(raise_exception=True)
                    serializer.save()
                return run

            with mock.patch.object(phone_claims, 'lock_control', return_value=unlocked), \
                    mock.patch.object(phone_claims, '_ensure_available', no_checks), \
                    mock.patch('accounts.validators.ensure_phone_available'), \
                    mock.patch('accounts.serializers.ensure_phone_available'):
                workers = [w.finish() for w in (Worker(update(one.pk)), Worker(update(two.pk)))]
            errors = [w.error for w in workers if w.error]
            self.assertEqual(len(errors), 1, [repr(w.error) for w in workers])
            self.assertIsInstance(errors[0], ApiValidationError)
            self.assertEqual(errors[0].detail['phone_number'][0], PHONE_TAKEN_MESSAGE)
            self.assertEqual(User._base_manager.filter(phone_canonical=A).count(), 1)

    def test_constraint_is_named_in_the_postgresql_error(self):
        one, two = make('one'), make('two')
        set_phone_state_for_test(one, A, A)
        with self.assertRaises(IntegrityError) as caught:
            set_phone_state_for_test(two, A, A)
        self.assertTrue(phone_claims.is_phone_claim_violation(caught.exception))
