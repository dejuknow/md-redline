# ADR 0042: UUIDv7 for new primary keys

| | |
| --- | --- |
| Status | Accepted |
| Decided | 2026-10-28 |
| Owner | Hana Sato (Backend) |
| Approved by | Backend guild, 2026-10-28 meeting |

## Context

Our primary keys are `bigint` identity columns. Two problems keep coming back. First, the mobile apps create records offline and need an ID before they sync, which today means a temporary client ID and a remap on sync; the remap code has caused four production incidents this year. Second, sequential integer IDs in public URLs let anyone count our invoices and customers.

## Decision

New tables use UUIDv7 primary keys, stored in the native PostgreSQL `uuid` type. Clients may generate IDs; the server accepts any valid UUIDv7 and rejects other versions with a 400.

Existing tables keep their `bigint` keys. We will not migrate them: the largest has 2.1 billion rows and every foreign key in the schema points at it, so a migration would cost months for no user-facing gain. Tables that mix both (a new table referencing an old one) use a `bigint` foreign key, as normal.

## Alternatives considered

- **UUIDv4.** Random, so inserts scatter across the B-tree index. In our benchmark on a 200 M row table, UUIDv4 inserts were 2.4 times slower than UUIDv7 and the index was 38% larger after a week of churn. Rejected.
- **ULID.** Same time-ordered property as UUIDv7, but it needs a `text` or custom column and has no native PostgreSQL type. UUIDv7 is now an RFC (9562) and fits the existing `uuid` type. Rejected.
- **Snowflake-style 64-bit IDs.** Compact, but needs a coordinated worker ID per writer, and our mobile clients cannot get one offline. Rejected.

## Implementation

- Server-side generation uses the `uuid` package, version 11, already a dependency of the API. We will not add a second UUID library.
- The mobile apps use the platform library on iOS (Foundation, iOS 17+) and the `java-uuid-generator` package on Android, both already in the apps.
- A lint rule in the migrations repo rejects new `bigint` identity columns on new tables, with an allowlist for join tables.

## Consequences

- Public URLs for new resources no longer reveal counts.
- The offline remap code can be deleted once the three tables the mobile apps create offline (`time_entries`, `notes`, `attachments`) are replaced in the Q1 schema work.
- Keys are 16 bytes instead of 8. On our largest projected new table this adds about 3 GB of index over two years, which we accept.
- Debugging by eye is harder with UUIDs. The admin tools already show a short form (first 8 characters) next to every full ID.

## Rollout

This applies to every table created after 2026-11-01. The lint rule went live on that date. There is no flag and nothing to roll back: tables created before then are untouched, and the first tables using UUIDv7 (`expense_receipts`, `client_portals`) shipped in release 2026.11 without issues.

## References

- RFC 9562, "Universally Unique IDentifiers (UUIDs)", section 5.7.
- Benchmark notebook: `backend-bench/uuid-insert-2026-10.ipynb`.
- Incident reviews for the offline remap bugs: INC-311, INC-340, INC-362, INC-377.
