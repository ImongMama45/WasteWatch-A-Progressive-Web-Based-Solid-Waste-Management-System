"""A gateway that records attempts in memory. It performs no I/O."""

from dataclasses import dataclass

from .gateway import GatewayOutcome, GatewayResult, SmsGateway


@dataclass(frozen=True)
class FakeAttempt:
    reference: str
    masked_phone: str
    message_length: int


class FakeSmsGateway(SmsGateway):
    def __init__(self, outcome=GatewayOutcome.ACCEPTED, error=None):
        """`error`, if given, is raised after the attempt is recorded."""
        self.outcome = outcome
        self.error = error
        self.attempts = []

    def send(self, *, phone_number, message, reference):
        # Neither the full number nor the message text is retained.
        self.attempts.append(FakeAttempt(
            reference=reference,
            masked_phone='*' * (len(phone_number) - 4) + phone_number[-4:],
            message_length=len(message),
        ))
        if self.error is not None:
            raise self.error
        accepted = self.outcome is GatewayOutcome.ACCEPTED
        return GatewayResult(self.outcome, f'fake-{reference}' if accepted else '')
