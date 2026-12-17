# Local keyword benchmark

Run `npm run bench` on Node 24 or later. Recorded for 0.2.2 with session ranking enabled on macOS (arm64, Node 26.11.0). Each dataset uses a new process and temporary disk database. Every document matches the Chinese query. The first search requests 50 entries after the database is reopened. The context call follows that search. Twenty subsequent samples per operation provide median and nearest-rank p95. RSS includes setup. Times are milliseconds.

| Entries | Search first | Search median | Search p95 | Context first | Context median | Context p95 | Peak RSS |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 3.55 | 2.79 | 2.93 | 1.15 | 0.73 | 0.79 | 78 MiB |
| 10,000 | 30.71 | 26.04 | 40.48 | 6.64 | 5.96 | 6.73 | 177 MiB |

The OS file cache is not flushed. Results cover the in-process service with embeddings disabled. Provider latency, network, QuickJS and multi-client contention are outside this measurement. Exact substring and vector ranking scan the active scope and can block other requests during large searches.
