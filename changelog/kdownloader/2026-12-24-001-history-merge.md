# KDownloader 3.9.0

- File imports and Gist downloads keep existing history and add missing posts. Local records win on conflicts, including downloads made while the import is being prepared.
- The popup reports how many records were added or skipped. Empty files and repeated imports leave the history unchanged.
- Ordered backups use batched staging and key lookups. Paged exports read bounded groups of records while retaining snapshot checks.

## Verification

- Checked empty files, duplicate records, concurrent downloads, out-of-order chunks, retries and explicit clearing.
- In headless Chromium, merging two 50,000-record backups with a 25,000-record overlap retained all 75,000 unique records. A subsequent 100-record import brought the total to 75,100.
