# Download names, partial files, and retries

## Output identity

An HTTP task owns one output path. TrueDown chooses its name from the caller's
filename, a resolver's verified filename, or a sanitized URL filename, in that
order. The fallback is `download`. Once admitted to the engine, that path remains
fixed across failures, retries, pauses, restarts, and refreshed resolver URLs.
An already numbered caller filename is preserved; retry never adds another
suffix to it. Ordinary unnamed HTTP downloads pin the URL-derived name before
submission instead of letting response headers or the engine rename the file.

Google Drive folder titles and user-provided local names may differ from the
download response filename (including its extension). First preparation records
the response filename separately without comparing it to the local name. This
also repairs retries of older failed tasks with no recorded remote filename.
Later preparations compare the recorded remote name, size and digest; the local
output path stays fixed.

Only new tasks allocate collision suffixes: `photo.png`, `photo(1).png`, and so
on. Both filesystem entries and other task records reserve names. A foreign
`.aria2` file also reserves its corresponding payload name, including dangling
symlinks. A not-yet-started task can choose another name if a collision appears
while it is queued. Exhausting the bounded name search produces an error.

Each reservation includes the payload and its `.aria2` control file before
either exists. For example, `file.bin` and `file.bin.aria2` cannot be reserved by
different tasks at the same location. Relative and absolute directory spellings
share the same reservation. If older records overlap, recovery and cleanup fail
without deleting either task's data.

## Retry behavior

Retry and Retry all execute immediately, without an additional confirmation.
The manager still validates output ownership and the payload/control-file pair
before any required clean restart. Removing an unfinished task requires a
separate native confirmation window in the desktop app.

| Situation | Behavior |
| --- | --- |
| Failed HTTP task with usable payload and `.aria2` map | Resume at the same path; keep downloaded pieces. |
| Stable engine: owned payload without `.aria2`, including a file already at its expected size | Remove only that task's incomplete payload and start again at the same path. Sparse/preallocated file length cannot prove completeness. |
| NEXT 2.8.2-2.x: owned payload without `.aria2` | Preserve it for the engine's native checkpoint validation. A same-URL failed retry retains its GID. |
| NEXT 3: paused or process-interrupted HTTP task | Preserve GID and output; the engine loads its native checkpoint. `continue=false` forbids unsafe file-length prefix adoption without disabling that checkpoint. |
| NEXT 3: failed HTTP retry | Retire the stopped result and use a new GID; let the engine truncate the owned output on explicit retry. NEXT 3.0.0 has no HTTP retry RPC and result removal deletes its checkpoint. Do not copy or edit engine state to simulate this missing capability. |
| NEXT rejects an existing output without matching native state | Leave the bytes intact and report that Retry will restart this file from zero. |
| NEXT resolver request renews its source URL | Reuse the task and output, validate remote metadata, then start from zero under a new GID. |
| Orphaned `.aria2` for an owned task with no payload | Remove the unusable map and start at the same path. |
| Invalid HTTP range or incompatible piece length | Persist a clean restart, then remove the owned payload/map before resubmission. |
| Engine rejects a demonstrably corrupt HTTP map | Report damaged resume state; Retry starts the same file from zero. |
| Add the same failed request again | Reuse its task and normal retry behavior. |
| Add the same completed request again | Check remote modification conditionally. An unchanged response retains the file; replacement downloads start from zero. |
| A completed-file refresh is interrupted | Its next retry follows partial-download rules, including after application restart. |
| Resolver metadata no longer matches a recorded name, size, or digest | Fail before cleaning or resuming old data. Correct the source request before retrying. |
| Engine result cannot be retired | Keep the previous GID and partial files; do not start another writer. |
| Directory, symlink, path mismatch, or another task owns the cleanup target | Fail and preserve the conflicting data. |
| BitTorrent | Preserve native payload layout and engine integrity/resume behavior; HTTP cleanup never deletes a torrent tree. |

Retries are bounded by the configured engine retry settings. TrueDown does not
create an automatic loop of clean restarts. A failed transfer remains actionable
until the user retries it. Pausing and closing the application retain resumable
files; a task is complete only when the engine reports successful completion.

Incomplete HTTP downloads continue to use their recorded filename alongside
the stable engine's `.aria2` map or NEXT's profile-owned native state. They are not usable completed files merely because they are
visible in the download directory. Do not rename or replace either file while
the task is running.

## Persistence and failure boundaries

SQLite record schema 7 added `transfer_state` and `previous_gid`; schema 8 adds
the durable browser import inbox without changing transfer fields. The transfer
states are `pending`, `resume`, `restart`, and `recheck`. New output ownership is
committed before engine submission, and a failed database write does not publish
a replacement filename or start the engine. Clean-restart intent survives queue
waits and process restarts. The old GID is retained until its result can be
removed; subsequent retries cannot forget a still-running writer. Queued work
also carries its expected GID so older work cannot apply stale recheck intent.
When a native HTTP retry reuses its GID, terminal polls are ignored until the
previous result has been retired; revision checks reject polls from before
resubmission. TrueDown's task database restores the original GID and URL on
engine restart, while the profile's native state directory holds the ranges.

Task deletion first stops the engine writer and waits for its terminal state.
HTTP cancellation uses the same payload/control-file ownership checks as retry;
overlapping legacy records keep both files and the task record for diagnosis.
Reservations retain all overlapping owners after restart and when one record is
removed or assigned a different output. Cleanup traverses retained directory
handles and rejects parent symlinks/junctions and directory replacement during
inspection. Windows automatic cleanup requires a local drive directory. A
rejected cleanup preserves its record for diagnosis instead of following an alias.
The final regular-file identity check and unlink are not an atomic operation;
external programs must not replace download entries during cancellation or retry.
Removing a BitTorrent task stops and retires its engine task but preserves both
single-file payloads and multi-file trees. Invalid stored request identities fail
cleanup without deleting files.
Native result/state retirement uses engine RPCs; failures preserve the manager
record for another attempt. Engine-native state directories are never walked
or edited by the manager. The engine does not unlink ordinary HTTP output files,
so confirmed unfinished-file removal still uses TrueDown's bounded ownership
checks after the writer stops. Module artifacts and updater stages have separate
TrueDown-owned lifecycles. Completed user outputs remain untouched.

Existing records retain their stored output path and migrate to resume state.
HTTP recovery checks direct child paths and validates the entire payload/control
pair before deleting either entry. Resolver preparation finishes and verifies
metadata before cleanup. Actual file deletion can still fail, for example if
another process locks the file; the task remains failed and can be retried after
the cause is resolved.

The engine sometimes returns only a generic error for a damaged `.aria2` file.
For stopped HTTP tasks, TrueDown checks the known control layout with fixed-size
reads, seeks over bitmaps, and at most 4,096 partial-piece records. I/O errors and
unrecognized future layouts are left for engine diagnosis. This is a structural
check, not a content hash. End-to-end integrity still depends on checksums or
stable remote metadata supplied by the server.

The underlying resume and overwrite options are described in the
[official aria2 manual](https://aria2.github.io/manual/en/html/aria2c.html).
TrueDown reserves those options so custom arguments cannot silently enable
automatic renaming, discard piece maps, or overwrite another output.

## Existing numbered leftovers

Cancellation retires both the current GID and any retained previous retry GID.
It waits for both generations' writers before removing partial files, even if
the new GID was never submitted or the task restarted in an error state. A
completed engine generation preserves the output. Stop and retirement failures
keep the durable task record so cancellation can be repeated safely.
Complete/error results are retired last, preserving their evidence when another
generation cannot be retired. Missing or failed results alone cannot authorize
file deletion. For stable HTTP tasks with persisted resume or restart ownership,
explicit cancellation can also use an incomplete piece bitmap from a validated
`.aria2` map, including while a retry is still queued. Check the known total
length and file identities first. Preserve files when the evidence is missing,
inconsistent or complete. This fallback does not apply to native checkpoints,
torrents, media tasks or module artifacts.

Before destructive HTTP cleanup, physical directory and file identities are
compared with other task outputs as well as lexical reservations. This protects
Windows short-path aliases and existing hard links. If another existing output
directory cannot be inspected, cleanup keeps the task and reports the problem.
The ownership check and deletion retain the same directory handle.

Retry repairs only the output recorded for that task. Old sibling files such as
`photo(1).png` and `photo(2).png` may belong to different downloads, contain useful
partial data, or be complete files. TrueDown never deletes them by a naming
pattern. Verify the task's recorded path and a successful replacement before
manually removing an old leftover. Files detached from all task records cannot
be safely assigned to a task by their names alone.
