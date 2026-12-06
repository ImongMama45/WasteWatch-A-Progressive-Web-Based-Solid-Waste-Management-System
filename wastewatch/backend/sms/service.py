"""
The only entry point for sending an SMS.

Stage 1 limits: nothing is persisted, so repeated calls are not deduplicated, and
there is no retry, queue or delivery tracking.
"""

import logging
import uuid
from dataclasses import dataclass
from enum import Enum

from django.contrib.auth import get_user_model

from .eligibility import Reason, check_eligibility, sms_enabled
from .gateway import GatewayOutcome, GatewayResult

# Log only the fields below. Never log numbers, message text, credentials,
# headers, gateway responses or exception messages.
logger = logging.getLogger('sms')


class SendStatus(str, Enum):
    BLOCKED = 'blocked'
    ACCEPTED = 'accepted'  # not delivered
    REJECTED = 'rejected'
    UNCERTAIN = 'uncertain'


@dataclass(frozen=True)
class SendResult:
    status: SendStatus
    reference: str
    reason: Reason = Reason.ELIGIBLE
    gateway_message_id: str = ''


class SmsService:
    def __init__(self, gateway, consent_policy=None):
        # No default gateway: a caller has to choose one deliberately.
        self.gateway = gateway
        self.consent_policy = consent_policy

    def send(self, user, message):
        """Check eligibility and make at most one gateway attempt."""
        reference = uuid.uuid4().hex
        user_id = getattr(user, 'pk', None)

        if not sms_enabled():
            return self._blocked(Reason.SMS_DISABLED, reference, user_id)
        if not isinstance(message, str) or not message.strip():
            return self._blocked(Reason.EMPTY_MESSAGE, reference, user_id)

        # Reload so a changed number or deactivation is honored.
        current = get_user_model().objects.filter(pk=user_id).first() if user_id else None
        decision = check_eligibility(current, self.consent_policy)
        if not decision.eligible:
            return self._blocked(decision.reason, reference, user_id)

        try:
            result = self.gateway.send(
                phone_number=decision.phone_number, message=message, reference=reference,
            )
        except Exception as exc:
            logger.warning('SMS outcome uncertain: reference=%s user_id=%s error_type=%s',
                           reference, user_id, type(exc).__name__)
            return SendResult(SendStatus.UNCERTAIN, reference)

        if not isinstance(result, GatewayResult) or not isinstance(result.outcome, GatewayOutcome):
            logger.warning('SMS outcome uncertain: reference=%s user_id=%s error_type=invalid_result',
                           reference, user_id)
            return SendResult(SendStatus.UNCERTAIN, reference)

        status = SendStatus(result.outcome.value)
        logger.info('SMS gateway outcome: status=%s reference=%s user_id=%s',
                    status.value, reference, user_id)
        return SendResult(status, reference, gateway_message_id=result.gateway_message_id)

    @staticmethod
    def _blocked(reason, reference, user_id):
        logger.info('SMS blocked: reason=%s reference=%s user_id=%s', reason.value, reference, user_id)
        return SendResult(SendStatus.BLOCKED, reference, reason)
