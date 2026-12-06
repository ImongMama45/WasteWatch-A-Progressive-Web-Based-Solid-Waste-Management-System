"""
TEST-ONLY helpers. Application code must never import this module.

Writes phone columns around User.save() to set up states that save() refuses:
legacy invalid values, shared numbers, or a claim that disagrees with its source.
"""

from django.contrib.auth import get_user_model
from django.db import models

from .models import PhoneUniquenessControl


def set_phone_state_for_test(user, phone_number, phone_canonical=None):
    User = get_user_model()
    User._base_manager.filter(pk=user.pk).update(
        phone_number=phone_number, phone_canonical=phone_canonical)
    # Like QuerySet.update(), this leaves the in-memory object as it was.


def _unguarded_control_rows():
    return models.QuerySet(PhoneUniquenessControl)


def remove_control_row_for_test():
    _unguarded_control_rows().delete()


def set_control_state_for_test(activated):
    _unguarded_control_rows().update(activated=activated)


def reset_control_row_for_test():
    """Back to what the migration creates: one row, OFF."""
    remove_control_row_for_test()
    PhoneUniquenessControl.objects.create(id=1, activated=False)
