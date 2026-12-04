---
layout: ../../layouts/Post.astro
title: "How 4.2 MB of PNGs Became 62.66 MB in Codex Session Logs (and Why zstd Didn't Save It)"
description: "Measuring write amplification and zstd's 2 MiB window cliff on codex-cli 0.174.0, building a persistence-boundary CAS prototype (-91.7% hot disk, -97.9% SQLite), and fixing the concurrent GC ABA race."
date: "2026-12-04"
---

# How 4.2 MB of PNGs Became 62.66 MB in Codex Session Logs (and Why zstd Didn't Save It)

Six synthetic `1024×768` PNG images (`4,202,834 B` = 4.20 MB raw, 5.60 MB base64) expanded to **62.66 MB** on disk inside an isolated `codex-cli 0.174.0` session—after just five context compactions, one thread fork, and four full-history subagents. Compressing those six JSONL rollout files with Codex's own `zstd -3` setting only brought the total down to **46.56 MB**.

`zstd` barely moved the needle because of two structural limits: a **2 MiB default sliding window** and per-file compression boundaries. The same failure mode hits any runtime that writes inline media into append-only JSONL logs—including Codex and Claude Code—and the fix splits cleanly depending on whether you already have a transactional metadata DB (like OpenCode's SQLite) or not. Moving images into a persistence-boundary content-addressed blob store (CAS) cuts hot disk usage from 62.66 MB to **5.23 MB (-91.7%)** without changing wire formats, though deduplicating across log files introduces a concurrent GC ABA race with measurable write-path overhead. All measurement scripts, the Rust prototype, and fault-injection tests are MIT-licensed in [`session-storage-bench`](https://github.com/Morgan279/session-storage-bench).

---

## Where the 62.66 MB Comes From—and the 2 MiB zstd Window

Users across coding-agent harnesses have been hitting multi-gigabyte session directories for months—OpenAI Codex `#35458` (~165 GiB, 95% base64 images) and `#34863` (a single 10.2 GB rollout pushing `app-server` to 27 GB RSS), Claude Code `#111197` (7.4 GB across 280 compactions), and OpenCode `#58436` (538 MB of a 587 MB SQLite DB). To see what still happens on current code rather than older builds, I drove the unmodified `codex app-server` binary (macOS arm64) against a local loopback mock OpenAI Responses SSE server in isolated `CODEX_HOME` directories using deterministic synthetic PNGs.

When an image enters a Codex session as an inline `data:image/png;base64,...` URL, three separate mechanisms multiply it on disk.

First, a single turn writes the batch more than once. On Turn 1, all six images (5.60 MB base64) land in the parent rollout twice—once in the model history record (5.64 MB) and again in the UI event stream (5.63 MB)—and are then projected into `thread_history_1.sqlite` (5.73 MB after `VACUUM`).

Second, every compaction rewrites the surviving images. Codex budgets `64,000` carryover tokens for images (roughly 34 standard screenshots), and each Remote Compaction V2 cycle appends a new `CompactedItem` whose `replacement_history` re-embeds the entire surviving batch. Five compactions mean five more full copies in the parent file.

Third, user forks and subagent forks take different persistence paths. A user `thread/fork` writes a zero-copy `history_base` reference (~30 KB, zero images), whereas spawning a subagent with full history (`spawn_agent(fork_turns="all")`) materializes a full ~5.73 MB copy of the latest compacted checkpoint—and all six images—into each child rollout.

That explains the 62.66 MB, but it still leaves the counterintuitive part: why did `zstd -3` only shrink repeated 5.60 MB blocks from 62.66 MB to 46.56 MB?

In `zstd 1.6.0`, Level 3 defaults to a **2 MiB sliding window** (`windowLog = 21`). I checked this against a smaller workload of three `640×480` images (1.10 MB base64 total, safely inside 2 MiB): `zstd -3` collapsed the parent rollout from 4.70 MB down to 0.88 MB. Once a single image batch crosses 2 MiB—six `1024×768` PNGs are 5.60 MB—adjacent compaction copies sit farther apart than the compressor's window. `zstd` never sees the earlier copy; it can only squeeze each base64 block back toward raw PNG entropy (~4.20 MB each).

The cheapest possible fix was to raise the window without changing the storage format: `zstd -3 --long=27` (128 MiB window with long-distance matching enabled). Running all three baselines on the frozen `w2_inline_5c_4s` corpus gave:

```text
=== w2_inline_5c_4s (files=6, lines=344, unique_blobs=6 / 4202834 B) ===
  [A ] Native Hot       : logical=  62664980 B | alloc=  62676992 B
  [B1] Zstd L3 (2MiB)   : logical=  46557379 B | alloc=  46567424 B | comp=  65.6 ms
  [B2] Zstd L3 long=27  : logical=  21190121 B | alloc=  21196800 B | comp=  62.5 ms
```

A 128 MiB window collapses the five compaction copies inside the parent rollout, cutting the total to **21.19 MB**. It still ends up 5× larger than the raw images because compression runs one file at a time. Each of the four subagent rollouts compresses independently and keeps its own ~4.20 MB copy (~16.8 MB combined), and cold compression (which is off by default and gated behind a 7-day age threshold in Codex) does nothing for active sessions or SQLite.

---

## Moving Media Out at the Serialization Boundary

If compression knobs cannot deduplicate across subagent files or shrink active hot logs, the alternative is to externalize media blobs at the JSONL serialization boundary without changing LLM wire formats, `RolloutItem` schemas, or event retention semantics.

In `session-storage-bench`, any `data:<mime>;base64,<payload>` string of at least 1,024 bytes is decoded to raw binary (dropping the 33% base64 overhead immediately) and published under `$CODEX_HOME/media_blobs/sha256/<hh>/<sha256>.bin`. Publishing writes a temp file in the shard directory, calls `fsync`, links it atomically via noclobber `hard_link`, and syncs the shard and parent directories (with an RAII guard removing any temp file on error). In the JSONL line—and in SQLite `thread_items.item_json`—the megabyte-scale string becomes a ~95-byte bijective URI:

```json
// Before (inline base64, ~934 KB per 1024x768 PNG)
{"type": "input_image", "image_url": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAB..."}

// After (persistence-boundary CAS URI, 95 bytes)
{"type": "input_image", "image_url": "codex-blob://sha256/9f86d081...c19a?mime=image%2Fpng&bytes=700472"}
```

MIME values are percent-encoded, and any literal user string that happens to start with `codex-blob://sha256/` or `codex-blob-lit://` is escaped under `codex-blob-lit://`, so encoding and decoding are strictly bijective. On resume, metadata scans and pagination stay lazy and never read blob bytes; only the latest `CompactedItem` and trailing turns are hydrated, checking both byte length and SHA-256 on every read.

Benchmarking all four strategies in release-mode Rust on `w2_inline_5c_4s` (macOS Apple Silicon, APFS SSD, 5-run mean for resume):

| Strategy | Logical / Allocated | vs. Native Hot | Write / Compress | Parent Resume (Bytes Read) |
| --- | ---: | ---: | ---: | ---: |
| **[A] Native Hot** | 62.66 / 62.68 MB | 100.0% | 41.1 ms (no fsync) | 3.84 ms (39.70 MB) |
| **[B1] Cold `zstd L3` (2 MiB)** | 46.56 / 46.57 MB | 74.3% | 65.6 ms (compress) | 34.48 ms (full decompress) |
| **[B2] Cold `zstd L3 --long=27`** | 21.19 / 21.20 MB | 33.8% | 62.5 ms (compress) | — |
| **[C] CAS Hot (JSONL + Blobs)** | **5.23 / 5.27 MB** | **8.3% (-91.7%)** | 263.9 ms nofsync / 311.8 ms fsync | **0.32 ms** lazy (0.48 MB) / 9.18 ms hydrated |
| **[C] CAS Cold (`.zst` + Blobs)** | **4.36 / 4.39 MB** | **7.0% (20.6% of B2)** | — | — |

On the real `w2_inline_5c_4s/thread_history_1.sqlite` (after `wal_checkpoint(TRUNCATE)` and `VACUUM`), replacing the six inline images with `codex-blob://` URIs shrinks the database from `5,730,304 B` to **`118,784 B` (-97.93%)** (`scripts/sqlite_cas_bench.py`). Across all three frozen Codex corpora (`w1`, `w2`, `w3`), all **863 / 863** real JSONL lines round-trip with exact JSON equality.

---

## The Catch: Concurrent GC ABA Races and Real Write Costs

That 5.23 MB number looked finished until I tested concurrent garbage collection. Single-file compression never has to worry about cross-file references; a shared blob store in a log-only system does.

Suppose two processes share `$CODEX_HOME`, and blob `H` was written days ago by a thread that has since been deleted. `H` is now unreferenced and older than the GC grace period:

```text
Process A (active writer)                      Process B (mark-and-sweep GC)
-------------------------                      -----------------------------
1. Encodes image -> dedup hit on H
   (skips writing H; prepares JSONL line)
                                               2. Scans all JSONL files -> H unreferenced
                                               3. Checks mtime(H) -> older than grace window
                                               4. Unlinks H from media_blobs/
5. Appends JSONL line referencing H
6. Next resume -> MissingBlob crash
```

My first prototype tried to keep writes fast by caching seen `(data_url -> hash)` entries in memory and throttling `mtime` touches for 10 seconds. That made the write numbers look great, and it also left two real holes: GC could unlink `H` in the gap between Process A's existence check and its JSONL flush, and a memo-cache hit could skip checking disk after GC had already deleted an unreferenced blob.

Fixing those holes cleanly in a log-only architecture required four changes:

- **Shared/exclusive lock coordination (`rollout-maintenance.lock`)**: Writers hold a shared `WriterLeaseGuard` (`lock_shared`) across encode and JSONL flush; GC takes an exclusive `try_lock` and backs off cleanly whenever a writer is active.
- **Per-hit existence check and `mtime` refresh**: Even on a memo-cache hit, the writer verifies that the blob file still exists on disk (falling back to `put_bytes` if not) and refreshes `mtime`, keeping crash-orphaned or freshly referenced blobs inside the grace window.
- **JSON-aware GC marking**: GC parses JSONL and `.jsonl.zst` records with `serde_json` and walks decoded strings instead of grepping raw text, so JSON-escaped slashes (`codex-blob:\/\/sha256\/...`) are never missed.
- **Temp-file reclamation**: Interrupted writes clean up `.blob-tmp-*` files via an RAII guard, and GC sweeps any leftovers left by hard kills.

In `session-storage-bench`, `cargo test` (5/5 unit and concurrency tests) and the corpus safety suite (5/5 checks) verify archive survival, parent deletion with child survival and zero-byte-leak full reclaim (`4,202,834 B`), crash-before-reference orphan expiry, 1-byte bitflip `IntegrityMismatch` detection, and both sides of the ABA race—reproducing `MissingBlob` when `touch_on_dedup_hit=false` and confirming survival with `touch_on_dedup_hit=true` plus the shared writer lease.

The write-path price is visible in the table above. Hardening the writer pushes total write time across the 6 files (344 lines, 66 blob references) from **41.1 ms** (un-fsynced native append) to **263.9 ms** (nofsync) and **311.8 ms** (with blob + shard/parent directory `fsync`), with per-line P50/P99 moving from `8.1 / 2,334.5 µs` to `16.8 / 25,429.7 µs`. Amortized across multi-second LLM turns, that ~270 ms total delta over a 6-file session is negligible compared to inference latency—though it would matter in a high-throughput non-LLM log pipeline. In exchange, hot disk drops by 91.7% and lazy parent resume scans drop from **3.84 ms (39.70 MB read)** to **0.32 ms (0.48 MB read)**, while full hydrated resume takes **9.18 ms** (including SHA-256 verification and base64 re-encoding).

---

## How Other Agent Harnesses Handle This

Once the lock and GC tradeoffs are clear, auditing current HEAD source code (2026-12-04) across four production harnesses shows a clean architectural split:

| Harness | Primary Store | Media Externalization | Compaction / Fork Amplification |
| --- | --- | --- | --- |
| **OpenAI Codex** (`0.174.0`) | Append-only JSONL + SQLite projection | None locally (`InlineAttachmentStore`) | Rewrites retained images on compaction; `spawn_agent(fork_turns="all")` full-copies |
| **Claude Code** (`2.1.311`, closed) | Append-only JSONL (`~/.claude/projects/`) | None (`#85302`: double writes) | Rewrites across compactions (`#111197`: 7.4 GB / 3.6 GB RAM on resume) |
| **OpenHands SDK** (`main@083399c`) | Per-event JSON files + `parent_id` tree | None (`ImageContent.image_urls` inline) | No compaction rewrite (`Condensation` appends forgotten IDs); `LocalConversation.fork()` deep-copies all event files |
| **OpenCode** (`dev@793fe4f`) | SQLite (`session_message`/`part` + `blob`/`blob_ref`) + FS `BlobStore` | Opt-in (`experimental.media_blob`): SHA-256 `SessionBlob` + transactional `BlobRefTable` | Compaction writes summary + `keepID` pointer; forks share `blob` hashes via ref rows |

OpenCode's December 2026 design (`SessionBlob` + `BlobRefTable` + filesystem `BlobStore`) avoids the entire grace-window GC problem because its metadata already lives in one transactional SQLite database: inserting/deleting references and deciding when to unlink a blob file sit inside a single write transaction (`BlobStore.ts:178-197`). Storing raw binary inside SQLite tables still leaves un-reclaimed free pages until `VACUUM`, which is why OpenCode itself moved binary payloads out to a filesystem directory on December 2.

---

## Takeaway and Limits

The storage choice splits cleanly on one question: **do you already have a transactional metadata database?** If yes (like OpenCode), put reference rows in SQLite and raw binary blobs on the filesystem—you get immediate reference counting with no GC race. If append-only JSONL files are your source of truth (like Codex or Claude Code), a persistence-boundary CAS cuts hot disk by >90% without touching wire schemas, but you must budget for shared/exclusive writer-GC locks, per-hit verification, delayed reclamation, and blob hydration when exporting single-file archives (e.g. `/feedback` bundles).

**Limits of this measurement:** all runs used deterministic synthetic PNGs on macOS Apple Silicon (APFS SSD) against unmodified Codex corpora. Windows NTFS hard-link and file-locking semantics, desktop Chromium RSS peaks, and `SafeImageDecoder` `image_replay_sources` amplification were not measured.
