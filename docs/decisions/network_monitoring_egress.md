# Give only Alertmanager outbound receiver access

Recorded 20 November 2026 from the existing Compose implementation.

`monitoring_egress` gives Alertmanager outbound access to native email,
Slack or controlled webhook receivers. Alertmanager alone joins it.
Other monitors stay on internal networks. No API relay or notifier account
is added.

`stack/compose.yml:637` declares Alertmanager's membership; line 768 declares
the network without `internal: true`. Alertmanager also joins `monitoring`
to receive alerts. Its fixed entrypoint accepts only email, slack or webhook
(`stack/monitoring/alertmanager-entrypoint.sh:63`). Telegram is refused.

Receiver credentials become private tmpfs files before the stock binary
starts. The [monitoring decision](monitoring.md) records that exception and
the accepted response-body logging risk for controlled webhooks. Outbound
connectivity does not remove those credential restrictions.

This stops being right when another monitor needs outbound delivery, a new
receiver is accepted, or webhook endpoints leave operator control. Review
receiver handling before widening this network or changing the entrypoint.
