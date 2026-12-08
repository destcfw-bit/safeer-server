# Silent group chat deletion

Live messages from verified ordinary group members can be deleted for clear off-topic conversation, standalone random emoji, stickers or videos. This path sends no warnings or mentions, creates no fines, and never removes a participant. The older warning/escalation anti-spam path is disconnected from Al Ezwa's event handler.

All accounting reactions, quoted acceptance replies, completion replies, commands, explicit work requests, prices, phone numbers and map coordinates remain eligible for their normal processing. Voice messages, images/documents (including transfer receipts), location messages and ambiguous location-only orders are preserved. Text classification is conservative and deterministic: an unknown message is kept rather than guessed to be chat.

Staff authorization and a fresh provider group roster protect administrators. Unknown/ambiguous membership or an unavailable role lookup leaves the message in place. Protection flags, bot/outgoing messages, comparison mode, forced replay, repair and recovery bypass this moderation path. All deletion adapters use the current message's own group and provider/session.

Deletion is marked in whatsapp_events raw metadata only after the provider confirms success. Successful events are safe to replay without repeating deletion; failures remain retryable. No captain ledger, reserved payout or balance is changed by this path. Existing financial/blocking notifications outside chat moderation keep their separate behavior.

The public health response includes chatModeration.mode=silent-delete and policyVersion=20261208.1 as deployment markers; these do not assert that a disconnected provider or unavailable roster can delete messages. Tests cover chat versus work, every protected category, provider selection, administrator/unknown identities, live-only execution, confirmed deletion, persistence, duplicate replay and failure behavior, alongside the full PostgreSQL financial regressions.
