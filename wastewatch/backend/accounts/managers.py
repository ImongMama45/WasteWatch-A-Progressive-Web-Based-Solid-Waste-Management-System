"""
User manager that blocks bulk writes of the phone columns.

QuerySet.update(), bulk_update() and bulk_create() skip User.save(), and with it
validation, duplicate checks, the control row lock and claim maintenance.
"""

from contextvars import ContextVar

from django.contrib.auth.models import UserManager as DjangoUserManager
from django.db import models

from .phone_claims import PHONE_FIELDS

# Set only by the createsuperuser command, which Django does not let pass extra
# fields directly. Holds a callable returning the optional phone number.
pending_superuser_phone = ContextVar('pending_superuser_phone', default=None)


class PhoneBulkWriteError(Exception):
    """Phone fields must be written through User.save()."""


class PhoneControlWriteError(Exception):
    """Activation is one-way and the control row is permanent."""


def _refuse():
    raise PhoneBulkWriteError('Phone fields must be written through User.save().')


class UserQuerySet(models.QuerySet):
    def update(self, **kwargs):
        if set(kwargs) & set(PHONE_FIELDS):
            _refuse()
        return super().update(**kwargs)

    def bulk_update(self, objs, fields, *args, **kwargs):
        if set(fields) & set(PHONE_FIELDS):
            _refuse()
        return super().bulk_update(objs, fields, *args, **kwargs)

    def bulk_create(self, objs, batch_size=None, ignore_conflicts=False,
                    update_conflicts=False, update_fields=None, unique_fields=None):
        objs = list(objs)
        if update_fields is not None:
            update_fields = list(update_fields)
        # An upsert can overwrite an existing number even from a blank object.
        if set(update_fields or ()) & set(PHONE_FIELDS):
            _refuse()
        if any(obj.phone_number or obj.phone_canonical for obj in objs):
            _refuse()
        return super().bulk_create(
            objs, batch_size=batch_size, ignore_conflicts=ignore_conflicts,
            update_conflicts=update_conflicts, update_fields=update_fields,
            unique_fields=unique_fields)


class PhoneControlQuerySet(models.QuerySet):
    """
    The control row changes only through its model save(), which is one-way.
    Every queryset write that could alter or remove it is refused.
    """

    def _refuse_control_write(self, *args, **kwargs):
        raise PhoneControlWriteError(
            'The phone uniqueness control row cannot be changed in bulk or deleted.')

    update = delete = bulk_update = bulk_create = _refuse_control_write


PhoneControlManager = models.Manager.from_queryset(PhoneControlQuerySet)


class UserManager(DjangoUserManager.from_queryset(UserQuerySet)):
    def create_superuser(self, username, email=None, password=None, **extra_fields):
        provide = pending_superuser_phone.get()
        if provide is not None:
            extra_fields['phone_number'] = provide()
        return super().create_superuser(username, email, password, **extra_fields)
