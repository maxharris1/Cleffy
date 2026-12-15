# Free access invites: approved mockups

Max approved these screens on Dec 15, 2026. They are the visual reference for
the free-access tickets (#720 to #726) and for QA.

Each screen has a PNG and a standalone HTML file that renders it. Open the HTML
in a browser to inspect spacing and colors.

| Screen | Files | Ticket |
| --- | --- | --- |
| Invite email | `invite-email.png`, `invite-email.html` | #721 |
| Accept invite (phone) | `invite.png`, `invite.html` | #723 |
| Invite already used | `invite-used.png`, `invite-used.html` | #723 |
| Settings plan card | `plan-settings.png`, `plan-settings.html` | #724 |
| Ending-soon banner and Keep Teacher panel | `ending-soon.png`, `ending-soon.html` | #724, #725 |
| Access ended notice | `ended.png`, `ended.html` | #724 |
| CRM "Give free access" | `crm-give-free-access.png`, `crm-give-free-access.html` | cleffy-crm |

## How to read them

- Copy is exact. Headings, body text, buttons and footnotes must match word for word.
- Names, email addresses, dates, day counts and score or student counts are sample
  data. The app fills in the real values.
- `[TEACHER PRICE]` is the Teacher price for the chosen period, from the billing config.
- Small notes in gray describing when something shows (for example "Shown once, the
  first time they open Cleffy after the end date.") are behavior notes for the
  builder, not UI copy. Do not render them.
- Match layout and hierarchy using the app's existing components and tokens.
