# PRD: Tallyhook pricing and packaging v2

| | |
| --- | --- |
| Owner | Renata Okafor (PM, Monetization) |
| Engineering lead | Sam Whitfield |
| Design | Lucía Ferreira |
| Finance partner | Dev Malhotra |
| Status | In review |
| Last updated | 2027-01-12 |
| Target launch | 2027-02-08 |

## Summary

Tallyhook is a time-tracking and invoicing tool for small agencies and freelancers. Today we sell one paid plan (Pro, $12 per seat per month) and a free plan with no hard limits. About 61% of active workspaces never pay, and support spends roughly 30% of its time on free workspaces. This PRD replaces the current packaging with three plans (Free, Team, Business), adds usage limits to Free, and moves invoicing for paid plans to a usage-based model billed through Stripe.

## Goals

1. Lift free-to-paid conversion from 3.1% to 5% of new workspaces within 90 days of launch.
2. Cut support time spent on free workspaces in half by moving them to self-serve help only.
3. Give agencies above 25 seats a plan with SSO and audit logs so sales can close the 14 open Business opportunities in the pipeline.

## Non-goals

- Changing how time entries, timers or reports work.
- A reseller or partner program.
- Discounts for nonprofits or education. These stay manual through sales.

## Plans

| | Free | Team | Business |
| --- | --- | --- | --- |
| Price | $0 | $10 per seat / month | $18 per seat / month |
| Seats | Up to 3 | Unlimited | Unlimited, 25 seat minimum |
| Active projects | 2 | Unlimited | Unlimited |
| Time entry history | Last 90 days | Unlimited | Unlimited |
| Invoices | 5 per month | Unlimited | Unlimited |
| Integrations | Google Calendar | All | All, plus API access |
| SSO and audit log | No | No | Yes |
| Support | Help center | Email, 1 business day | Email and chat, 4 hours |

Existing Pro workspaces move to Team at their current price ($12) for 12 months, then to the Team list price.

## Annual billing

Annual plans get a 20% discount. We looked at 15% and 25%. Harvest and Toggl both sit at 20%, and Dev's model shows 25% costs about $180k in year-one revenue for a churn improvement we can't distinguish from noise. Finance approved 20% on 2026-12-18. This is settled.

## Currency

Launch prices are in USD only. 98% of current paid workspaces already bill in USD, and the remaining 2% (mostly UK and Netherlands) keep their current EUR and GBP prices as grandfathered plans. Local currency pricing is planned for Q3 and is out of scope here.

## Limits and enforcement

Limits are checked when a user creates something that counts against a limit: a project, an invoice, or an invited member. Existing data is never hidden at launch; a workspace already over a limit on launch day keeps what it has but cannot add more until it is under the limit or upgrades.

Limits are enforced everywhere a user can start a timer or create a project, including the iOS and Android apps, the browser extension, and the public API.

Time entry history on Free is a rolling window. Entries older than 90 days stay stored but are not shown in reports or exports on Free.

## Upgrade prompts

When a Free workspace hits a limit, the user sees an upgrade modal on the web app explaining which limit they hit and what Team includes. The modal has one primary action, "Upgrade to Team", which opens Stripe Checkout with the seat count prefilled.

Prompts by trigger:

- **Project limit.** Shown when creating a third active project.
- **Invoice limit.** Shown when creating the sixth invoice in a calendar month.
- **Member limit.** Shown when a workspace adds its 6th member. Admins see the modal; other members see a note asking them to contact an admin.
- **History limit.** Shown as a banner on reports that would include entries older than 90 days.

Admins also recieve a weekly email when the workspace is within one unit of any limit.

## Downgrades

A workspace can move from Team or Business to Free at any time from Billing settings. The downgrade takes effect at the end of the current billing period, and we do not refund unused time. A Business workspace can move to Team immediately, with a prorated credit applied to the next invoice.

Seats are reduced at the end of the period. Admins choose which members keep access on the downgrade screen; the rest are deactivated and can be reactivated later.

## Billing and invoicing

Paid plans move from flat per-seat invoices to usage-based invoices: each month we bill for the highest number of active seats in that month. Stripe Billing handles subscriptions, proration and dunning.

Sales tax and VAT are calculated by Taxwise. Our current tax setup cannot handle usage-based invoices, so Taxwise is required for any paid plan on the new pricing. The Taxwise order form is with Legal now. Taxwise quoted about four weeks from signature to production API keys, plus one week of our own integration testing in their sandbox.

Invoices show seat count, period, unit price, tax and total. Customers can download PDF invoices from Billing settings, as they can today.

## Launch plan

| Date | Milestone | Owner |
| --- | --- | --- |
| 2027-01-19 | Pricing page copy and design final | Lucía |
| 2027-01-22 | Limits enforcement behind a flag in staging | Sam |
| 2027-01-26 | Stripe and Taxwise integration in staging | Sam |
| 2027-02-01 | Email to existing customers announcing the change | Renata |
| 2027-02-08 | Public launch: new pricing page, limits on for new workspaces | Renata |
| 2027-03-08 | Limits on for existing Free workspaces | Renata |

Existing customers get 30 days' notice before anything changes for them, which is why existing Free workspaces get limits a month after launch.

## Metrics

- Free-to-paid conversion of new workspaces at 30, 60 and 90 days.
- Upgrade modal views and click-through, by trigger.
- Support tickets from Free workspaces per week.
- Net revenue retention for workspaces that were on Pro.

## Risks

- **Backlash from long-time free users.** Mitigated by the 30-day notice and by keeping all existing data visible on launch day.
- **Sales cycle for Business.** Business needs SSO, which ships in the same release; if SSO slips, Business stays sales-assisted until it lands.
