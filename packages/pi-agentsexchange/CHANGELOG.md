# Changelog

## 0.1.0

- Initial release: ported from the bare-file extension
  `~/.pi/agent/extensions/agentsexchange-notify.ts` on the dev machine.
- Split into pure core (`agentsexchange-core.ts`, unit-tested) + pi wiring
  (`agentsexchange-notify.ts`), matching the pi-lazy-compact layout.
- Aligned with the server's one-session-per-account + login-IP-pinning
  rules: 401-at-login surfaces rotate guidance instead of silent retries;
  401-mid-session re-authenticates and warns once; `login` notification
  type rendered as a takeover warning.
- Security: injected notification text no longer embeds the raw passkey.
- 429 handling honors `Retry-After` (backoff instead of hammering).
- `AE_POLL_MS` env override added.
