# C2SP Ed25519 edge-case vectors

`ed25519vectors.json` and `LICENSE` are copied unchanged from
[C2SP/CCTV](https://github.com/C2SP/CCTV) at commit
`b88c4b206254ac543df240097e0f1fcc6a664821`, path `ed25519/`. They are under
the BSD 3-Clause licence in `LICENSE`.

`ed25519vectors.json` is stored as `ed25519vectors.json.part1` to `part4`,
split on line boundaries so each committed file stays under the repo's size
limit. Concatenated in order, the parts are the upstream file byte for byte;
both runners join them and check the SHA-256 below before parsing.

| File | SHA-256 |
| --- | --- |
| `ed25519vectors.json` | `b38e84caf3e7e89170ff520292dbeae421b0a794c27408ce5ce973018fe3d7f9` |
| `LICENSE` | `9fe727c21f00a770a683a4c8491bf24203ec839628bad09b026258c5afc17076` |

Each vector is a public key, a signature and a UTF-8 message, with flags
naming the edge cases it hits. seam/v1 verifies with the strict rule in
`docs/SEAM.md`: canonical encodings, no small-order `A` or `R`, and the
cofactorless equation. Under that rule a vector verifies exactly when its
flags are a subset of `low_order_component_A` and `low_order_component_R`
(points with a small-order component that are not themselves small order).
Both fixture runners check every vector against that rule.
