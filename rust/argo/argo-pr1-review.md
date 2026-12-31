# Review of Argo pull request 1 at `ea0a384`

A review by the project of pull request 1 against github.com/idealgroup/argo, "Fix Groth16 verifier soundness bugs and support any number of public inputs", which stage 2 starts from (`SPEC.md` section 8). It decides whether the testnet build can start on this commit, and what must be fixed or tested first. It is not an audit, and it does not replace the one planned for stage 6.

## Scope and method

- Reviewed: head `ea0a384ff56051b42971d35cd7ea3a8148865133` against main `aa28ba884f9af3d41265774a882d4efd9f4d9b95`. The pull request has 38 commits, and each was read in order, followed by the resulting code as a whole. On 2026-11-28 the pull request was open at this head, with no newer commits, no reviews and no comments.
- Read against the Argo paper (ePrint 2026/2165) and the Argo MAC paper (ePrint 2026/049).
- The review itself was done by reading. Afterwards, four things were run:
  - the pull request's own test suite (T4);
  - the review's checks for findings 1 to 3 (T5);
  - the edge-case test (T1);
  - the cross-machine determinism test (T2). "Confirmed" below means traced through the code. "Plausible" means a risk that reading could not settle. Where a test would settle it, the test is named.
- File and line references are to `ea0a384` unless they say main.

## Summary

- The pull request fixes three real soundness bugs on main, each confirmed in main's code.
- No soundness bug was found at `ea0a384`. No input made an honestly built circuit give up a wrong value. A valid proof gives up the secret only with negligible probability.
- "Never jams" holds for an honestly built circuit, but with no margin.
  - An operator can always use up the decoder's single repair. A test shows that one more lost replica then makes the evaluation fail with no secret (finding 1).
  - Counting matching values once restores the margin. It passed the same test and the pull request's whole suite.
- The other two jam questions are settled. No case of finding 2 turned up in the checks. The subgroup check's one-loss guarantee holds, by computation (finding 3).
- The edge-case test T1 passes: 11,170 badly formed and builder-only proofs against five honestly built circuits, with no failure, panic or wrong value. It passes with and without the fix.
- Byte-for-byte determinism holds across six targets (T2). Twelve instances hash the same on x86_64 Linux and Windows, 32-bit x86, ARM64, RISC-V 64 and big-endian s390x. What remains is to pin the commit, lockfile and toolchain for the bridge build (finding 4).
- The pull request's own 80 tests all pass on x86_64 Linux, golden vectors included (T4).
- Verdict: the testnet build can start on `ea0a384`. Before the testnet relies on a cancel, it needs the small decoder fix and a pinned build (verdict section).

## Findings

They are ranked most severe first. None of them is a soundness bug.

### 1. An operator can always use up the decoder's one repair

- **Category:** jam (no margin left).
- **Status:** confirmed by tracing and by test (T5). The pull request's own test describes the same mechanism (`src/garble/groth16_verifier/e2e_tests.rs:508-510`).
- **Where:**
  - `src/utils/mod.rs:23-31` (`try_unwrap_single`), used at `src/garble/conditional_reveal.rs:244-262` and `src/garble/g2_subgroup_check.rs:101-121`.
  - The identity MAC at `src/garble/field_mac_to_ec_mac.rs:389-392`.
  - The repair at `src/mac/endo.rs:327-349`.
- **What happens:**
  - The final check recovers the circuit's 47 multipliers one replica at a time.
  - B and C are converted without their y-coordinate (`is_full = false`), so each of their MACs is known only up to sign. The evaluator therefore tries all four sign combinations (`src/garble/groth16_verifier/mod.rs:754-788`).
  - A replica counts as recovered only when exactly one combination matches. `try_unwrap_single` treats two matches as no match, even when both give the same multiplier.
  - The 47th replica is a checksum, which can repair exactly one unrecovered replica.
- **Scenario:**
  - The operator built the circuit, so it knows every C mask K_i. It submits a false proof whose C is φ_i⁻¹(−K_i) for one replica i.
  - C's MAC at replica i is then the identity, both signs of C give the same value, and replica i is dropped.
  - The checksum repairs it and the secret still comes out, but the repair is now used up. One more dropped replica would make `decode` return `DecodingError`, and the false claim would give up nothing. That second drop could come from an input this review did not find, a bug, or a later change.
  - The subgroup check has the same weakness. B with φ_i(B) = −K_i makes both of its candidates equal (`src/garble/g2_subgroup_check.rs:96-99`).
- **Why no second drop was found:**
  - In the final check, a wrong sign of C would have to match a candidate at a second replica. That needs a discrete-log relation between the proof's pairing value and e(G, H1), which nobody has without a valid proof.
  - A wrong sign of B would have to land a pairing value in a set of 7 out of about 2^254.
  - In the subgroup check, a second drop is ruled out by the fixed offsets (finding 3).
  - This argument is the reviewer's own and is not in the repository.
- **Fix:** count matches by value, so matches that agree on one multiplier count as one.
  - It can never return a wrong multiplier, because the right combination always matches for an honestly built circuit.
  - It removes the free drop in both decoders, which restores the checksum as real margin.
  - It changes evaluation only. Tables, labels and the golden vectors stay the same.
  - The change replaces the body of `try_unwrap_single` in `src/utils/mod.rs` (T5).
- **Tested (T5):**
  - With the reviewed code, C cancellation alone gives the secret, and one other lost replica alone gives the secret. The two together fail with `DecodingError`, in 6 of 6 combinations: C cancellation at two replicas, each with the other loss at three.
  - The subgroup check behaves the same way. B cancellation plus one other lost replica fails, in 3 of 3 combinations.
  - With the fix, all 9 give the secret, and the pull request's whole suite still passes.
  - The other lost replica was made by changing one replica of a value the table stores. It stands in for any second source of loss; no real input that causes one was found.
- **With real inputs (T1):**
  - C cancellation was combined with a B in G2 that cancels its G2 part at every other replica, and with sampled A and B doubling and cancellation inputs.
  - None failed, so no real second source of loss turned up.
  - The fix still matters, because the margin it restores covers sources nobody has found.

### 2. An error in a wrong-sign candidate stops the whole evaluation

- **Category:** jam (robustness).
- **Status:** not reachable in any case tried (T5). The change below is optional defence in depth.
- **Where:** `src/garble/groth16_verifier/mod.rs:736-760`, `src/garble/bilinear/mod.rs:30-34` and `:75-91`, `src/utils/group.rs:12-19`.
- **What happens:**
  - For each sign of B, the evaluator pairs A with a candidate point.
  - The wrong-sign candidate lies outside G2, because every B mask carries a fixed cofactor offset (`src/garble/keys.rs:52-72`). The wrong-sign point is −R − off_i, so its cofactor part is −2·off_i.
  - Each pairing is followed by `?`. If a pairing ever reported a zero Miller-loop value for such a candidate, evaluation would return `DegeneratePairing` instead of the secret, even though the right candidate would have revealed it.
- **Scenario:**
  - The operator chooses B in G2 as φ_j⁻¹(x·r_j·H), which cancels the G2 part of B's MAC at replica j. The wrong-sign candidate is then the pure cofactor point −2·off_j.
  - The Miller loop should be well defined for a point of such large order, so this was not expected to be reachable.
- **Tested (T5):**
  - B in G2 that cancels the G2 part of its MAC was tried at replicas 0, 1 and 3. Each time the MAC there was the bare offset, as intended.
  - Each such B gives the secret, alone and together with C cancellation at another replica.
  - Pairing the proof's A, or a random A, with the bare cofactor point −2·off_j returns a value other than one, with no error.
- **Optional fix:** treat an error in one candidate as no match for that candidate. Errors on the proof's own points should stay fatal.

### 3. The subgroup check's one-loss guarantee holds, but the repository never checks it

- **Category:** jam. This is in main as well, and the pull request does not change it.
- **Status:** the guarantee is settled by computation (T3). What remains is that the repository's own check never runs.
- **Where:**
  - The design note at `src/garble/keys.rs:25-49`.
  - The check `test_generator` at `src/garble/bilinear/pairing.rs:142-215`. It is marked `#[allow(unused)]` and has no `#[test]`, so `cargo test` never runs it.
- **What happens:**
  - A malicious B outside G2 can make one replica of the subgroup check ambiguous. Two at once would make `decode` fail.
  - The fixed offsets 3^i·R (`GENERATOR_EXPONENT = 3`) exist to prevent that, and `test_generator` is the only check that they do.
- **Why the guarantee holds:**
  - Two replicas i ≠ j can be ambiguous together only if s_j = 3^(j−i)·s_i in every prime component of the cofactor group. Here s_i and s_j are sums of two elements of the endomorphism set.
  - Take the 177-bit component.
    - As Eisenstein integers, s has norm 0, 1, 3 or 4. A zero sum gives no solution at all.
    - Multiplying by 3^m with m ≠ 0 multiplies a norm by 9^|m|, so the two sides can never be equal exactly.
    - The difference s_j − 3^m·s_i has norm below about 2^148. That is less than the 177-bit prime, so it cannot vanish modulo that prime either.
  - So at most one replica can be ambiguous.
  - This assumes the offset point has a nonzero component of that large order. The computation below confirms it.
- **Computed (T3):**
  - The offset point has a nonzero component of each of the four prime orders.
  - On every one of the four components, no value s(3^m·g) is equal for two different offsets m. So no case holds on all four at once, and the guarantee holds.
  - `test_generator` asserts exactly this, component by component, so it would pass if it were run. An earlier draft of this review predicted it might fail on the 10,069 component; the computation shows it does not.
- **Fix:** make the faster version of the computation a test (it finishes in seconds), or mark `test_generator` as an ignored test that CI runs.

### 4. Byte-for-byte determinism holds, but the repository does not pin or check it

- **Category:** determinism.
- **Status:**
  - The repository has no pinned toolchain and no CI. That gap is confirmed.
  - Determinism itself holds across six targets (T2). No nondeterministic code was found (see "Checked and found sound").
- **Where:**
  - `Cargo.toml` uses caret versions. `Cargo.lock` pins arkworks 0.6.0, rand 0.8.5, rand_chacha 0.3.1, blake3 1.8.7 and aes 0.8.4.
  - There is no `rust-toolchain` file and no CI configuration.
  - `src/garble/groth16_verifier/golden_tests.rs` checks two seeds each for N = 0 and N = 1. They pass on x86_64 Linux with Rust 1.100.1 and the locked dependencies (T4). The repository itself compares no second machine; T2 did.
- **Scenario:**
  - An operator and the pinned checking program are built with different dependency resolutions or compilers. They then garble different bytes from the same seed.
  - The operator's honest opened copy provably mismatches its commitment, and its circuit bond is lost.
- **Fix:**
  - Pin the Argo commit, its `Cargo.lock` and a toolchain, and build with `--locked`.
  - Run T2's program in CI on more than one architecture.
  - Run it inside the chosen zkVM once a prover is chosen. T2 did not cover that.

### 5. Smaller issues

- **`evaluate` returns `None` for two different things.** It returns `None` both for a valid proof and for a failed evaluation (`src/garble/groth16_verifier/mod.rs:403-416`). This is documented. The challenger must call `evaluate_bits`.
- **`decode` would panic on a complete array.** `EndoScalar::decode` indexes `missing_idx[0]` (`src/mac/endo.rs:346`) and would panic if nothing were missing. Both callers only call it when something is missing.
- **The base point of a public-input table is not checked.** The table for a garbled public input stores its base point (`src/garble/bilinear/scalar_mul/fixed.rs:55`), but the evaluator never compares it with G1_l from its own key. A one-line check would catch early a table built for another key. The cut-and-choose already covers that case.
- **Two kinds of proof point count as invalid.** A proof containing the identity point, or a point equal to a doubling input φ_i⁻¹(K_i), gives up the secret.
  - An honest proof hits either case with negligible probability.
  - Building a valid proof that hits it would need a discrete logarithm.
  - The operator's prover should still re-randomize any proof that contains the identity.

## Integration notes for the bridge

These are not defects in the pull request. They are what the bridge must handle when it uses this code.

1. **Garbled public inputs are bound to nothing.**
   - With N ≥ 1, the proof includes x, and nothing ties x to the deposit or the withdrawal.
   - An operator could reveal any x′ for which it holds a valid proof, such as a withdrawal it really did pay, and the circuit would evaluate it as valid. Bitcoin cannot check what x means.
   - Use N = 0, and fold whatever the proof must be bound to, such as the deposit's identity, into the key as constants (`VerifierKey::from_groth16` with `PublicInput::Constant`). The stage 3 statement then has to tie the payment to that deposit.
   - T1 shows this in practice. With N = 1 and N = 2, a valid proof of another statement, revealed with its own inputs, evaluates as valid. With N = 0, the same proof gives up the secret.
2. **The proof is (8 + N) × 254 bits** (`src/garble/groth16_verifier/mod.rs:204`). That is 2,032 bits with N = 0. The spec's 2,286 assumes one garbled public input.
3. **A table is 18,045,159 + 30,322·N bytes compressed** (`src/garble/groth16_verifier/mod.rs:639-644`). That is about 18 MB, against the paper's 25 MB. This is the code's own size check, not a measurement here.
4. **The key converter takes an ark-groth16 key.** Check whether the chosen prover wraps its proof with gnark's Groth16 using its commitment extension. If it does, verification has an extra pairing term that this encoding does not cover. This was not checked for SP1 or RISC Zero.
5. **What the challenger must do.**
   - Check a table's bytes against the committed hash before deserializing it.
   - Call `evaluate_bits`, and treat `Err` as an alarm, never as a valid proof.
   - Evaluate in a separate process, because the release profile sets `panic = "abort"`.
6. **Seeds must be independent.** Each copy's seed must be fresh randomness or the output of a one-way key derivation. Then opening one seed says nothing about another. The library takes any 32-byte seed.
7. **The lockbox (the variant for a proof chosen after setup).**
   - Nothing inside the library has to change. Argo's §8.3 encrypts the whole table, and the table serializes deterministically to a fixed size, so the lockbox can wrap the serialized bytes.
   - Derive its key from the seed with a separate function rather than an extra draw. Then the draw order and the golden vectors stay as they are.
8. **Running the build in a zkVM.**
   - The code uses std features (`thread_local!`, `Rc`, `LazyLock`, `BTreeMap`) and no OS randomness; the getrandom feature was dropped in `b65f06b`. Confirm the chosen zkVM's guest supports these features.
   - The cost should be dominated by software AES: a few million block encryptions per table, by a rough count from the table size. Add 254-bit field arithmetic, G2 scalar multiplications and a few pairings per build. In a zkVM without AES acceleration, this is likely billions of cycles.
   - None of this is measured. It is the measurement the spec's open item on proof time depends on.

## Departures from the papers

1. **Public inputs.**
   - The paper encodes x as a MAC over the field (§6.1: [x]_i = φ_i·x − w_i, paired as e(G1, H2)^[x]_i).
   - The code instead garbles a fixed-base scalar multiplication of G1_l, masked by a DDH-style key in G1 (`src/garble/bilinear/scalar_mul/fixed.rs:56-59`, `:170-181`). That adds a DDH assumption in G1, which the paper's proof does not cover.
   - With N ≥ 2, all these tables share the same output multipliers.
2. **Sign ambiguity and the checksum replica.**
   - B and C use the converter without y, so the decoder tries four sign combinations.
   - A 47th replica carries a checksum, so one lost replica can be repaired. The key's entropy stays 7^46.
   - Neither is in the papers. Finding 1 follows from this design.
3. **What is released.**
   - The paper releases the multipliers themselves.
   - The code releases a secret in Fq, padded by a blake3 hash of the packed multipliers (`src/garble/conditional_reveal.rs:144-183`). The paper's §5 allows this.
4. **Incomplete addition.**
   - Argo MAC §3.3 adds a term to the addition formula, so the MAC stays correct at P = φ⁻¹(K).
   - The pull request instead encrypts the secret under that input's labels (`src/garble/field_mac_to_ec_mac.rs:309-324`), and so treats the input as invalid. This gives the last point of finding 5.
5. **Input validity.**
   - The Argo paper assumes these checks (§8.1).
   - The range and curve checks follow Argo MAC §3.2.1 and §3.2.2.
   - The subgroup check follows §3.2.3 in working in the cofactor group. The fixed offsets in the B masks and the two-candidate decoding are the code's own (`src/garble/keys.rs:25-72`, `src/garble/g2_subgroup_check.rs`).
6. **Hash instantiation**, which the papers leave open.
   - The adaptors use AES-128 keyed by input labels, in counter mode.
   - The AND gates use the miTCCR construction cited in `src/utils/aes_hash/aes_mitccr.rs` (ePrint 2019/1168).
   - Their security bounds were not re-derived here.

## Checked and found sound

### The three soundness fixes

Each bug existed on main, and each fix is complete and adds no new problem that could be found.

- **Checksum (`d18cbec`).**
  - On main, `neg` mapped the digit 6 to 6 instead of 1, and `mod_sum` summed in `u8`.
  - About one garbling in seven therefore got a wrong checksum digit. Any repaired replica then came back wrong, and the secret with it.
  - Fixed. The new test erases every position for every digit value.
- **Validity checks (`ff5535c`).**
  - On main, points were converted before they were checked. An off-curve B or C therefore reached `sqrt().unwrap()` in the converter.
  - Main then dropped the secret the checks computed (main `src/garble/groth16_verifier/mod.rs:437-438`).
  - Now the checks run first, on the raw bits, and return the secret (`src/garble/groth16_verifier/input_validity.rs:229-389`, `src/garble/groth16_verifier/mod.rs:672-678`).
- **Exceptional inputs (`5db29c7`, `01920ef`).**
  - Main had no handling for a zero Z coordinate. For C this leads to `sqrt(3).unwrap()`.
  - 3 is not a square modulo BN254's p: p ≡ 3 (mod 4) and p ≡ 1 (mod 3), so (3/p) = −1. Main therefore aborted.
  - Now φ(P) = K opens a doubling ciphertext at that replica only, and φ(P) = −K gives the identity MAC (`src/garble/field_mac_to_ec_mac.rs:377-392`).

### The seven changes the author asks to have reviewed

- **Range checks on raw bits (`ee13871`).**
  - A component at or above its modulus reveals the secret through the garbled comparator.
  - The decision is made on the clear bits, and it agrees with the comparator's output (`src/garble/binary/less_than/mod.rs:159-205`).
- **A const generic number of garbled inputs, with constant inputs folded into c (`621471c`).**
  - The key matches the Groth16 equation: e(A, B) = e(α, β)·e(L + Σ x_l·G1_l, γ)·e(C, δ), with H1 = −δ, H2 = −γ and c = (e(α, β)·e(L, γ))⁻¹, where L = gamma_abc_g1[0] plus the constants (`src/garble/groth16_verifier/mod.rs:103-150`).
  - The N = 0 path handles the empty x (`src/garble/conditional_reveal.rs:62-67` and `:90-100`; `src/garble/groth16_verifier/mod.rs:766-770`).
- **Instances derived from a 32-byte seed (`1c3b2be`).**
  - ChaCha20 draws, in order: the secret (redrawn until it is nonzero), the labels, the gid, then the table (`src/garble/groth16_verifier/mod.rs:374-401`).
  - The evaluator uses its own key, and the table no longer stores one.
- **Each sign of B and C paired once (`c31bc0f`).**
  - e(−C, H1) = e(C, H1)⁻¹ holds for every point of E(Fp), because G1 is the whole group of points.
  - `cyclotomic_inverse` is valid for pairing outputs (`src/garble/groth16_verifier/mod.rs:762-776`).
- **blake3 expand_message_xmd (`7b2f296`).**
  - It follows the RFC 9380 structure with an empty DST and a 48-byte zero pad, reduced from 48 output bytes (`src/garble/conditional_reveal.rs:154-183`).
  - The input packs 47 base-7 digits, which is below p, so the packing is injective.
  - The author says that commit left the golden vectors unchanged. At `ea0a384` the golden vectors pass (T4); the commit was not checked on its own.
- **The identity encoded as (0, 0) (`ec42090`).** (0, 0) is on neither curve, so the curve check reveals the secret (`src/garble/bivariate.rs:196-209`).
- **Shape checks on untrusted tables (`d4fb770` and later).**
  - The shape check covers every variable-length part that evaluation indexes. Every other part is a fixed-size array.
  - Deserialization stops at `garbled_size`, and it rejects a length before allocating for it (`src/garble/groth16_verifier/mod.rs:439-467` and `:646-655`; `src/utils/serde.rs:101-116`).

### Never jams: every error an honestly built table can return

| Error | Where it can come from | Reachable with an honestly built table? |
|---|---|---|
| `DecodingError` | Two or more unrecovered replicas in the final check or the subgroup check | Not found. One loss can be forced for free, and a test shows a second loss then fails the evaluation (finding 1). |
| `DegeneratePairing` | A zero Miller-loop value | Not found. The wrong-sign candidates are the only points outside G2 that get paired (finding 2). |
| `DecryptionError` | A bit adaptor or doubling ciphertext that does not decrypt to a valid value | No. Labels are the honest encoding of the bits, and a doubling ciphertext is opened only at the replica whose input it was made for. |
| `InvalidMacPoint` | No square root for a converted x | No. A point is on its curve before conversion, so the MAC point is too. |
| `DoublingInput` | φ_i(P) = K_i | Handled. It is turned into a reveal (`src/garble/groth16_verifier/mod.rs:688-716`). |
| `MalformedTable`, `MissingYTablesError`, `MissingGID`, `MissingDST`, `DigitMacReconstructionError` | The wrong table shape | No. The shape is fixed, and it is checked first. |
| `Nonce` | More than 65,535 children, or more than 8 levels | No. Evaluation walks the same fixed tree that garbling did. |

No reachable panic was found in evaluation:

- `decode` is guarded by its callers.
- `EndoScalar::from_u8` only receives 0 to 6.
- Every slice is sized by a length that was checked first.

### Soundness: every path gives up the same secret

Every gadget is garbled with the same secret (`src/garble/groth16_verifier/mod.rs:510-570`). The subgroup check and the final check publish the same padded value.

| Check that fails | How the secret comes out | Code |
|---|---|---|
| A component at or above its modulus | The comparator's false label opens the padded secret | `src/garble/binary/less_than/mod.rs:115-120`, `src/garble/groth16_verifier/input_validity.rs:244-255` |
| A point off its curve | The polynomial s·(b + x³ − y²) divided by the clear offset | `src/garble/groth16_verifier/input_validity.rs:288-295`, `:330-339`, `:363-370` |
| φ_i(P) = K_i | The doubling ciphertext under the labels of P | `src/garble/field_mac_to_ec_mac.rs:127-142` and `:309-324` |
| B outside G2 | Multipliers recovered in the cofactor group | `src/garble/g2_subgroup_check.rs:72-127` |
| The pairing equation | Multipliers recovered in GT | `src/garble/conditional_reveal.rs:202-271` |

For an honestly built table, the right sign combination always matches. A replica is therefore either recovered correctly or dropped, never recovered wrongly.

### Other checks

- **A valid proof returns nothing, exactly.**
  - `Ok(None)` comes only from `src/garble/conditional_reveal.rs:264-266`.
  - It needs the clear pairing value to equal one, and every multiplier to decode as the identity map.
  - By then the range, curve and subgroup checks have all passed, so the proof is valid under the evaluator's key.
- **The secret is never zero** (`src/garble/groth16_verifier/mod.rs:379-384`).
- **Labels.**
  - `label_pairs` returns both labels of every bit in `InputBits` order: A.x, A.y, B.x.c0, B.x.c1, B.y.c0, B.y.c1, C.x, C.y, then each x, each least significant bit first (`src/garble/groth16_verifier/mod.rs:196-204` and `:260-284`).
  - `InputMac::from_labels` checks the count.
  - A bit's two labels always differ (`src/mac/bit/bytes.rs:30-39`), so a revealed label always fixes the bit.
- **Untrusted tables.**
  - Memory is bounded, and no panic was found in evaluation.
  - The cofactor points of the subgroup check are read without validation, by design (`src/utils/serde.rs:218-236`). A forged one only produces values that match nothing.
- **Privacy across many instances.**
  - Labels, masks and the gid come from each instance's own seed.
  - A nonce's bytes are its counters XOR the table's gid (`src/garble/mod.rs:76-87`). They key every AES-CTR block, and they are the miTCCR key (`src/garble/bit_adaptor/bytes/aes_mitccr.rs:25-31`). This removes the cross-table and table-wide key sharing that commits `8ca1336` and `0fbd3b9` describe.
  - No secret value is shared between instances. The cofactor offsets, and r times the B masks, are public constants.
  - An opened seed reveals only its own instance.
- **Determinism in the code.**
  - Nonce bytes are little-endian. Endomorphism scalars are drawn from a `u64` (`src/mac/endo.rs:51-58`).
  - There are no hash maps, floats, threads, clocks or OS randomness on the garbling path.
  - The SIMD and portable paths of AES and blake3 give the same output.
  - T2 confirms all of this across six targets, among them a 32-bit one and a big-endian one.

## Tests

All five have been run, and all pass. T5's first table shows the failure that the decoder fix removes.

The test files and T2's reference output are saved in [`rust/argo/review/`](review/), and the decoder fix as a patch beside that folder, at [`rust/argo/decoder-fix.patch`](decoder-fix.patch). The folder's README says how to apply and run them on an Argo checkout at `ea0a384`.

### T1. Badly formed and edge-case proofs against honestly built circuits

- **Setup.**
  - Honest circuits from random 32-byte seeds, with real ark-groth16 keys and proofs. The pull request's end-to-end fixture is a start.
  - N = 0, 1 and 2.
  - Each table round-tripped through serialization, as a challenger receives it.
- **Values only the builder knows.** Replay the seed, as `garbler_keys` does in `src/garble/groth16_verifier/e2e_tests.rs:132-153`, to get every mask K_i, every multiplier φ_i, the DDH secret x and the r_i.
- **Inputs for each circuit.**
  - Valid proofs.
  - Invalid proofs: a tweaked valid proof, and a valid proof for another statement or another key.
  - Each of the 8 + N components at its modulus, just above it, far above it, and with all bits set.
  - Points off their curve, including (0, 0).
  - B on the twist but outside G2, including pure cofactor points, and a valid B plus a cofactor point.
  - The doubling and cancellation inputs φ_i⁻¹(±K_i) for every replica of A (92), B (47) and C (47).
  - B in G2 equal to φ_j⁻¹(x·r_j·H), which cancels the G2 part of its MAC at replica j.
  - Garbled inputs with x = 0, with x = r − 1, and with x·G1_l = φ_i⁻¹(−K_i) at one replica.
  - Pairs of the exceptional inputs above at different replicas. Sample at least across all replica pairs: C cancellation together with each B, A and x case.
- **Pass.**
  - Every invalid proof returns exactly the committed secret, and every valid proof returns `None`.
  - Nothing returns `Err` or panics.
  - Run it in a release build, since that is the build that aborts on a panic.
- **Library.** A property-test library such as proptest fits this test. Whether to add one is not decided, and a seeded loop does the same job.
- **Run** on 2026-11-28, in the same WSL setup as T4, on the reviewed commit and on the copy with the decoder fix.
  - **Code.** One test module, `src/garble/groth16_verifier/e2e_tests/edge_cases.rs`, added locally in both WSL clones. It is a seeded loop, uses no new library, and spreads the cases over 16 threads with rayon, which the pull request already has as a test dependency.
  - **Circuits.** Five honestly built circuits from seeded 32-byte seeds, each evaluated after a round trip through serialization:
    - two with N = 0, from a * b = x1 and a + b = x2, with both inputs folded into the key;
    - two with N = 1, from a * b = x;
    - one with N = 2, from the same two equations with both inputs garbled.
  - **Builder's values.** The replayed masks, x and r_i were first checked against each circuit.
  - **Cases.** Every input listed above, with every replica of A, B and C. C cancellation was paired with B in G2 cancelling its G2 part at every other replica. The other pairs were sampled.
  - **Result.**

    | Circuit | Cases | Failures, reviewed code | Failures, with the fix |
    |---|---|---|---|
    | N = 0, circuit 0 | 2,300 | 0 | 0 |
    | N = 0, circuit 1 | 2,307 | 0 | 0 |
    | N = 1, circuit 0 | 2,636 | 0 | 0 |
    | N = 1, circuit 1 | 1,833 | 0 | 0 |
    | N = 2, circuit 0 | 2,094 | 0 | 0 |
    | Total | 11,170 | 0 | 0 |

    Every invalid proof gave up exactly the committed secret, every valid proof gave up nothing, and no case returned an error or panicked.
  - **Not covered.**
    - A garbled public input chosen so that x·G1_l is a cancellation point. Building one needs a discrete logarithm of the key's base point, which an operator with a real key does not have. It also cannot cause a sign ambiguity.
    - A circuit built dishonestly. That is what the cut-and-choose is for.
  - **Run time.** About 22 minutes with the reviewed code and 27 with the fix. Test builds keep extra bookkeeping on every AES call, so this is no measure of evaluation speed.

### T2. Determinism across machines

- **Inputs.** A fixed list of seeds and keys, for N = 0 and N = 1. Hash the serialized table, the secret, the gid and every label pair, as `src/garble/groth16_verifier/golden_tests.rs` does. Add the bridge's six hashes once they exist.
- **Build.** From the pinned commit, with `--locked` and a pinned toolchain.
- **Targets.**
  - x86_64 Linux, aarch64 (Apple silicon, for example), Windows, and a 32-bit target.
  - Inside the chosen zkVM guest.
  - A big-endian target too, if one is available. Only the core crate builds there; the `groth16` feature does not.
- **Pass:** the hashes are identical everywhere, and identical to the golden values.
- **Written** on 2026-11-28, as a small program added locally to the WSL clone at `src/bin/golden.rs`. It is a program rather than a test so that it builds without the test dependencies, which fail on big-endian targets.
  - It prints 12 hashes: seeds 0 to 3, each with N = 0, 1 and 2.
- **Run** on 2026-11-28 from the reviewed commit, with Rust 1.100.1 and `--locked`. Every target was built from WSL with Ubuntu's cross compilers.

| Target | Word size, byte order | How it ran | Time | Hashes |
|---|---|---|---|---|
| x86_64 Linux | 64-bit, little-endian | directly | 3 s | Reference. The 4 that Argo's golden-vector test pins match. |
| x86_64 Windows (MinGW build) | 64-bit, little-endian | directly on this Windows machine | 4 s | Same 12 |
| x86 Linux | 32-bit, little-endian | directly, statically linked | 9 s | Same 12 |
| ARM64 Linux | 64-bit, little-endian | under QEMU user-mode emulation | 24 s | Same 12 |
| RISC-V 64 Linux | 64-bit, little-endian | under QEMU | 45 s | Same 12 |
| s390x Linux | 64-bit, big-endian | under QEMU | 64 s | Same 12 |

- **Result:** every target prints the same 12 hashes, so one seed gives the same table, secret, gid and labels on each.
- **Not covered:**
  - macOS on Apple silicon, since there is no Mac here.
  - An MSVC build for Windows.
  - Any Rust version but 1.100.1.
  - The zkVM guest. It runs on 32-bit RISC-V with no operating system, needs the chosen prover's toolchain, and the prover is not chosen yet. The RISC-V 64 run does not stand in for it.

### T3. The subgroup check's one-loss property

Done, as part of T5.

- **Method.** For each of the four prime components g of the cofactor group, every value (φ_a + φ_b)(3^m·g) was computed, for all 47 offsets and all 49 pairs of multipliers.
- **Result.**
  - Every component of the offset point is nonzero.
  - No value is equal for two different offsets on any component, so none is equal on all four at once.
  - The guarantee in finding 3 holds.

### T4. The pull request's own suite

Run on 2026-11-28, after the review, as the README says (`cargo test --release`), with `--locked`.

- **Where:** WSL, Ubuntu 24.04 on x86_64, Rust 1.100.1, GCC 13.3.
- **Code:** a fresh clone of github.com/idealgroup/argo at `ea0a384`, checked before the run.
- **Result:** 80 passed, 0 failed, 0 ignored. The build gave no warnings. It took 1 min 44 s to build and 60 s to test.
- **What it covers:**
  - Both golden-vector tests, and the exact-size check for N = 0, 1 and 2.
  - Every end-to-end test on real ark-groth16 proofs. That includes the exceptional inputs at later replicas, and C cancellation with a second exceptional input.
  - The checks against malformed and oversized tables.
- **What it does not cover:** findings 1 to 3. The suite has no case with B in G2 that cancels the G2 part of its MAC, and nothing runs `test_generator`. T5 covers them.

### T5. The review's checks for findings 1 to 3

Run on 2026-11-28 in the same WSL setup as T4. They ran on the reviewed commit, and on a copy of it with the decoder fix.

- **Code.**
  - The checks are one test module, added locally as `src/garble/groth16_verifier/e2e_tests/review_checks.rs`. It reuses the pull request's end-to-end fixture.
  - It is in the WSL clones `~/argo-pr1-review` (the reviewed commit) and `~/argo-pr1-fix` (the same commit, plus the fix).
  - Nothing was pushed or posted.
- **Fix tried.** `try_unwrap_single` in `src/utils/mod.rs` returns the value when every match holds the same one, and nothing when two differ.
- **Results.**

| Check | Reviewed code | With the fix |
|---|---|---|
| C cancellation alone; one lost replica alone | Secret | Secret |
| C cancellation plus one lost replica, 6 combinations | `DecodingError` in all 6 | Secret in all 6 |
| Subgroup check: B cancellation plus one lost replica, 3 combinations | `DecodingError` in all 3 | Secret in all 3 |
| B in G2 that cancels its G2 part, at 3 replicas, alone and with C cancellation | Secret in all 6 | Secret in all 6 |
| A paired with the bare cofactor point −2·off_j | Not one, no error | Not one, no error |
| Subgroup offsets: equal values between two offsets, per component | None on any of the 4 | None on any of the 4 |

- **Suite with the fix.** The pull request's whole suite with the fix and the checks: 84 passed, 0 failed.

## Verdict

**The testnet build can start on `ea0a384`.** Record that the commit has no review outside this one.

- **Why it can start.**
  - It fixes three real bugs on main.
  - No soundness or determinism bug was found in it.
  - Its interface covers what the bridge needs: one seed, both labels of every bit, the secret, the gid, fixed-size tables, `evaluate_bits` and key conversion.
- **Before the testnet relies on a cancel.**
  1. Run the pull request's tests on a pinned toolchain (T4). Done: all 80 pass on x86_64 Linux. Pin the toolchain used, Rust 1.100.1, for the bridge build.
  2. Carry the decoder fix for finding 1: count matches by value. It is saved as `rust/argo/decoder-fix.patch`. It is tested (T5), and it changes the evaluator only, leaving tables unchanged. The project would carry it as a patch on the pinned commit, or offer it upstream. Whether to post it upstream is not decided. The change for finding 2 is optional.
  3. Pin the Argo commit, its `Cargo.lock` and Rust 1.100.1 for every build of it, and keep T2's program as a check that runs in CI.
  4. Make the challenger check table hashes before loading a table, use `evaluate_bits`, and evaluate in a separate process.
  - Done since the first draft: T1 and T2, which pass; T3; and the checks for findings 2 and 3, settled in T5.
- **Before real funds.**
  - The lockbox variant.
  - A review by a human cryptographer, covering this pull request and the departures listed above.
  - The audit planned for stage 6.
- **What does not block starting.** None of the above stops the bridge code from being written around the library now.
