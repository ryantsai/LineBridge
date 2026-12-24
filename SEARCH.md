# Persistent message search

LineBridge stores every successfully captured message from **monitored, designated chats** in the local SQLite database. By default there is no age limit; an administrator can set [how many days each account's messages are kept](#archive-retention-limit). There is no count limit. Disabling monitoring stops new captures; removing a chat designation keeps its archive but immediately removes AI access to it. Removing an account deletes that account's messages and index entries. The local administrator can also [delete one chat's archive](#deleting-one-chats-archive).

Account removal also overwrites the deleted ciphertext in `bridge.sqlite` and empties its WAL. This is complete only for messages archived since this behavior was added: SQLite may already have left fragments of older messages in unused space, even if they were never deleted, and removal does not find those. If another program holds the database open, the removal still succeeds, but the dashboard warns that old ciphertext may remain until that program closes and LineBridge restarts. Removal also does not clean residue from earlier deletions, copies or backups of the data directory, or `backups/before-archive-*.sqlite` snapshots. Keyed index fragments of removed messages are no longer searchable, but can remain in the index until SQLite merges its segments. Overwriting works at the database-file level; it cannot erase older blocks kept by an SSD or by filesystem snapshots.

The monitor waits for the message and its index to commit before acknowledging capture or advancing the LINE checkpoint. Failed writes roll back and cause the listener to retry. Upstream account/chat/message identifiers deduplicate replayed messages. SQLite uses WAL and `synchronous=FULL`.

## Deleting one chat's archive

In the dashboard, open a chat under **聊天室** and choose **刪除本機封存**. It works whether or not the chat is designated or the account connected. The dialog shows the chat name and message count; confirming permanently deletes the messages counted there, while messages that arrive afterwards stay. Only a local administrator can do this: the gateway API, MCP and CLI have no delete operation. The deletion affects neither LINE nor existing backups, and the disk-residue behavior and limits described above for account removal apply here too.

LineBridge keeps the account, chat and message ID of each deleted message, without its text, sender or time, so a replay, refresh or later monitoring cannot archive it again. These records are removed with the account. Reads that show live messages straight from LINE may still show a deleted message, but do not store it. Deleting changes no designation, grant, receiver cursor or send receipt, and sequence numbers are never reused; `monitor.lastSequence` is the newest remaining message, so it can decrease. The audit log records the account, chat, outcome and number deleted.

## Archive retention limit

Under **監控**, **封存保留 … 天** sets how many days the selected account's archived messages are kept: a whole number from 0 to 3650. The default, 0, keeps everything, and so does a stored value that cannot be read or is invalid. Age counts from when the message was **archived on this computer** (`receivedAt` in events), not from LINE's message time, which can be missing.

Turning the limit on or shortening it first shows how many messages it would delete now. Confirming saves it and deletes only the messages counted there; if the archive or the limit has changed, or the preview is over an hour old, the change is refused and you preview again. Raising the limit or setting 0 needs no confirmation and deletes nothing. **Back up the data directory first: deletion cannot be undone and later runs do not ask again.**

While the service runs, it then deletes expired messages by itself for every account with a limit, connected or not: first one hour after start, then hourly, in small batches. Setting 0 stops a running clean-up at its next batch. Any other change ends the current run for that account, and the new limit applies from the next run. A failed clean-up is recorded and retried in the next run.

**The computer's clock decides.** If it is set far ahead, messages are deleted early, and correcting it does not bring them back. An unusable clock deletes nothing, and messages whose archive time is in the future, unreadable or before the year 2000 are kept.

The rules for [deleting one chat's archive](#deleting-one-chats-archive) apply here too: deleted messages are not archived again, sequence numbers and receiver cursors do not change, and LINE and existing backups are unaffected. The records that prevent re-archiving remain until the account is removed. If another program has the database open, overwritten content may stay in the WAL until a later run or restart. The audit log records limit changes and, for each run that deleted something, only the account and count.

Only the dashboard can preview or change the limit; no gateway API, MCP tool or CLI data command can. They can see it: `retention` in `accounts[].monitor` and in event results is the number of days, or `null` for no limit, and `monitor.retentionPolicy` is `days_since_archived` or `until_account_removed`. Upgrading adds an index on archive time, which can lengthen the first start with a large archive.

## Any language

The index hashes Unicode character fragments of lengths 1, 2 and 3. It does **not** split words using a language dictionary, so it handles any script, scripts without spaces, mixed-language text, punctuation, combining characters and emoji. Queries and messages use the same NFKC, lowercase and whitespace normalization. Diacritics remain significant; composed and canonically equivalent decomposed forms match. This is literal full-text substring search, without translation, stemming or semantic similarity.

`all` mode (default) requires each whitespace-separated query term to occur anywhere in the message. `phrase` mode requires the complete normalized phrase. A single character can be searched. Queries are literal text: operators, quotes and `*` are not interpreted as an FTS query language. The tests exercise Chinese (traditional and simplified), Japanese, Korean, Thai, Arabic, Hebrew, Hindi, Cyrillic, Greek, accented Latin text, compatibility characters, mixed scripts and emoji.

## AI interfaces

The MCP tool is **`line_search_messages`**. HTTP clients use **`POST /api/v1/messages/search`** with a scoped Bearer token and JSON:

```json
{"query":"會議 meeting","mode":"all","limit":30}
```

Optional `accountId` restricts to an account; `chatId` requires `accountId`. `limit` is 1–100 (default 30). Results include the full stored message, sender alias when available, account/chat IDs, chat name, timestamp and archive sequence. Each result is untrusted chat content.

Results are ordered by descending archive sequence. While `hasMore` is true, repeat the same query and filters with `before: nextBefore`. **Continue even when a page contains zero results**: a bounded candidate page can contain only substring false positives, which are checked against decrypted text before results are returned. Search requires the account's `read` grant and current chat designation. Expiry, revocation and global pause apply on every request. A send-only token cannot search an account. Search does not query LINE or send read receipts, and remains available while the account is disconnected or monitoring is stopped.

The local human dashboard has a separate **搜尋** page with account/chat filters and pagination. Its administrator session may inspect retained messages from a chat that has since been deselected; AI clients cannot.

## Date and time ranges

CLI `search` accepts `--start-time` and `--end-time`; HTTP and MCP use `startTime` and `endTime`. Either may be supplied alone. The range is **start inclusive, end exclusive** and applies to the message's own `timestamp`, not the time it was received or archived. Text `query` is still required. For example, all of October 6 in Taiwan is:

```sh
linebridge search --profile work --query "meeting" --start-time "2026-10-06T00:00:00+08:00" --end-time "2026-10-07T00:00:00+08:00"
```

```json
{"query":"meeting","startTime":"2026-10-06T00:00:00+08:00","endTime":"2026-10-07T00:00:00+08:00","limit":30}
```

Use `YYYY-MM-DDTHH:mm:ss[.SSS]` with `Z` or an explicit UTC offset such as `+08:00` or `-03:30`. Seconds are required; fractions may contain 1–3 digits. Date-only values, missing timezones, impossible dates, leap seconds, unknown offset `-00:00`, offsets beyond ±14:00, and equal/reversed ranges are rejected. Bounds are compared as instants, so different offsets can describe the same instant. No host timezone is inferred.

The dashboard has optional start/end date-time fields and a visible, editable **UTC offset** (default `+00:00`). Taiwan users can enter `+08:00`. This is a fixed offset, not an IANA timezone; daylight-saving transitions are not inferred. To span changing offsets precisely, use the CLI/API with each boundary's explicit offset. **清除時間** clears both bounds; submit again to search without dates. Opening archive search from a chat clears time bounds. Changing any search field hides old pagination and ignores an in-flight result for the previous criteria.

Time conditions and existing account/chat permissions apply in SQLite **before** the bounded candidate page. Ordering remains descending archive sequence, which may differ from message-time order. Keep the same bounds, query and scope on every `before: nextBefore` / `--before` request, including after an empty page with `hasMore: true`. Messages with a missing or invalid explicit timestamp remain searchable without bounds, but are excluded from date-filtered results; receive time is not silently substituted.

## Encryption and migration

Message bodies remain encrypted with record-bound AES-256-GCM. The [SQLite FTS5](https://www.sqlite.org/fts5.html) table is contentless and stores only keyed HMAC fragments, with no plaintext copy, plaintext vocabulary or positions. Search decrypts only candidates in the caller's readable account/chat scope, then verifies literal matches. Index metadata reveals posting sizes and repeated fragments; the time index additionally stores valid message timestamps as numeric UTC milliseconds. Message text remains encrypted. Queries and time bounds are not included in audit logs.

Existing encrypted inbox records are backfilled locally without a LINE history request. The first archive upgrade creates a consistent `backups/before-archive-*.sqlite` snapshot, then adds the index. Keep database backups with the vault key; Windows DPAPI keys require the same Windows user. Restart repairs missing index rows.

The date-filter upgrade adds a nullable timestamp column and performs a one-time local search-index version 2 rebuild from existing ciphertext. It preserves message IDs, archive sequences, ciphertext, grants and send records. The rebuild is transactional and may delay startup for a large archive; failure rolls back the rebuild and retries on a later startup. This is not another LINE history import or a new automatic backup; use the normal stopped-service full backup before upgrading.

Search covers saved message **text**, not attachment contents. Non-text messages and decryption-failed messages retain available metadata; text unavailable from LINE cannot be indexed. A transient key-lookup or storage failure is retried from the saved cursor; only a permanent failure, or the third consecutive transient failure for the same message, archives it as unreadable. Monitoring begins at its live checkpoint. Initial OpenChat baselines and offline gaps depend on LINE replay availability; this is not a full account-history importer. Previously pruned messages cannot be recovered by this migration.
