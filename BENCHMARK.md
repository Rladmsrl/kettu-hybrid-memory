# Local keyword benchmark

Run `npm run bench` on Node 24 or later. Recorded for 0.2.1 with session ranking enabled locally with Node 26.11.0. Each dataset uses a new process and temporary disk database. Every document matches the Chinese query. The first search requests 50 entries after the database is reopened. The context call follows that search. Twenty subsequent samples per operation provide median and nearest-rank p95. RSS includes setup. Times are milliseconds.

| Entries | Search first | Search median | Search p95 | Context first | Context median | Context p95 | Peak RSS |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 3.52 | 2.63 | 2.93 | 0.71 | 0.36 | 0.46 | 76 MiB |
| 10,000 | 24.66 | 22.47 | 23.85 | 3.01 | 2.37 | 2.61 | 138 MiB |

The OS file cache is not flushed. Results cover the in-process service with embeddings disabled. Provider latency, network, QuickJS and multi-client contention are outside this measurement. Exact substring and vector ranking scan the active scope and can block other requests during large searches.
