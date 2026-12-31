# Third-party notices

This repository holds some code and data that others wrote. This file lists each piece, where it comes from, and its license. The project's own code is Copyright (C) 2026 Liberta Labs, licensed under AGPL-3.0-or-later ([LICENSE](LICENSE)). The pieces below keep their own licenses.

| Source | License | What is here |
|---|---|---|
| [SP1](#sp1) | MIT | Two verifier contracts, two verifying keys and a sample proof |
| [Argo](#argo) | MIT | Code quoted in a patch and in tests |
| [BIP-327](#bip-327) | BSD-3-Clause | Test vectors |
| [BIP-340](#bip-340) | BSD-2-Clause | Test vectors |
| [Celestia](#celestia) | Apache-2.0 | Merkle tree contracts, and code that follows Celestia's libraries |

## SP1

From Succinct Labs, <https://github.com/succinctlabs/sp1>. SP1 is offered under MIT or Apache-2.0, and is used here under MIT.

- `contracts/lib/sp1-verifier/v6.1.0/SP1VerifierGroth16.sol`, unchanged.
- `contracts/lib/sp1-verifier/v6.1.0/Groth16Verifier.sol`, which names Remco Bloemen as its author. One line is changed: the compiler version is `^0.8.20` in place of `0.8.20`.
- `rust/sp1-proof-check/fixtures/sp1-v6.0-groth16-vk.bin` and `sp1-v6.10-groth16-vk.bin`, unchanged, from the `sp1-verifier` crate.

`contracts/lib/sp1-verifier/ISP1Verifier.sol` is the project's own file. It declares the same functions as SP1's interface file.

```text
The MIT License (MIT)

Copyright (c) 2023 Succinct Labs

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

One more file comes from <https://github.com/succinctlabs/sp1-project-template>, at commit `d1b0924`: `rust/sp1-proof-check/fixtures/sp1-v6.0-groth16-fixture.json`, unchanged. Its license is the same text with another year:

```text
The MIT License (MIT)

Copyright (c) 2024 Succinct Labs

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## Argo

From <https://github.com/idealgroup/argo>, at commit `ea0a384ff56051b42971d35cd7ea3a8148865133`, the head of its pull request 1.

- `rust/argo/decoder-fix.patch` changes Argo's code and quotes the lines around the change.
- `rust/argo/review/audit_checks.rs`, `edge_cases.rs`, `golden.rs` and `review_checks.rs` are tests written for Argo's crate. Some of them share a few lines with it.

Argo itself is not in this repository. `rust/scripts/fetch-argo.sh` fetches it, with its license, at build time.

```text
MIT License

Copyright (c) 2026 {  ideal  }

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## BIP-327

"MuSig2 for BIP340-compatible Multi-Signatures", by Jonas Nick, Tim Ruffing and Elliott Jin. From <https://github.com/bitcoin/bips/tree/master/bip-0327/vectors>.

- The eight files in `test/vectors/bip327/`, unchanged.

The BIP states its license as the 3-clause BSD license and gives no copyright line of its own. The copyright is its authors'.

```text
Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## BIP-340

"Schnorr Signatures for secp256k1", by Pieter Wuille, Jonas Nick and Tim Ruffing. From <https://github.com/bitcoin/bips/blob/master/bip-0340/test-vectors.csv>.

- `test/vectors/bip340/test-vectors.csv`, unchanged.

The BIP states its license as the 2-clause BSD license and gives no copyright line of its own. The copyright is its authors'.

```text
Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## Celestia

The full text of the Apache License 2.0 is in [contracts/lib/blobstream-contracts/LICENSE](contracts/lib/blobstream-contracts/LICENSE).

- `contracts/lib/blobstream-contracts/src/`, unchanged, from <https://github.com/celestiaorg/blobstream-contracts> at commit `60e0c0a949b52aacd7b84b82cedb6d706f1e2584`.

These files are the project's own, and follow the libraries below:

- `rust/celestia/src/lib.rs` and `contracts/src/libraries/CelestiaLib.sol` follow go-square and nmt.
- `test/vectors/celestia/go/main.go` follows celestia-app in how it feeds rows and columns to nmt, and CometBFT in its RFC 6962 Merkle tree.

| Library | Its notice |
|---|---|
| [go-square](https://github.com/celestiaorg/go-square) | Copyright 2024 Strange Loop Labs AG |
| [nmt](https://github.com/celestiaorg/nmt) | Copyright 2020 and onwards Strange Loop Labs AG |
| [celestia-app](https://github.com/celestiaorg/celestia-app) | Copyright 2021 Strange Loop Labs AG |
| [CometBFT](https://github.com/cometbft/cometbft) | Developed by Cosmos Labs, under the Apache License 2.0 |

## Fetched, and not in this repository

forge-std and OpenZeppelin Contracts are git submodules, each with its license in its own folder. The npm, Cargo, Go and Noir dependencies are fetched by their package managers, under their own licenses.
