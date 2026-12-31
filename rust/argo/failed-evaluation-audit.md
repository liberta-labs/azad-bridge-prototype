# Where a circuit's evaluation can fail, and what closes each case

A challenged operator reveals its proof on Bitcoin as one label for each of 2,032 bits. Anyone
holding the circuit evaluates it on those labels. There are three possible outcomes:

- **Valid.** The circuit gives nothing, and the slow payout pays the operator.
- **Invalid.** The circuit gives up its secret, and the challenger cancels the claim.
- **Failed.** The evaluation gives neither. No secret comes out, so the claim cannot be
  cancelled, and Bitcoin cannot tell it from a valid proof.

This document maps every path that ends in **failed**, for the code as it is built, and says what
closes each one. A **wrong secret** would be as bad as none, since the cancel opens only for the
committed one, so that is covered too. It extends the review of the pinned Argo code
(`rust/argo/argo-pr1-review.md`), whose "Never jams" table covers the library's own errors. Here the
whole path is followed: from the proof transaction on Bitcoin, through our `circuit` program,
into Argo's evaluator.

## The question

- **The circuit is built honestly.** It is a kept copy, which the circuit check could not open.
  A dishonestly built copy can fail on purpose, and that is what the circuit check is for. It
  opens two in three, and each bad copy risks the operator's whole circuit bond (SPEC.md section
  8, settled).
- **The operator chooses the proof.** It may reveal any 2,032-bit string, well formed or not. As
  the builder, it knows every label, every mask and the seed.
- **The question is whether any such string makes the honestly built circuit fail.**

Two things that also leave a false claim uncancelled are out of scope here:

- A dishonestly built copy, as above.
- Tables that nobody can download any more. That is the circuit availability design (SPEC.md
  section 8, settled).

## Summary

No path was found by which a proof alone makes an honestly built circuit fail or give up a wrong
secret. Every path is ruled out in one of three ways:

1. **By construction.** Bitcoin's scripts, our program, and most of Argo's errors.
2. **By computation on public constants.** No pairing the evaluator computes can report a
   degenerate value, and one input can make at most one replica of the subgroup check ambiguous.
   The computations are in `rust/argo/review/audit_checks.rs`.
3. **Under the discrete-logarithm assumption.** A second lost replica in the final check. This is
   an argument and not a proof, and the proof system's own soundness rests on assumptions of the
   same kind.

One more point rests on reading and testing and not on proof: that evaluation never crashes (P4).

| # | Where | What could fail | Status | What keeps it closed |
|---|---|---|---|---|
| B1 | Bitcoin | A revealed item that is not a label | Closed by construction | Done |
| B2 | Bitcoin | Too many or too few items | Closed by construction | Done |
| B3 | Bitcoin | A wrong key to the tables | Closed by construction | Done |
| P1 | Our program | Tables other than the committed ones | Closed by construction | Done |
| P2 | Our program | Wrong counts of bits or labels | Closed by B1 and B2 | Done |
| P3 | Our program | Tables that do not read back | Closed by P1 and pinned code | Done |
| P4 | Our program | A crash | No reachable panic found, and it runs as its own process | T1, which CI runs. A fuzz target over random proofs is not built (recommendation 3) |
| C1 | Argo | `MalformedTable` and the other shape errors | Closed by construction | Done |
| C2 | Argo | `DecryptionError` | Closed by construction | Done |
| C3 | Argo | `InvalidMacPoint` | Closed by construction | Done |
| C4 | Argo | `DoublingInput` | Turned into a reveal | Done |
| C5 | Argo | `DecodingError` in the subgroup check | Closed by computation, with the decoder fix | The computation, which CI runs (recommendation 1) |
| C6 | Argo | `DegeneratePairing` on a wrong-sign candidate | Closed by computation | The computation, which CI runs (recommendation 1) |
| C7 | Argo | `DegeneratePairing` on the proof's own points | Closed by construction and computation | The computation, which CI runs (recommendation 1) |
| C8 | Argo | `DecodingError` in the final check | Closed under discrete log, with the decoder fix | T5, which CI runs (recommendation 2) |

The decoder fix is the one change applied to the pinned Argo code
(`rust/argo/decoder-fix.patch`, applied by `rust/scripts/fetch-argo.sh`). It counts
matches that agree on one value as one match. Without it, the operator could always force one lost
replica for free (review finding 1).

How this was done:

- The evaluation path was read end to end, twice and independently, in the pinned and patched
  source at `ea0a384`, together with our `rust/circuit` program, the witness reader in
  `src/stage2Step3.ts`, and the Miller loop of the pairing library the lock file pins, ark-ec
  0.6.0.
- On 2 December 2026 the review's tests were run again on the patched source. The whole suite
  passed, 85 tests, among them:
  - T1: 11,170 badly formed and builder-only proofs against five honestly built circuits, with
    no failure, no panic and no wrong value;
  - T5: one replica lost and then a second, in the final check and in the subgroup check, each
    giving up the secret;
  - T3: the subgroup check's offsets, on each prime component of the cofactor group.
- Two new computations, `audit_no_pairing_is_degenerate` and
  `audit_subgroup_check_drops_at_most_one_replica`, were written for this document and pass.
  They are in `rust/argo/review/audit_checks.rs`.
- `rust/scripts/test-argo-review.sh` runs the computations and the review's tests. It fetches
  its own copy of the pinned and patched source, adds the test files to it, and fails if a
  check did not run. `quick` runs the computations, T5 and the instance hashes, and
  `edge-cases` runs T1. CI runs both when the pinned source, the toolchain or a test file
  changes (`.github/workflows/argo-review.yml`).

## 1. Bitcoin: what reaches the evaluator

The proof transaction spends the claim's three proof coins. Each coin can only be spent by its
reveal script, which the circuit's entry fixes and the committee signs over.

- **B1. Only real labels.** For each bit, the script hashes one item and checks that the hash is
  one of that bit's two label hashes (`rust/circuit/src/scripts.rs`, `reveal_scripts`). An item
  that is not one of the circuit's labels makes the transaction invalid; the regtest run of step
  3 shows the node refusing one. A bit's two labels always differ, so the label that matched
  fixes the bit. That is how the challenger reads the bits back (`src/stage2Step3.ts`,
  `readRevealed`).
- **B2. Exactly one item per bit.** Each script takes one item for each of its bits. Tapscript
  requires exactly one item left on the stack at the end (BIP-342), so there is no room for extra
  items. The operator's signature comes last, so nobody else can reuse its labels.
- **B3. The right key to the tables.** The first coin's script checks the SHA-256 of the tables'
  key against the hash the entry commits to, before its bits. A wrong key would leave the tables
  unreadable, which would be a failure, and Bitcoin refuses it.

Labels revealed in any transaction other than the proof transaction do not help a false claim.
Only the proof transaction makes the proof connector the slow payout spends, and the portal takes
any other spend of a proof coin as the end of the claim (`ChallengePortal._checkEnd`).

## 2. Our program: `circuit evaluate`

The challenger runs `rust/circuit` as a separate program (`src/circuitProgram.ts` uses `execFile`).
It returns `valid`, `invalid` with the secret, or `failed` with a reason (`rust/circuit/src/lib.rs`,
`evaluate`).

- **P1. The committed tables.** The program checks the tables file against the tables hash of the
  circuit's entry before it decrypts it (`rust/circuit/src/main.rs`). Tables other than the
  committed ones are refused as an error, never evaluated.
- **P2. Counts.** The bit and label counts must be 2,032. B1 and B2 guarantee it.
- **P3. Tables that read back.** Decrypted tables must deserialize as exactly one table of
  Argo's shape. Honest tables do: serialization is deterministic across machines (review T2),
  the bytes are the committed ones (P1), and the key is the committed one (B3). This also needs
  the same pinned Argo code on both sides, which the build pins: the commit, the patch, and the
  lock file a test checks.
- **P4. Crashes.** Argo's release profile aborts on a panic (`panic = 'abort'`). Running the
  evaluation as its own process keeps a crash from taking the challenger down. A crash still
  gives no secret, though. Both reads found no reachable panic in evaluation (decode is guarded
  by its callers, and every slice is sized by a checked length), and T1 ran its 11,170 cases
  without one. That is reading and testing, not a proof.

## 3. Argo's evaluator: `Table::evaluate_bits`

The steps, in the order the evaluator runs them (`src/garble/groth16_verifier/mod.rs:660-793` in
the pinned code):

1. **Shape check (C1).** A table that does not have the shape garbling produces returns
   `MalformedTable` (line 666). The same goes for `MissingYTablesError`, `MissingGID`,
   `MissingDST` and `DigitMacReconstructionError`. An honest table has the fixed shape. `Nonce`
   errors cannot happen either, since evaluation walks the same fixed tree garbling did.
2. **Coordinates (C2).** The range checks and the on-curve checks of A, B and C (line 674). A
   coordinate at or above its modulus, or a point off its curve, gives up the secret. Errors
   here can only be `DecryptionError`. The labels are the honest encoding of the bits (B1), so
   the bit adaptor's ciphertexts decrypt. After this step A and C are points of G1 other than the
   identity, and B is a point of the twisted curve.
3. **Conversions of A, B and C (C3, C4)** (lines 688, 696, 711).
   - `DoublingInput`, a point that equals a replica's doubling input, is turned into a reveal of
     the secret. The ciphertext it opens was made under the labels of exactly that point.
   - `InvalidMacPoint` cannot happen: the points are on their curves by now, so their MAC points
     are too.
   - `DecryptionError` cannot happen: a doubling ciphertext is opened only at the replica its
     input was made for.
4. **Subgroup check of B (C5)** (line 705). B in G2 passes, by the pairing library's own exact
   test. Any other B gives up the secret, or returns `DecodingError` when two replicas are left
   unrecovered.
   - A replica is dropped when the wrong sign of B's MAC also decodes, to another multiplier than
     the right one. With the decoder fix, a wrong sign that decodes to the same multiplier is no
     longer a drop.
   - A single dropped replica is repaired by the checksum.
   - Two dropped at once are ruled out by the fixed offsets 3^i·R. The review computed this on
     every prime component of the cofactor group (T3). `audit_checks.rs` computes it again
     another way: for every two sums of multipliers and every distance between two replicas, the
     relation two drops would need does not hold.
   - The repository's own check of it, `test_generator` (`src/garble/bilinear/pairing.rs:144`),
     is marked `#[allow(unused)]` and never runs.
5. **The pairing of the proof's own points (C7)** (line 732). By now A and C are in G1 and B is
   in G2, the points a pairing is defined on. The same holds for C's MAC points paired with H1
   (line 765), and so for their inverses (line 772). A MAC point that is the identity pairs to
   one. `audit_checks.rs` checks the three facts about the curve's numbers this rests on, as in
   step 6.
6. **Pairing A with each sign of B's MAC (C6)** (line 755).
   - B is converted without its y-coordinate, so its MAC is known only up to sign. The evaluator
     pairs A with both candidates.
   - The right-sign candidate is in G2. The wrong-sign candidate is a point of G2 plus the fixed
     cofactor point −2·3^i·R of its replica, because every B mask carries the offset 3^i·R.
   - Each pairing ends in `?`. If the wrong-sign one ever reported an error, the whole
     evaluation would fail, although the right sign would have given the secret.
   - A pairing reports an error only when the Miller loop's output is zero, which takes a line
     that is zero at A. A point of G1 other than the identity has nonzero coordinates: y = 0
     would be a point of order 2 in a group of odd order, and x = 0 needs 3 to be a square in the
     base field, which it is not. For such a point, in ark-ec 0.6.0, a line is zero only when a
     step of the loop adds a point to itself, or runs on after a step reached the identity. For a
     G2 argument Q, with ψ the Frobenius map the loop's last steps use, that takes one of:
     - nQ is the identity for some n from 1 to 6x + 3, the loop's count plus one;
     - [6x + 2]Q = ψ(Q);
     - [6x + 2]Q + ψ(Q) + ψ²(Q) is the identity.
   - None can hold for a wrong-sign candidate, whatever its G2 part, because each would have to
     hold on its cofactor part too. That part has an order with a 177-bit prime factor, far
     above 6x + 3, and `audit_checks.rs` computes that neither relation holds on it, for each of
     the 47 replicas.
   - The same file checks it directly as well: 141 wrong-sign candidates, with and without a G2
     part, have 12,267 lines that are each nonzero at every point of G1, and pair without error.
   - So no A and no B make this pairing fail. This holds for the Miller loop of the pinned
     pairing library; a change of that library needs the computation again, which is why CI
     runs it.
7. **The final check (C8)** (line 791). It recovers the circuit's 47 multipliers one replica at a
   time, trying the four sign combinations of B and C. It returns `DecodingError` when two
   replicas are left unrecovered.
   - With the decoder fix, the free loss from cancelling C's MAC at one replica is gone, so the
     checksum's one repair is real margin.
   - A loss needs a wrong sign to decode to another multiplier than the right one. For a wrong
     sign of C, that is an equation between the proof's pairing value and e(G, H1). An operator
     that builds its points from the generators can turn any solution into a valid proof, so
     without a valid proof it cannot find one unless it can compute discrete logarithms.
   - A wrong sign of B gives a value that is not a pairing of anything the operator controls. It
     would have to land in a set of 6 out of about 2^254, and steering it there through C again
     takes a discrete logarithm.
   - So no proof is known to cause even one loss, and two are needed. This is the review's
     argument, checked again here. It is an argument under the discrete-logarithm assumption,
     the same kind soundness rests on, and not a proof.
8. **Valid.** `Ok(None)` comes only from `src/garble/conditional_reveal.rs:265`. It needs the
   pairing value to be one and every multiplier to decode as the identity, after the range,
   curve and subgroup checks have all passed. So it means a valid proof and nothing else, and a
   valid proof always ends there.

### Never a wrong secret

The secret comes out as a fixed value less a hash of the recovered multipliers, so one wrong
multiplier would give a wrong secret. That cannot happen for an honest table:

- The right sign always decodes to the right multiplier. A replica is therefore recovered
  correctly or dropped, never recovered wrongly, and a dropped one is rebuilt from the checksum.
- Decoding looks a value up among the seven a multiplier can give. In the subgroup check those
  seven are different points, because neither 2 nor 3 divides the cofactor group's order, which
  `audit_checks.rs` checks. In the final check they are seven different powers of a pairing value
  of prime order.

## Recommendations, most valuable first

1. **Run the computations in CI (C5, C6, C7). Done.**
   - `audit_checks.rs` takes a quarter of a second once the code is built.
   - The guarantees hold today. CI keeps a change of the pairing library, the offsets or the
     generator from silently breaking them.
2. **Keep the final check's margin tested (C8). Done.**
   - CI runs the review's T5 checks. They lose one replica and then a second, and show the
     fixed decoder still gives the secret where the old one failed.
3. **Put the review's T1 edge-case suite into CI, and add a fuzz target. T1 is done, the fuzz
   target is not.**
   - T1 is 11,170 badly formed and builder-only proofs against honestly built circuits, with no
     failure allowed. It takes about twenty minutes on 16 threads. A hosted CI machine has two
     processors, so CI shares the cases between four jobs to keep each one short.
   - A fuzz target over random 2,032-bit strings, with the builder's knowledge, would cover P4
     and guard every "closed by construction" line against a later change. It is not built, and
     it would add a test library, which is not decided.

   The three run from `.github/workflows/argo-review.yml`, when the pinned source, the toolchain
   or a test file changes, and by hand. Argo's own tests and the tests of the crates under
   `rust/` are not in CI.
4. **Keep treating `failed` as an alarm, and a wrong secret too.**
   - The challenger client (build step 6) must never read `failed` as `valid`.
   - It should check the secret against the entry's cancel hash before it builds a cancel, and
     on either alarm check its copy of the tables against the committed hash, then report.
   - Proving a failure on L1 after the fact is not built (SPEC.md section 9). It would forfeit
     the bond of an operator whose bad copy escaped the draw, but would not recover the deposit.
5. **Optional: make an error on one candidate count as no match.**
   - This is review finding 2's fix: an error while pairing one sign of B's MAC would count as
     "no match" for that sign, and not fail the evaluation.
   - Step 6 shows that error cannot happen, so the change is not needed. It would be a second
     guard that does not depend on the pairing library's version.

Every path to **failed** or to a wrong secret, for an honestly built circuit, is ruled out by
construction, by computation, or under the discrete-logarithm assumption. Recommendations 1 to 3
keep it that way as the code changes.
