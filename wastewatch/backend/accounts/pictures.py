"""
Profile pictures are stored outside the database transaction.

Saving a user whose picture is still an uploaded file makes CloudinaryField
upload it inside save(). Uploading first keeps external work out of the phone
control row lock.

A stored picture is never deleted when it is replaced or cleared: other records
or environments may still use it. The only file ever removed is one uploaded by
a request whose database write then failed.
"""

import logging
from functools import wraps

import cloudinary.uploader
from django.core.files.uploadedfile import UploadedFile
from rest_framework import serializers

from .phone_claims import run_phone_write

logger = logging.getLogger(__name__)


def upload_picture(file):
    """Upload with the model field's own options; return a stored reference."""
    from .models import User

    holder = User(profile_pic=file)
    try:
        User._meta.get_field('profile_pic').pre_save(holder, True)
    except Exception as exc:
        logger.warning('Profile picture upload failed (%s).', type(exc).__name__)
        raise serializers.ValidationError(
            {'profile_pic': ['The picture could not be uploaded. Please try again.']}) from None
    return holder.profile_pic


def delete_new_upload(resource):
    """
    Remove a file this request uploaded and could not save. Never pass a
    previously stored picture. Best effort: a failure is recorded and never
    replaces the caller's error.
    """
    try:
        result = cloudinary.uploader.destroy(
            resource.public_id,
            resource_type=resource.resource_type or 'image',
            type=resource.type or 'upload',
        )
        if (result or {}).get('result') not in ('ok', 'not found'):
            raise RuntimeError('unexpected result')
    except Exception as exc:
        logger.warning('Stored picture left for cleanup: %s (%s)',
                       getattr(resource, 'public_id', '?'), type(exc).__name__)


def save_account(validated_data, write):
    """
    Upload any new picture, run `write` in one transaction, and remove the new
    upload if the write fails.

    The caller must not already hold the control row lock.
    """
    new = None
    if isinstance(validated_data.get('profile_pic'), UploadedFile):
        new = upload_picture(validated_data['profile_pic'])
        validated_data['profile_pic'] = new
    try:
        return run_phone_write(write)
    except BaseException:
        if new is not None:
            delete_new_upload(new)
        raise


def account_write(method):
    """For serializer create(validated_data) and update(instance, validated_data)."""
    @wraps(method)
    def wrapper(self, *args):
        return save_account(args[-1], lambda: method(self, *args))
    return wrapper
