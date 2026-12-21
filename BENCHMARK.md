# Local keyword benchmark

Run `npm run bench` on Node 24 or later. Recorded for 0.2.2 with session ranking enabled on macOS (arm64, Node 26.11.0). Each dataset uses a new process and temporary disk database. Every document matches the Chinese query. The first search requests 50 entries after the database is reopened. The context call follows that search. Twenty subsequent samples per operation provide median and nearest-rank p95. RSS includes setup. Times are milliseconds.

| Entries | Search first | Search median | Search p95 | Context first | Context median | Context p95 | Peak RSS |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 3.55 | 2.79 | 2.93 | 1.15 | 0.73 | 0.79 | 78 MiB |
| 10,000 | 30.71 | 26.04 | 40.48 | 6.64 | 5.96 | 6.73 | 177 MiB |

The OS file cache is not flushed. Results cover the in-process service with embeddings disabled. Provider latency, network, QuickJS and multi-client contention are outside this measurement. Exact substring and vector ranking scan the active scope and can block other requests during large searches.

## Built-in semantic search (0.2.4)

Same machine and method, 1,000 entries, default model `jina-v2-base-zh` on one CPU thread. Indexing runs in the background after writes and covers every entry once; searches embed the query and fuse it with keyword ranking. RSS includes the loaded model.

| Entries | Index all | Search first | Search median | Search p95 | Peak RSS |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 12.2 s | 10.01 | 9.31 | 9.94 | 476 MiB |

Without the model the same server peaks at about 80 MiB for 1,000 entries. Hosts with less than 1 GiB of memory use `bge-small-zh-v1.5` instead. Retrieval quality notes are in [docs/local-semantic.md](docs/local-semantic.md).

## HK server benchmark (0.2.4)

Linux x86-64, Intel Xeon E5-2673 v4, Node 24.24.0 in a Docker container limited to one CPU and 1 GiB. Each run used a fresh temporary database and the 1,000-entry workload in `scripts/benchmark.mjs`. The keyword run used `检索` and the hybrid run used `中文搜索容器`. Both queries matched all entries. Search times are in milliseconds and include ranking and fetching the first 50 records.

| Search | Index all vectors | Search first | Warm median | Warm p95 | Peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| Keywords | — | 23.44 | 24.29 | 43.60 | 91 MiB |
| Keywords + `jina-v2-base-zh` | 206.1 s | 121.04 | 110.11 | 160.19 | 366 MiB |

The 206.1 seconds cover background indexing of existing entries. Users can search by keyword while the index builds. The [HK retrieval comparison](docs/local-semantic.md#hk-检索对比) measures cloud and local search on separate sets of 20 and 25 entries. Its timings apply only to those small datasets.
