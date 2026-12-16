# Local keyword benchmark

Run `npm run bench` on Node 24 or later. Recorded locally with Node 26.11.0. Each dataset uses a new process and temporary disk database. Every document matches the Chinese query. The first search requests 50 entries after the database is reopened. The context call follows that search. Twenty subsequent samples per operation provide median and nearest-rank p95. RSS includes setup. Times are milliseconds.

| Entries | Search first | Search median | Search p95 | Context first | Context median | Context p95 | Peak RSS |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 24.37 | 19.64 | 21.64 | 2.27 | 1.43 | 1.99 | 73 MiB |
| 10,000 | 193.95 | 182.15 | 191.20 | 3.62 | 2.41 | 2.67 | 128 MiB |

The OS file cache is not flushed. Results cover the in-process service with embeddings disabled. Provider latency, network, QuickJS and multi-client contention are outside this measurement. Exact substring and vector ranking scan the active scope and can block other requests during large searches.
