# npm setup fixture measurement

Measured on 2026-12-30, Windows x64, Node v24.19.0, with
`node packaging/npm/test/measure-setup.js`. The deterministic fixture has 37 files,
2,100,751 expanded bytes and a 2,106,991-byte ZIP. Download is a local fake write;
warm launch uses an inert child stub. No release download, provider, backend or
installed state is used. These numbers do not predict production bundle timings.

| Cold preparation stage | Milliseconds |
| --- | ---: |
| Fake download/write | 2.45 |
| Archive boundary SHA/size verification | 5.01 |
| Header preflight and native extraction | 50.65 |
| Staging payload validation | 30.36 |
| Cache publication | 3.43 |
| Published entry validation | 2.83 |
| Total, including cache setup and staging cleanup | 107.04 |

Five warm offline checks (`setup --check`) took 29.72, 28.96, 26.82, 28.25 and
31.21 ms (median 28.96 ms). Five warm launches with the inert child took 7.87,
7.18, 8.36, 8.10 and 7.25 ms (median 7.87 ms).

An install hashes every pinned file, walks the complete inventory and validates
identity and link boundaries once, in staging, so a bad extraction is never
published. After publication, and on every later launch, the launcher hashes the
pinned `SHA256SUMS.json` and `portable.json` and the entry executable at its final
path, including one that a concurrent install published. `stackbite setup`,
`setup --check` and a removal repeat the complete validation. Archive hashing at
the extraction boundary also remains in place even if the transport verified the
download. A local completion marker or unchanged timestamps cannot establish
integrity; the tests reject same-size tampering with restored timestamps.
