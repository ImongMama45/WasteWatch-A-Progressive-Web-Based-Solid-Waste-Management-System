"""
Contract for SMS gateways.

Stage 1 has no implementation that can transmit; see sms.fake for the only one.
A future client must be added with separate approval.
"""

from abc import ABC, abstractmethod
from dataclasses import dataclass
from enum import Enum


class GatewayOutcome(str, Enum):
    # Taken by the gateway. This is not proof of delivery.
    ACCEPTED = 'accepted'
    # Definitely not taken.
    REJECTED = 'rejected'
    # May or may not have been taken. Must never be resent automatically.
    UNCERTAIN = 'uncertain'


@dataclass(frozen=True)
class GatewayResult:
    outcome: GatewayOutcome
    gateway_message_id: str = ''


class SmsGateway(ABC):
    @abstractmethod
    def send(self, *, phone_number, message, reference):
        """
        Submit one message to one E.164 number and return a GatewayResult.

        Implementations must not retry, and must report UNCERTAIN whenever they
        cannot show that the request was not taken. `reference` is the service's
        identifier for this attempt.
        """
