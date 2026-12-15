# Notification emails

Important organization notifications are also sent by email, so they aren't missed by people who don't keep the dashboard open. The code is in `Castmill.Notifications.Email`.

## Levels

Every notification type has a level:

| Level | Emailed to | Types |
|---|---|---|
| Security | the organization's admins | `device_registration`, `device_removal`, `device_recovered`, `invitation_accepted`, `member_removed` |
| Alert | the notification's roles (admins and device managers by default) | `device_offline_alert` |
| Info | nobody: dashboard only | everything else |

A new type is dashboard-only until it's added to `@levels`.

## Who gets it

- Admins (Security) or the notification's roles (Alert).
- Not the user who made every change in the email: an admin who removes a screen isn't emailed about it, the other admins are.
- Not the users in the notification's `excluded_user_ids`.

Each recipient gets their own email; addresses aren't shared.

## Grouping

Creating a notification persists its pending email intent and schedules a job on the `email` queue, 5 minutes later. The first job to run for an organization and type atomically claims the pending notifications and creates recipient-specific outbox entries. A recovery job retries missing scheduling and pending deliveries. So 40 screens going offline in a power cut send one email, not 40.

Notifications older than an hour are never emailed, for example when the jobs ran very late.
Each recipient's digest contains only items allowed by their role and not excluded for that recipient.

## Not yet

- Per-user settings (switching Alert emails off).
- Translated emails (they are in English, like the other emails).
- User notifications (`organization_deleted`) and team notifications.
