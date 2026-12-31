# Settings files

A settings file sets the figures of one deployment: the committee's size, the mining and ceremony times, the confirmations, a claim's waits, the seed and dispute windows, the deposit size, and the rest. With it you can make a test run as short or as long as you want. It is a TOML file in the folder `settings/`, and the deploy scripts read it.

The contracts take their settings when they are deployed and never change them. So a change to the file needs a new deployment.

## How to use one

From `contracts/`, with the file's path from the repository's root:

```bash
make deploy-stage2-testnet-run SETTINGS=settings/short-signet.toml
```

Every deploy target takes `SETTINGS`. The Makefile hands the path to the deploy script as `AZAD_SETTINGS`, and a run's `.env` file can name the path under that name too. With neither, the deployment has the target's own figures.

Try a file on local chains first. The rehearsal reads the same file, makes the run's deposit, withdrawal and payout with it, and needs no coins and no endpoints:

```bash
docker run --rm -it azad-btc/run:dev rehearse --settings settings/short-signet.toml
```

From a checkout it is `npm run rehearse -- --settings settings/short-signet.toml`, with the local nodes running (`npm run regtest:up`). There an Ethereum block takes 2 seconds and a Bitcoin block 10, so the waits counted in blocks pass faster than on a public network, and the waits in seconds take as long. `--ethereum-block` and `--bitcoin-block` change the pace, and `--rounds private`, `proof` or `all` makes other rounds. To rehearse a file of your own from the image, add `-v "$PWD/settings:/azad/settings"` to `docker run`.

To make a file of your own, copy one inside `settings/` and change it. The scripts can read no other folder of the repository's root.

- A key in the file replaces the target's figure. A key you leave out keeps it.
- Some figures follow from others. They are worked out again from the file's, unless the file sets them itself. The table marks them.
- A key or a table the scripts do not know stops the deployment, with `HelperConfig__UnknownSetting`.
- Figures that break a rule stop the deployment before anything is sent. Rules the script checks have an error with a name, such as `HelperConfigStage2__MintOpensLate`. The others are the contracts' own, and stop it with an error such as `Selection__InvalidParams`.
- A number can have underscores, `5_000_000`. One above 9,223,372,036,854,775,807 goes in quotes.

## The files

| File | For | What it is |
|---|---|---|
| `settings/local.toml` | The rehearsal on local chains | Waits sized for a block every 2 seconds on Ethereum and every 10 on Bitcoin |
| `settings/testnet-run.toml` | `make deploy-stage2-testnet-run` | Every key, with the figures that target has on Sepolia. Deploying with it changes nothing. Start from it |
| `settings/short-signet.toml` | `make deploy-stage2-testnet-run` | A short run on Sepolia with signet |
| `settings/short-testnet4.toml` | `make deploy-stage2-testnet4-run` | A short run on Sepolia with testnet4 |

The figures of the two short files are estimates. They pass the script's checks and have not yet been tried on public networks. Their dispute window is ten minutes, too short to make a mismatch proof on a GPU, so make a run of every round with `AZAD_WITHOUT_CAUGHT=1`.

## Every key

Times are in seconds. "ETH blocks" are Ethereum blocks, 12 seconds each on Sepolia and Hoodi. "BTC blocks" are Bitcoin blocks. Amounts are in satoshis. A rule marked *public* holds on Sepolia and Hoodi and not on a local chain.

| Key | What it is | Unit | Limits |
|---|---|---|---|
| **`[committee]`** | | | |
| `seats` | Committee seats in every epoch | places | 2 to 48 |
| `standbys` | Standby places in every epoch | places | `seats` + `standbys` at most `signer_picks`, and at most 192 |
| `ready_pool` | Standbys asked for nonces at the start of an on-chain round | places | Above `standbys` it counts as all of them |
| **`[mining]`** | | | |
| `min_epoch_time` | The shortest time mining stays open | seconds | See `finish_time` |
| `fill_goal` | How long a ranking should take to fill | seconds | At least 1 |
| `late_fill_tick` | The step at which mining closes after a late fill | seconds | At least 1 |
| `reveal_window` | How long solutions can be revealed after mining closes | seconds | At least 1 |
| `power_window` | Past epochs the mining power is measured over | epochs | At least 1 |
| `max_step_bps` | The largest change of the difficulty in an epoch | basis points | 1 to 9,999 |
| `initial_difficulty` | The difficulty of the first epoch | hashes | 1 to 2^200 |
| `credit_window` | Draws a ranking's credit counts in | draws | At least 1 |
| `seed_distance` | From an opening to the next draw's seed block | ETH blocks | At least 2 |
| `signer_picks` | Picks of each draw | picks | At least `seats` + `standbys`, at most 120. *Public*: at most 2 × `seats` |
| `check_in_window` | How long picks can be checked in for | seconds | At least 1. Keep it well inside `min_epoch_time` |
| `ring_epochs` | Epochs the selection contract keeps | epochs | At least `credit_window` + 3 |
| `ranked_places` | Places of each ranking | places | 1 to 512 |
| **`[ceremony]`** | | | |
| `offchain_time` | Time to sign off-chain | seconds | At least 1, and the first wait's rules below |
| `nonce_time` | A nonce phase | seconds | At least 1, and the first wait's rules |
| `signature_time` | A signature phase | seconds | At least 1, and the first wait's rules. *Public*: at least 120 |
| `finish_time` | A finish window | seconds | At least 1, at most `min_epoch_time` + 2 × `reveal_window`, and the first wait's rules |
| `batch_cap` | The most deposits an epoch signs for | requests | At least 1. `batch_cap` × 3 × `operators_per_request` at most 937 |
| `open_gas` | Gas to open a batch with | gas | At least 1. With too little, epochs open empty |
| `kept_share_bps` | The share of a batch kept for private requests | basis points | At most 10,000 |
| `record_epochs` | Epochs the ceremony contract keeps its records | epochs | At least 3, and long enough for `mint_window`. Stage 2 works it out: `mint_window` / (`min_epoch_time` + `reveal_window`) + 2 |
| **`[bitcoin]`** | | | |
| `deposit_unit` | The size of every deposit | satoshis | At least `dust_limit`. On a public testnet 5,000,000 or 200,000 |
| `coin_value` | The claim connector and each proof coin | satoshis | At least 330 |
| `challenge_burn` | What a challenge burns | satoshis | |
| `dust_limit` | The smallest change output of a deposit | satoshis | At most `deposit_unit` |
| `min_confirmations` | For a deposit, or a spend of one | BTC blocks | At least 1 |
| `payment_confirmations` | For a withdrawal's payment | BTC blocks | At least 1 |
| `failure_confirmations` | For the proof that a claim failed | BTC blocks | At least 1 |
| `first_wait_blocks` | From a claim to its quick payout | BTC blocks | At least 1, and the first wait's rules |
| `second_wait_blocks` | From the proof connector to the slow payout | BTC blocks | At least 1 |
| `proof_deadline_blocks` | For an operator's proof, after the first wait | BTC blocks | At least 1. With `first_wait_blocks` at most 65,535 |
| `reservation_blocks` | How long a withdrawal's reservation runs | BTC blocks | At least 1 |
| `grace_blocks` | After it, how long a late payment still counts | BTC blocks | |
| `ticket` | Stage 1 only: a STUB operator's ticket | satoshis | At least 330 |
| `waiting_blocks` | Stage 1 only: from a claim to its payout | BTC blocks | At least 1 |
| `reservation_time` | Stage 1 only: how long a reservation holds | seconds | At least 1 |
| **`[operators]`** | | | |
| `operators_per_request` | Operators of each request | operators | 1 to 7 |
| `operator_places` | Places of each epoch's operator list | places | 1 to 512. With a short `credit_window`, use more places |
| `operator_difficulty` | The operators' difficulty in the first epoch | hashes | 1 to `initial_difficulty`. Follows it, `ranked_places` and `operator_places` |
| `circuit_lifetime` | How long a circuit can be handed out | ETH blocks | At least 1 |
| `max_in_flight` | An operator's commits that have not cleared | commits | At least 1 |
| `copies_per_kept` | Copies committed for each one kept | copies | 2 to 512 |
| `circuit_bond` | The circuit bond | satoshis | At least 1. Follows `deposit_unit`: 3 units |
| `share` | The epoch bond behind each deposit | satoshis | At least 1. Follows `deposit_unit`: 1/200 of it |
| `reservation_bond` | The bond of a reservation | satoshis | At least 1. Follows `deposit_unit`: 1/400 of it |
| `first_bonds` | STUB: what the stand-in mint gives an operator | satoshis | Follows the bonds: `circuit_bond` + `batch_cap` × `share` + 4 × `reservation_bond` |
| **`[circuit_check]`** | | | |
| `draw_delay` | From a commit to its draw | ETH blocks | At least 1 |
| `seed_window` | From the draw to the deadline for seeds and reports | ETH blocks | 1 to 8,191 |
| `dispute_window` | How long a fault can be proven after the last posting | ETH blocks | At least 1. A mismatch proof on a GPU needs hours |
| `tables_bytes` | The length of a circuit's tables | bytes | The circuit code fixes it. Do not change it |
| **`[portal]`** | | | |
| `mint_window` | How long a deposit can mint | seconds | More than `check_window`. With the longer of `offchain_time` and `signature_time`, less than `blob_kept_time`. A run with deposits needs more than 3 days |
| `check_window` | From an epoch's end until its deposits mint | seconds | At least 1, and the first wait's rules |
| `blob_kept_time` | How long the chain's nodes keep a blob | seconds | A fact of the chain. Do not change it |
| `stale_tip_time` | How old the Bitcoin tip may be at a reservation | seconds | At least 1 |
| `min_reservation_time` | The shortest a reservation runs | seconds | At least 1 |
| **`[rewards]`** | | | |
| `seat_reward` | STUB: tAZAD for each committee member | smallest units, in quotes | |
| `pool_reward` | STUB: tAZAD for each standby in the ready pool | smallest units, in quotes | |
| `standby_reward` | STUB: tAZAD for each other standby | smallest units, in quotes | |

Stage 1 uses `[committee]`, `[mining]`, `[ceremony]` and `[rewards]`, and of `[bitcoin]` the keys `deposit_unit`, `dust_limit`, `min_confirmations` and the three marked for it. A key that only the other stage uses is accepted and does nothing.

### The first wait's rules

A claim's first wait has to leave time for the deposit to mint. The script takes a Bitcoin block for 600 seconds, and for 75 with the two testnet4 targets. The first wait is `first_wait_blocks` times that. In stage 2:

- `offchain_time` + `check_window` is at most a quarter of the first wait.
- `offchain_time` + `nonce_time` + `signature_time` + `finish_time` + `check_window` is at most half of it.

For a shorter wait, shorten the phases first.

### Bonds and the deposit size

Setting `deposit_unit` also sets `circuit_bond`, `share` and `reservation_bond`, unless the file has those keys. In `settings/testnet-run.toml` every figure that follows from others is written as a comment, so it keeps following when you change what it depends on.

## What a file cannot change

- **The deposit unit on a public testnet, beyond two sizes.** The reduced proof program is built with its deposit unit, and has a pinned build for 5,000,000 satoshis and one for 200,000. Every deploy target for a public testnet refuses another unit. A local chain takes any unit.
- **The confirmations the reduced proof program waits for.** It takes a payment with 6 confirmations and the end of an earlier match with 144. Both are fixed in the program, whatever the file's confirmations are.
- **The contracts' structural limits.** At most 48 seats, 192 places for seats and standbys together, 120 picks, 7 operators a request, and a seed window of 8,191 blocks.
- **Addresses, program keys and the choice of judge.** The relayers and the Aztec side come from `.env`, and the rest from the deploy scripts.
- **The depositor tool's cutoff.** It sends no deposit within 3 days of the mint's deadline. That is why the short files leave `mint_window` at 7 days.
