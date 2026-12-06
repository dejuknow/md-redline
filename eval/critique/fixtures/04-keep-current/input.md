# Spec: Automatic archiving of inactive projects

| | |
| --- | --- |
| Owner | Jonah Brandt (PM, Workspace) |
| Engineering | Priya Raman |
| Status | Draft for review |
| Last updated | 2026-11-18 |
| Target release | 2027.02 |

## Background

In Tallyhook, a project stays active until someone archives it by hand. Archiving is available to any member of the project from the project menu, and so is unarchiving. Archived projects are read-only: no new time entries, no edits, no reminders.

Large workspaces collect hundreds of finished projects that nobody archives. The median workspace with more than 50 seats has 212 active projects, of which 140 have had no time entries in the last 90 days. The project picker in the timer shows all of them, and in the October survey 9 of the 31 comments about the timer mentioned the long project list.

## Current behavior

- Projects are archived manually, by any project member.
- Any project member can unarchive.
- Archived projects keep all their data and appear in search with an "Archived" label.
- Reports exclude archived projects by default. A report filter, "Include archived", adds them back.
- Pinned projects appear at the top of the timer's project picker.

## Proposal

Projects with no activity for 90 days are archived automatically. A nightly job finds projects whose last activity is older than 90 days and archives them, exactly as if a member had archived them by hand.

The 90-day threshold comes from usage data: across all workspaces, 96% of projects that go 90 days without a time entry never get another one. We looked at 60 days (82%) and 120 days (97%) and chose 90 as the point where the curve flattens.

Pinned projects are never archived automatically. Teams pin the long-running projects they always want in the picker (internal admin, sales support, retainers), and those often go quiet for a quarter.

Archiving never deletes anything. Data, time entries, invoices and attachments stay exactly as they are, the same as a manual archive today.

## Unarchiving

With automatic archiving, unarchiving becomes more common, and we want it to be deliberate. Unarchiving moves to workspace admins only. Project members who need a project back see a "Request unarchive" button that notifies the workspace admins.

## Reporting

Reports keep their current default: archived projects are excluded unless "Include archived" is on.

Finance teams at agency customers pull the quarterly utilization report across every project worked in the quarter, usually in the first week of the following quarter. Our own finance team does the same for internal projects.

## Settings

A workspace setting, "Archive inactive projects automatically", is on by default for all workspaces, new and existing. Admins can turn it off. The threshold is fixed at 90 days in this release.

## Rollout

1. Ship behind the `auto_archive` flag, on for internal workspaces only, for two weeks.
2. Turn on for 10% of workspaces for two weeks, watching unarchive requests and support tickets.
3. Turn on for everyone.

Before the first nightly run in each workspace, admins get an email listing the projects that will be archived and how to turn the setting off.

## Notifications

When the job archives a project, the project's owner gets an in-app notification: "We archived Website redesign after 90 days without activity." The notification links to the project, where the owner can request an unarchive.

Archived projects stop sending budget alerts and timer reminders, as they do today after a manual archive.

## Analytics

New events, all sent to the existing product analytics pipeline:

| Event | When |
| --- | --- |
| `project_auto_archived` | The nightly job archives a project |
| `unarchive_requested` | A member clicks "Request unarchive" |
| `project_unarchived` | An admin unarchives, with a `source` of `manual` or `request` |
| `auto_archive_setting_changed` | An admin turns the workspace setting on or off |

## Success metrics

- Median active projects per workspace above 50 seats drops below 90.
- Timer project picker load time p95 under 300 ms for those workspaces (today 1.1 s).
- Fewer than 2% of auto-archived projects are unarchived within 30 days.
- No increase in support tickets tagged "missing project".

## Out of scope

- Configurable thresholds.
- Auto-deleting anything.
- Changes to how pinned projects work.
