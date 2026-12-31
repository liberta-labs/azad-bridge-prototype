# Fixtures

Groth16 proofs this project made with SP1 6.10.0's GPU prover on an RTX 4090, each by a job of
`prove` (`script/src/bin/prove.rs`). A file is as `prove` wrote it: the key of the program that
ran, the public values it committed, the proof, and the seconds making it took. The programs proven
are the files `keys` wrote on the machine that built them. The GPU machine built none.

The claim proofs are here. The rebuild's is with the contract tests' fixtures, because the contract
tests read no other folder.

| File | What it is | The job that made it |
|---|---|---|
| `claim-proofs.json` | Two proofs of the claim program, one for each circuit the step 5 regtest run posts a proof to. STUB: the claim program commits the circuit ID it is given and checks nothing. | `claim`, with the two IDs `npm run stage2:claim-ids` prints |
| `contracts/test/fixtures/sp1-rebuild.json` | A proof of one circuit's rebuild from its seed | `rebuild`, with the statement below |

Every proof starts with `4388a21c`, the first four bytes of the SHA-256 of SP1's Groth16 verifying
key from its 6.1.0 release on, and carries a nonce of zero.

A proof carries the key of the program it was made of, and its users take the key from the file:
the regtest run builds its circuits for the claim proofs' key, and the contract tests deploy each
judge with its proof's key. So a file stays usable when its program changes, and these two keys are
not the ones the deploy settings pin. `CLAIM_PROOFS` names another file for the regtest run to read. The claim proofs are
for two circuit IDs, which come from the regtest run's stand-in places. When a place changes, the
run names the ID it has no proof for, and the proofs are made again.

## The rebuild's statement

The claim program's key from `claim-proofs.json`, a circuit ID of 32 bytes `1d`, a seed of 32 bytes
`5e`, an operator key of 32 bytes `33`, and an operator address of 20 bytes `44`. The circuit
program's `rebuilt` command gives the same public values with no prover.

## Making them again

On a machine with an NVIDIA GPU, from `rust/circuit-check`, with the folder `keys` wrote:

```
CIRCUIT_CHECK_NO_PROGRAMS=1 cargo build --release --locked --features cuda,native-gnark --bin prove
target/release/prove cuda <programs folder> claim claim-proofs.json <id> <id>
target/release/prove cuda <programs folder> rebuild sp1-rebuild.json <claim key> <id> <seed> <operator key> <operator>
```
