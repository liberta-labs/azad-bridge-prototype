# Fixtures

The first three files are SP1's own, copied unchanged. SP1 is licensed under MIT or Apache 2.0.
The fourth is a proof this project made.

| File | What it is | Where it comes from |
|---|---|---|
| `sp1-v6.0-groth16-vk.bin` | SP1's Groth16 verifying key for its 6.0 releases, in gnark's encoding | `vk-artifacts/groth16_vk.bin` of the `sp1-verifier` crate, version 6.0.2. Versions 6.0.0 and 6.0.1 carry the same file. |
| `sp1-v6.0-groth16-fixture.json` | A Groth16 proof of SP1's Fibonacci example, with its program key and what it committed | `contracts/src/fixtures/groth16-fixture.json` of `succinctlabs/sp1-project-template`, at commit `d1b0924` |
| `sp1-v6.10-groth16-vk.bin` | SP1's Groth16 verifying key from its 6.1.0 release on | `vk-artifacts/groth16_vk.bin` of the `sp1-verifier` crate, version 6.10.0. Version 6.1.0 carries the same file. |
| `own-v6.10-groth16-proof.json` | A Groth16 proof of a small job of `circuit-check`'s costs program, with its program key and what it committed | Made with SP1 6.10.0's GPU prover on an RTX 4090 by the `wrap` job of `circuit-check`'s `prove`, in a run that asked the prover for the nonce in `nonceAskedFor`. The job asks for no nonce now. |

A proof starts with the first four bytes of the SHA-256 of the key it was made with. The sample
proof starts with `0e78f4db`, which is the 6.0 key. The project's own proof starts with
`4388a21c`, which is the later key.

The project's own proof carries a nonce of zero, though the GPU prover was given another. It also
carries the program key it was made under, so it stays valid when the costs program changes: a
proof made again with `prove wrap` comes out under that program's current key.
