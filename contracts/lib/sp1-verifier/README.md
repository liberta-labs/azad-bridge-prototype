# SP1's verifier contract

The contract that checks an SP1 Groth16 proof on Ethereum. The judge's tests in
`test/integration/Sp1JudgesTest.t.sol` deploy it, and run `Sp1MismatchJudge` against it with a
proof SP1's prover made. `script/DeployStage2.s.sol` deploys a copy of it for the judge wherever
the settings ask for SP1's judge (`sp1Judge` in `script/HelperConfigStage2.s.sol`), which they do
on Sepolia and Hoodi. The contract has no owner and nothing in it can be changed, so the judge relies on no
key that someone else holds.

The first two files are SP1's own. SP1 is licensed under MIT or Apache 2.0.

| File | What it is | Where it comes from |
|---|---|---|
| `v6.1.0/SP1VerifierGroth16.sol` | SP1's verifier: it reads a proof's bytes, works out the five public inputs and calls the Groth16 check | The Groth16 circuit files SP1 6.10.0's prover fetches before its first Groth16 proof, in `~/.sp1/circuits/groth16/v6.1.0/`. Copied unchanged. |
| `v6.1.0/Groth16Verifier.sol` | The Groth16 check for SP1's verifying key, as gnark writes one | The same folder. One line is changed: SP1's file names the compiler version `0.8.20` alone, and this copy reads `^0.8.20`, so the project's compiler builds it. |
| `ISP1Verifier.sol` | The two interfaces the first file imports by this name | This project's own. |

`v6.1.0` is the version of SP1's Groth16 circuit, which its releases from 6.1.0 on share. The
contract checks proofs against the verifying key whose SHA-256 is its `VERIFIER_HASH`, and that key
is `sp1-v6.10-groth16-vk.bin` among the fixtures of `rust/sp1-proof-check`, the key a circuit is
built for.

SHA-256 of SP1's two files as fetched, with LF line endings:

```
48e1db5baca3b102242ebd88280b3689a088076688146cd0d98876f5dacb76d0  SP1VerifierGroth16.sol
d5e777120d9f675aefcc8c0c8786d4043acb8e063646e60818564b44fb2ec457  Groth16Verifier.sol
```
