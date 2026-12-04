# Tech spec: Move the notifications database to Aurora PostgreSQL 16

| | |
| --- | --- |
| Author | Maya Lindqvist (Platform) |
| Reviewers | Tomás Herrera (SRE), Aisha Rahman (Notifications), Kofi Mensah (Data) |
| Status | Ready for review |
| Last updated | 2026-11-30 |
| Planned cutover | Saturday 2027-01-16, 06:00 UTC |

## Background

The notifications service stores delivery state, user preferences and the outbound queue in a self-managed PostgreSQL 11 primary with two streaming replicas on EC2 (`r5.4xlarge`, 6 TB gp2). PostgreSQL 11 has been end of life since November 2023, the instances run an Ubuntu release that stops receiving security patches in April 2027, and the primary hit 91% disk in October. Every storage increase so far has needed a manual resize and a failover.

The service handles about 2,400 writes per second at peak (weekday 14:00 to 17:00 UTC) and about 300 per second overnight on weekends.

## Goals

- Move all notifications data to a managed Aurora PostgreSQL 16 cluster.
- No more than 2 minutes of write unavailability during cutover. Email and push sends that fail during that window are retried by the existing outbound queue, so a short pause is invisible to users.
- Bring `delivery_events` history back online: today it is truncated to 30 days on the primary and the rest lives only in S3.

## Non-goals

- Schema changes beyond what PostgreSQL 16 requires.
- Moving other services off the shared EC2 fleet.
- Changing the outbound queue design.

## Why Aurora

We compared Aurora PostgreSQL, RDS for PostgreSQL and staying self-managed on newer instances. Aurora wins on the two things that hurt us today: storage grows automatically without a resize or failover, and failover to a reader takes under 30 seconds in our tests against under 2 minutes for RDS Multi-AZ. At our size the monthly cost is within 6% of RDS ($9,800 against $9,250, estimate from Kofi's sheet). SRE signed off on Aurora in the 2026-11-12 architecture review. This choice is final.

## Retention

`delivery_events` keeps 13 months of history, as required by the messaging compliance policy (POL-114, owned by Legal). Older partitions are dropped monthly by the existing partition job. This is unchanged by the migration.

## Data volume

| Table | Rows | Size |
| --- | --- | --- |
| `delivery_events` (last 30 days, on primary) | 410 M | 1.9 TB |
| `delivery_events` (S3 archive, months 2 to 13) | 1.8 B | 7.4 TB uncompressed |
| `notification_preferences` | 38 M | 22 GB |
| `outbound_queue` | ~2 M at any time | 4 GB |
| Other tables | | under 10 GB |

## Approach

1. **Provision.** Create the Aurora cluster (one writer, two readers, `db.r7g.4xlarge`) with Terraform in the `platform-data` workspace, parameter groups matching the current `postgresql.conf` where the settings still exist.
2. **Replicate.** Set up logical replication from the PostgreSQL 11 primary to Aurora for every table except the archived part of `delivery_events`. Initial sync of 2 TB takes about 20 hours based on the staging run.
3. **Backfill.** Load the 1.8 billion archived `delivery_events` rows from S3 into Aurora with the backfill worker. The worker reads Parquet files from `s3://notif-archive/delivery_events/`, writes in batches of 10,000 rows, and runs against the production Aurora writer so the data is in place before cutover. It runs in parallel with replication.
4. **Verify.** Compare row counts and checksums per partition between the old primary and Aurora, using the existing `pg-compare` tool. Any mismatch stops the process.
5. **Cut over.** See below.
6. **Decommission.** Shut down the EC2 primary and replicas 48 hours after cutover, after a final snapshot to S3.

## Cutover

Cutover happens in the Saturday 06:00 UTC low-traffic window. Steps, in order:

| Step | Action | Owner |
| --- | --- | --- |
| 1 | Announce start in #notif-ops and pause the nightly partition job | Maya |
| 2 | Scale the notifications service to read-only mode with the `NOTIF_READ_ONLY` flag | Aisha |
| 3 | Wait for logical replication lag to reach zero, then stop the subscription. Under weekend load this takes 10 to 15 minutes. | Maya |
| 4 | Reset sequences on Aurora to the old primary's values plus a 1,000,000 margin | Kofi |
| 5 | Update the `notif-db.internal` CNAME to the Aurora writer endpoint | |
| 6 | Restart notifications pods so connection pools pick up the new endpoint | Aisha |
| 7 | Turn off `NOTIF_READ_ONLY` and watch error rates for 30 minutes | Aisha |
| 8 | Resume the partition job and announce completion | Maya |

While the service is read-only, the outbound queue holds new sends and the the API returns 503 with `Retry-After` for preference updates.

## Monitoring

- Datadog dashboard `notif-aurora-migration` with replication lag, writer CPU, commit latency and queue depth.
- Page Maya and Tomás if commit latency p99 exceeds 50 ms or replication lag exceeds 60 seconds before cutover.
- After cutover, the existing notification SLO alerts apply unchanged.

## Testing

The full sequence ran in staging on 2026-11-21 with a 1/20 scale copy of production data. Replication, verification and cutover all completed; cutover took 9 minutes end to end in staging. The backfill worker processed the staging archive (90 M rows) in 3 hours.

## Timeline

| Date | Milestone |
| --- | --- |
| 2026-12-07 | Aurora cluster provisioned in production |
| 2026-12-09 | Logical replication started |
| 2026-12-10 | Backfill started |
| 2027-01-08 | Verification complete |
| 2027-01-16 | Cutover |
| 2027-01-18 | Decommission EC2 instances |

## Open risks

- **Logical replication and large transactions.** The nightly partition job creates large transactions. We pause it during the initial sync and during cutover.
- **Sequence drift.** Covered by step 4 and the 1,000,000 margin.
