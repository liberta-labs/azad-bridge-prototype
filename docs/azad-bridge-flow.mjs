// Builds azad-bridge-flow.md, the page beside this file, and the charts it shows, one SVG file for
// each phase in azad-bridge-flow/. The steps of each phase go in as data, and a chart of three lanes
// comes out for each phase, with every box and arrow placed by the code. A phase with a step on
// Aztec gets a fourth lane for it, on the right, so the other lanes sit in the same place in every
// phase. Each chart carries its own styles, light and dark, so it looks the same wherever the page
// is read.
//
// To change the page, edit PHASES, the roadmap or the text below, then run:
//   node docs/azad-bridge-flow.mjs
// The page and the charts are written whole by this file, so an edit made to them directly is lost
// on the next run. The page follows SPEC.md, so a change to the spec's plan belongs here too.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PAGE = fileURLToPath(new URL('./azad-bridge-flow.md', import.meta.url));
const CHARTS = 'azad-bridge-flow';
const CHART_DIR = fileURLToPath(new URL(`./${CHARTS}`, import.meta.url));

const LANES = {
  O: { x: 0, w: 272, bx: 14, bw: 244, cx: 136, name: 'Off-chain', sub: 'people, programs, the relay' },
  E: { x: 272, w: 330, bx: 286, bw: 302, cx: 437, name: 'Ethereum', sub: 'contracts on Sepolia' },
  B: { x: 602, w: 272, bx: 616, bw: 244, cx: 738, name: 'Bitcoin', sub: 'transactions on signet or testnet4' },
  A: { x: 874, w: 272, bx: 888, bw: 244, cx: 1010, name: 'Aztec', sub: 'the private token, zBTC' },
};
const NARROW = { title: 29, call: 32, detail: 35, event: 35, note: 38 };
const WIDE = { title: 36, call: 40, detail: 44, event: 44, note: 48 };
const LIM = { O: NARROW, E: WIDE, B: NARROW, A: NARROW };

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function wrap(text, max) {
  const lines = [];
  let cur = '';
  for (const word of text.split(' ')) {
    const next = cur ? cur + ' ' + word : word;
    if (next.length > max && cur) { lines.push(cur); cur = word; } else { cur = next; }
  }
  if (cur) lines.push(cur);
  return lines;
}

const TAG = { temp: 'Temporary', plan: 'Added', open: 'Open decision' };
const tagLabel = (t) => (t.kind === 'open' ? TAG.open : `${TAG[t.kind]} · ${t.when}`);
const r = (n) => Math.round(n * 100) / 100;

// Text that goes into the Markdown page as it is, with every character Markdown reads as markup
// escaped.
const md = (s) => String(s).replace(/[\\`*_[\]<>$~|]/g, '\\$&');

function drawBox(box, top) {
  const lane = LANES[box.lane];
  const lim = LIM[box.lane];
  const tx = lane.bx + 11;
  const out = [];
  let b = top + 23;
  const head = box.call ? wrap(box.call, lim.call) : wrap(box.title, lim.title);
  const headClass = box.call ? 'box-call' : 'box-title';
  head.forEach((line, i) => { if (i) b += 16; out.push(`<text class="${headClass}" x="${tx}" y="${r(b)}">${esc(line)}</text>`); });
  b += 17;
  out.push(`<text class="box-by" x="${tx}" y="${r(b)}">${esc(box.by)}</text>`);
  let last = 'by';
  const flow = [
    ...(box.details || []).flatMap((d) => wrap(d, lim.detail).map((l) => ['box-detail', l])),
    ...(box.events || []).flatMap((d) => wrap(d, lim.event).map((l) => ['box-event', l])),
  ];
  flow.forEach(([cls, line], i) => { b += i ? 15.5 : 19.5; out.push(`<text class="${cls}" x="${tx}" y="${r(b)}">${esc(line)}</text>`); last = 'detail'; });
  for (const tag of box.tags || []) {
    const label = tagLabel(tag);
    const py = last === 'note' ? b + 11 : last === 'pill' ? b + 8 : b + 12;
    out.push(`<rect class="pill pill-${tag.kind}" x="${tx}" y="${r(py)}" width="${r(14 + label.length * 6.45)}" height="15" rx="7.5"/>`);
    out.push(`<text class="pill-text pill-text-${tag.kind}" x="${tx + 7}" y="${r(py + 11.2)}">${esc(label)}</text>`);
    b = py + 15; last = 'pill';
    const notes = tag.note ? wrap(tag.note, lim.note) : [];
    notes.forEach((line, i) => { b = i ? b + 14 : py + 28; out.push(`<text class="note note-${tag.kind}" x="${tx}" y="${r(b)}">${esc(line)}</text>`); last = 'note'; });
  }
  const bottom = last === 'note' ? b + 14 : last === 'pill' ? b + 10 : b + 15;
  const rect = `<rect class="box box-${box.kind}" x="${lane.bx}" y="${r(top)}" width="${lane.bw}" height="${r(bottom - top)}" rx="6"/>`;
  return { svg: `<g>${rect}${out.join('')}</g>`, bottom };
}

function drawPhase(p) {
  const id = `phase-${p.id}`;
  let y = 64;
  const placed = p.boxes.map((box) => { const d = drawBox(box, y); const rec = { box, top: y, bottom: d.bottom, svg: d.svg }; y = d.bottom + 48; return rec; });
  const height = r(placed[placed.length - 1].bottom + 18);
  const edges = p.edges || placed.slice(1).map((_, i) => [i, i + 1]);
  const paths = [];
  const labels = [];
  for (const [from, to, label] of edges) {
    const s = placed[from], t = placed[to];
    const sx = LANES[s.box.lane].cx, tx = LANES[t.box.lane].cx;
    if (sx === tx) {
      paths.push(`<path class="edge" d="M${sx} ${r(s.bottom)} V${r(t.top - 3)}" marker-end="url(#arrow)"/>`);
      if (label) labels.push(`<text class="edge-label" x="${sx + 8}" y="${r(s.bottom + 26.5)}" text-anchor="start">${esc(label)}</text>`);
    } else {
      const elbow = t.top - 24;
      paths.push(`<path class="edge" d="M${sx} ${r(s.bottom)} V${r(elbow)} H${tx} V${r(t.top - 3)}" marker-end="url(#arrow)"/>`);
      if (label) labels.push(`<text class="edge-label" x="${(sx + tx) / 2}" y="${r(elbow - 6)}" text-anchor="middle">${esc(label)}</text>`);
    }
  }
  const wide = p.boxes.some((box) => box.lane === 'A');
  const keys = wide ? ['O', 'E', 'B', 'A'] : ['O', 'E', 'B'];
  const width = keys.reduce((sum, k) => sum + LANES[k].w, 0);
  const lanes = keys.map((k) => { const l = LANES[k]; return `<rect class="lane lane-${k}" x="${l.x}" y="0" width="${l.w}" height="${height}"/><text class="lane-name lane-name-${k}" x="${l.x + 14}" y="22">${l.name}</text><text class="lane-sub" x="${l.x + 14}" y="38">${l.sub}</text>`; }).join('');
  const marker = '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="arrowhead" d="M0 0 L10 5 L0 10 z"/></marker></defs>';
  const svg = svgFile(width, height, `Phase ${p.id}, ${p.title}. ${p.caption}`, `${marker}${lanes}<line class="lane-rule" x1="0" y1="50" x2="${width}" y2="50"/>${paths.join('')}${labels.join('')}${placed.map((b) => b.svg).join('')}`);
  const file = `${id}.svg`;
  const stamp = p.stamp ? `\n\n*${md(tagLabel(p.stamp))}*` : '';
  const page = `<a id="${id}"></a>

## Phase ${p.id} · ${md(p.title)}${stamp}

${md(p.intro)}

![Phase ${p.id} chart: ${md(p.title)}](${CHARTS}/${file})

${md(p.caption)}`;
  return { file, svg, page };
}


const temp = (when, note) => ({ kind: 'temp', when, note });
const plan = (when, note) => ({ kind: 'plan', when, note });
const open = (note) => ({ kind: 'open', note });

const PHASES = [
  {
    id: '0', title: 'Set up, once',
    intro: 'Before anything else, the bridge\'s contracts go on Ethereum in one deployment. Each is built knowing the others\' addresses, so nobody can rewire them later, and none has an owner or an admin key. A few are stand-ins, labeled as stubs, for parts other systems already show to work, such as a Bitcoin light client. One call then opens mining for the first epoch.',
    caption: 'The contracts are deployed on Ethereum in one script, and one call opens mining for epoch 1. Four of them are stand-ins, labeled as stubs: a header source where one trusted key vouches for Bitcoin\'s headers, a light client where another posts Celestia\'s data roots, an emitter that mints a test reward token, and a stand-in for aBTC\'s contract, which mints taBTC, aBTC\'s testnet name. On a local chain a fifth, a judge that trusts one key, stands in for the one that checks SP1 proofs. Where the bridge mints zBTC, zBTC and its fee reserve go on Aztec first.',
    edges: [[0, 1, 'zBTC\'s address'], [1, 2], [2, 3]],
    boxes: [
      { lane: 'A', kind: 'stays', title: 'Deploy zBTC and its fee reserve', by: 'Deployer, first, where the bridge mints zBTC', details: ['For the address the gate will have, which DeployStage2.gateAddress works out and nothing is sent for', 'zBTC names the gate as its portal, and the gate names zBTC', 'The fee reserve pays Aztec\'s fees for claims and burns; anyone funds it'] },
      { lane: 'E', kind: 'stays', title: 'Deploy the core contracts', by: 'Deployer', details: ['Selection: mining, the credit it earns, and the draws from it', 'Ceremony: queue, signing, rewards', 'SignatureChecks: Bitcoin signature maths', 'ChallengeSet: operators, the draw and each request\'s transactions, with its ChallengeGraph', 'CircuitCheck: the operators\' circuits', 'Sp1MismatchJudge: SP1 proofs of a circuit rebuild, with a copy of SP1\'s verifier; neither has an owner', 'ChallengePortal: bonds, mints and settlements, with its Reserve', 'WithdrawalDesk: withdrawals and reservations', 'AztecGate: zBTC\'s messages, last; the deploy refuses to start if it would land elsewhere than zBTC was told', 'Each is built with the others\' addresses, worked out in advance, and none has a setter'] },
      { lane: 'E', kind: 'temp', title: 'Deploy the stub contracts', by: 'Deployer', details: ['StubHeaderSource: one trusted key vouches for Bitcoin\'s headers', 'StubBlobstream: another posts Celestia\'s data roots', 'StubEmitter: the test reward token, tAZAD, minted for every reward', 'taBTC, aBTC\'s testnet name: the portal\'s public token, from a stand-in contract with no conversions to and from zBTC, which also gives each address its first bonds once', 'On a local chain, StubMismatchJudge, which trusts one key, in place of Sp1MismatchJudge'], tags: [temp('Later stages', 'Each is replaced; SPEC.md section 2.7 says by what')] },
      { lane: 'E', kind: 'stays', call: 'Ceremony.start()', by: 'Anyone', details: ['Opens mining for epoch 1: the ranking and the operator list'] },
    ],
  },
  {
    id: '1', title: 'Stock the operators\' circuits',
    intro: 'Operators pay users out on Bitcoin and then claim the deposit back, and any claim can be challenged with a garbled circuit. So before an operator can serve a deposit, it needs checked circuits in stock. It commits to three copies of each circuit it wants to keep, the contract draws two of them to be opened, and anyone can rebuild those and prove a cheat, which costs the operator its bond. The third copy\'s seed stays secret. Its tables are published on Celestia so that challengers can fetch them, and it joins the operator\'s stock once a fault can no longer be proven. Requests draw an operator (phase 4) for as long as it has a circuit in stock and a free share of its bond behind it.',
    caption: 'Each operator builds more garbled circuits than it needs, all the time, beside mining. The contract draws most of them to be opened and checked, and the unopened ones, once published on Celestia and their places reported on Ethereum, become that operator\'s stock. A deposit uses one circuit from each of its operators, three here and five in the design. On regtest and a local chain, operators running clients of their own took real circuits through it from the commit to a claim, published on a stand-in that lays out blocks the way Celestia does. Step 7 took it to Hoodi and Mocha: a checker\'s SP1 proof against operator 2\'s bad copy forfeited its bond, operator 5\'s commit failed for its missing seeds, 20 kept copies were published, and a challenger proved operator 6\'s reported place false against Mocha\'s data roots.',
    edges: [[0, 1], [1, 2, 'entries'], [2, 3], [3, 4], [4, 5, 'kept copies'], [5, 6, 'blob places'], [6, 7, 'seeds and places'], [7, 8, 'no fault proven'], [8, 9, 'circuits in use']],
    boxes: [
      { lane: 'E', kind: 'open', title: 'Register and post the bonds', by: 'Operator', details: ['ChallengeSet.register(key, script, ticketHint): its Bitcoin key and payout script, never changed', 'Epoch bond, ChallengePortal.postBond: shares of 0.5% of a deposit', 'Each request it is drawn for takes one free share', 'New shares count from the opening after the next one; retireShares and then withdrawBond take free ones out, once no draw counts them', 'A failed claim forfeits its deposit\'s share, unless the operator had paid a withdrawal for the deposit', 'An operator\'s share in a deposit comes back once a payout of it is proven, its own or another\'s, 18 days later if another paid out and its own claim was shown, or after the deadline of a request that never minted', 'Circuit bond, CircuitCheck.postBond: three deposits, backing up to 300 commits in flight', 'Both are held in taBTC'], tags: [temp('Stage 5', 'STUB: taBTC.mintFirstBonds() gives each address its first bonds once, in place of first bonds in ETH, which prototype 1 leaves out'), open('Whether the epoch bond\'s size holds up')] },
      { lane: 'O', kind: 'stays', title: 'Build the circuit copies', by: 'Operator', details: ['Argo garbles a Groth16 verifier for SP1\'s key', 'Three copies for each one kept, to start with', 'Each has an ID from its operator, its commit number and its position', 'A circuit can be run on one proof only'], tags: [temp('Stage 3', 'The circuits check proofs of the reduced proof program, where one trusted key vouches that the Ethereum state it reads is final; stage 3 proves that too. Two rounds on testnet4 used it; the other testnet runs use a stand-in claim program')] },
      { lane: 'E', kind: 'stays', call: 'CircuitCheck.commit(number, entries)', by: 'Operator', details: ['Every entry before any copy is opened', 'Seven hashes a copy: its seed, its locked tables, the hash of their three Celestia commitments, the three inputs of the proof, and the cancel', 'Keeps one root and logs every entry, so any node can hand them to checkers'], events: ['events Committed'] },
      { lane: 'E', kind: 'open', call: 'CircuitCheck.recordDraw(operator, number, header)', by: 'Anyone', details: ['Draws two copies in three to open, at the starting figure', 'From the random value of the block 64 blocks after the commit, hashed with the operator and the commit\'s number, so commits made in one block draw on their own', 'Passing that block\'s header'], events: ['events DrawRecorded'], tags: [open('How many copies an operator commits for each one kept')] },
      { lane: 'E', kind: 'stays', call: 'CircuitCheck.postSeeds(number, seeds)', by: 'Operator, within 24 hours of the draw', details: ['One seed for each opened copy', 'Nothing else: the proof works out the Celestia commitments itself', 'A missing seed forfeits the whole bond to the reserve', 'In the order the commits were made, so no commit clears before the faults of an earlier one could be proven'], events: ['events SeedsPosted'] },
      { lane: 'O', kind: 'temp', title: 'Upload the kept copies', by: 'Operator, after the draw', details: ['Locked tables go to Celestia, three blobs a copy', 'Under a namespace worked out from the operator\'s address', 'Paid for in TIA', 'Reads each blob back at its place and checks its commitment before reporting', 'On Celestia\'s Mocha testnet; on regtest, a stand-in that lays out blocks the way Celestia does'], tags: [temp('Stage 5', 'STUB: on Mocha one account pays every operator\'s blob fees; operators from outside pay their own')] },
      { lane: 'E', kind: 'temp', call: 'CircuitCheck.reportPlaces(number, places)', by: 'Operator, by the seed deadline', details: ['Each blob\'s Celestia block height, first share and commitment, logged in full', 'Only blocks the Celestia light client already holds', 'Only places where Celestia\'s rules let a blob of that size start', 'Missing the deadline voids the whole commit, at no cost in bond', 'A place that does not hold the committed blob costs the whole bond', 'A report cannot be taken back'], events: ['events PlacesReported'], tags: [temp('After prototype 1', 'StubBlobstream, where one trusted key posts Celestia\'s data roots, becomes a copy of SP1 Blobstream with no owner')] },
      { lane: 'O', kind: 'open', title: 'Rebuild and compare', by: 'Checkers, anyone', details: ['Rebuilds each opened copy from its seed', 'Compares everything the seed fixes with the entry: the plain hash of its locked tables, their Celestia commitments, the three inputs of the proof, and the cancel', 'Proves a mismatch with CircuitCheck.proveMismatch, and a wrong seed with disputeSeed', 'Sp1MismatchJudge takes a real SP1 proof of the rebuild; one rented GPU makes one in about an hour', 'A third of the forfeited bond pays whoever proves it; the rest goes to the reserve that covers thefts'], tags: [temp('Stage 6', 'Test keys, in place of the setup ceremony the proofs rely on'), open('Which prover, and whose setup ceremony, real deposits use')] },
      { lane: 'E', kind: 'stays', call: 'CircuitCheck.clear(operator, number)', by: 'Anyone', details: ['Once a fault can no longer be proven, 24 hours after the last posting', 'The kept copies become the operator\'s stock; their seeds are never published', 'They count from the opening after the next one, so nobody picks the moment they enter a draw', 'Handed out in the order the commits cleared, one to each request its operator is drawn for', 'Only until 5 days after its commit\'s draw, inside Celestia\'s 7 days; older ones are dropped'], events: ['events CommitCleared'] },
      { lane: 'O', kind: 'stays', title: 'Keep the circuits in reach', by: 'Operators, challengers, anyone', details: ['Challengers download the kept copies from their places within the 24 hours a place can be challenged, and check them against the entries', 'A copy that does not match both values for its tables is treated as bad', 'After the 7 days, volunteers keep them: challengers, depositors, anyone; nobody is assigned or paid to', 'A copy from anyone is checked by its plain hash', 'A place can be challenged on Ethereum for as long as a mismatch can be proven, with Merkle proofs against the light client\'s data roots and no proof from a prover', 'A light client that falls behind blocks new reports, never a challenge', 'A false proof can only be cancelled by someone who holds its circuit'] },
    ],
  },
  {
    id: '2', title: 'Mine credit, then draw the committee',
    intro: 'Each epoch\'s signing committee comes from mining work, not from stake or a fixed list, and from the work of many epochs, not of one. Anyone grinds a puzzle, and each epoch\'s lowest hashes take a set number of places. Each place is a credit, which counts in the draws of the epochs after it and then expires. A random value from Ethereum, which nobody knew when the credit was earned, then picks a set number of credits for each epoch from all the live ones. The miner of a picked credit checks in, and the first picks that did take the epoch\'s seats and standby places. Operators earn credit on a list of their own. They check in for no draw: each request picks its operators from their credit when its epoch opens (phase 4). Because an epoch earns a set number of credits, however much mining power comes, nobody can buy a committee with one burst.',
    caption: 'Mining never stops: while epoch X is signed, epoch X+1 is mined and drawn. Each epoch\'s ranking has 8 places and its credit counts in the next 8 draws; the design has 10 places, and a week of draws, 1,008. A draw makes 10 picks, two for each seat as the design\'s 40 are for its 20, and the first checked in for take the 5 seats and the 5 standby places, 20 and 10 in the design. The first window takes no deposits, so a run\'s first deposits come in its ninth epoch. It ran on a local chain with regtest, with each party as its own process, and on Sepolia in the public rehearsal of 18 and 19 December 2026 and, with the changes of step 7aa, on 21 and 22 December.',
    edges: [[0, 1, 'seed'], [1, 2, 'a signer\'s solution'], [2, 3, 'a block later'], [3, 4], [4, 5, 'a few blocks later'], [5, 6, 'seed']],
    boxes: [
      { lane: 'E', kind: 'stays', title: 'Fix the mining seed', by: 'Selection, from the chain', details: ['Seed block: the block mining opened in', 'seed = keccak(block hash, epoch, Selection)', 'The first claim stores it, or fixSeed(): the helper sends it where nobody has after 20 blocks, the signers after 25', 'The block\'s hash can be read for 256 blocks, or 8,191 through the chain\'s block-hash history contract (EIP-2935); past that anyone moves the seed block with moveSeedBlock()'] },
      { lane: 'O', kind: 'stays', title: 'Grind the puzzle', by: 'Miner or operator', details: ['keccak256(seed, epoch, payout, nonce)', 'must fall below the target', 'Each list has a target of its own, set so that it fills in about 6 minutes; the operators\' is never the stricter one', 'An operator mines for its own address'] },
      { lane: 'E', kind: 'stays', call: 'Selection.claim(epoch, claimHashes)', by: 'Miner', details: ['claimHash = keccak(epoch, nonce, payout, miner): it shows nothing of the solution', 'As many in one call as the miner has', 'Taken only while mining is open', 'Numbered in the order claims land'], events: ['events SolutionClaimed'] },
      { lane: 'E', kind: 'stays', call: 'Selection.reveal(epoch, solutions, asOperator)', by: 'The miner that claimed them', details: ['Registers with each solution the root of a list of fresh signing keys, one for each draw its credit counts in; the keys stay hidden until they are used', 'The 8 lowest hashes rank (10 in the design)', 'A solution revealed again under an earlier claim takes the place, and the later claim\'s entry loses every place it held', 'Standing as an operator, the 5 lowest hashes under the operators\' target take the list\'s places, as in the design', 'An operator has to be in ChallengeSet\'s register, and its solution over the signers\' target needs no claim: it goes out in this one call, while mining is open', 'An operator place is taken only while the register says its operator can back a request: a free bond share and a circuit to hand out (backedSlot)', 'Each entry is kept as one storage word in a pool of as many words as its list has places, which a later epoch writes over'], events: ['events SolutionRanked, SolutionDisplaced, OperatorRanked'] },
      { lane: 'E', kind: 'stays', title: 'Mining closes, and each place becomes a credit', by: 'Selection, by the clock; finalized when an epoch opens', details: ['No sooner than 10 min after it opened', 'No sooner than the signed epoch ends', 'Reveals are taken for 2 minutes more, and then both lists are final', 'A ranked place is a signer\'s credit, a place on the operators\' list an operator\'s; neither counts for the other', 'Both count in the next 8 draws (1,008 in the design) and then expire', 'The same call names the next draw\'s seed block, 2 blocks ahead (5 in the design)'], events: ['events RankingFinalized, DrawOpened'] },
      { lane: 'E', kind: 'stays', call: 'Selection.fixDrawSeed(header)', by: 'Anyone', details: ['The header of the named block, checked against its hash', 'The seed is that block\'s random value', 'It makes 10 picks (40 in the design), each a place of one of the last 8 rankings with the same chance: keccak(seed, number of the pick)', 'Opens the check-ins for 2 minutes'], events: ['events DrawSeeded'] },
      { lane: 'E', kind: 'stays', call: 'Selection.checkIn(epoch, checkIns)', by: 'The miner of each picked credit', details: ['The first picks checked in for take the 5 seats and then the 5 standby places, in the order of the picks (20 and 10 in the design)', 'With fewer than the seats, the epoch fails as it opens', 'A credit picked twice counts once, at its first pick, and a cancelled one never', 'The first 10 picks come at once; a later one waits, and comes only where one before it stays away', 'Shows the credit\'s key for this draw, with its path to the root and its y coordinate', 'Two picks may show one key: the committee then holds it at both places, and its miner signs for each', 'The signer client checks in from a loop of its own, apart from its signing, and prices a check-in again while it waits'], events: ['events CheckedIn'] },
    ],
  },
  {
    id: '3', title: 'Request a deposit',
    intro: 'A depositor asks to bridge one fixed unit of bitcoin. The request names the coins it will spend, and who receives the token: privately on Aztec by default, or publicly on Ethereum. No bitcoin moves yet. The coins go to Bitcoin only once a committee has signed the transactions that protect them.',
    caption: 'The depositor names its coins, and either a claim hash, for zBTC, private by default, or a recipient address on Ethereum. A private request names no Aztec address: the recipient is named on Aztec when the unit is claimed. Nothing goes to Bitcoin until a committee has signed for the request.',
    edges: [[0, 1, 'request']],
    boxes: [
      { lane: 'O', kind: 'stays', title: 'Choose the coins', by: 'Depositor', details: ['1 to 16 SegWit coins', 'At least 5,000,000 sats, three tickets of 1,320 sats and the fee', 'Change above the dust limit, which the tool always keeps, enough for a child that pulls in a slow deposit'] },
      { lane: 'E', kind: 'temp', call: 'Ceremony.request(claim, data)', by: 'Depositor', details: ['claim: for zBTC the hash of a secret only the depositor knows; for taBTC, aBTC\'s testnet name, the recipient address', 'data: coins, change script, fee, and the flag that picks the token', 'Stores a hash; the queue ID says which queue it joined: the kept queue of private requests, or the open one'], events: ['events DepositRequested'], tags: [
        temp('Stage 5', 'A bid in ETH orders the queue; today it is first come'),
      ] },
    ],
  },
  {
    id: '4', title: 'Open the epoch and sign off-chain',
    intro: 'When an epoch opens, it takes a batch of the waiting requests, gives each request three operators drawn at random and one stocked circuit from each, and the committee signs, ahead of time, every Bitcoin transaction that can later spend each deposit. Normally the seats do this among themselves off-chain. Each seat checks every signature, and then all of them sign once more for the whole batch. The contract checks that one signature, and a blob holds all the others. Then every signer deletes its key, so nobody keeps a key that could move the deposits.',
    caption: 'The usual path. Opening the epoch draws three operators for each request, five in the design, and hands each request one circuit from each of them, so the committee signs over known commitments. The 5 seats sign every message of the batch among themselves, and then give the committee\'s word for it: one signature over a root of what each request mints and over the blob with the batch\'s signatures, made under the committee\'s key before the Taproot tweak, so it can never pass for one of the batch\'s signatures. It takes every seat, so one honest seat is enough to keep a wrong record out. Then the signers delete their keys for the epoch and rewards are paid.',
    edges: [[0, 1, 'opens the batch'], [1, 2, 'BatchOpened'], [2, 3], [3, 4, 'posts'], [4, 5, 'one signature, one blob'], [5, 6, 'complete'], [6, 7]],
    boxes: [
      { lane: 'E', kind: 'open', call: 'Ceremony.advance()', by: 'Helper (anyone)', details: ['Finalizes the ranking and the operator list being mined, and sets both difficulties', 'Takes the epoch\'s committee from its draw', 'Cancels the credits behind the faults of the epoch that ends, and of the one before if that failed, and takes their picks out of the draw', 'Opens mining and the draw for the next epoch', 'Asks ChallengeSet how many queued requests the batch takes, up to 100', 'Up to half the batch from the kept queue, the rest from the open queue, each taking the places the other leaves', 'Numbers the batch\'s requests in one run, the kept queue\'s first', 'An epoch in the first window of credit takes no requests and signs only its heartbeat; a failed epoch\'s batch goes whole to the next'], events: ['events EpochOpened'], tags: [
        plan('Stage 5', 'Whoever sends this is paid from the bid floor once the epoch completes; today the helper is unpaid'),
        open('The size of the per-epoch cap (rule 19), today a fixed 100 requests'),
      ] },
      { lane: 'E', kind: 'open', title: 'Draw the operators', by: 'ChallengeSet, in the same call', details: ['A pick is one live operator credit, each with the same chance, from the opening block\'s random value', 'A request takes picks until it has three different operators that can each back one more: a circuit in stock, at most 5 days old, and a free bond share', 'No operator claims or offers anything; what puts one in or out counts from the opening after the next', 'Picks come 32 at a time. When fewer than half of those on a credit land on an operator that can serve, the batch ends there, and is empty if they are the first', 'At most 900 picks an opening; the requests left wait', 'Each operator hands out the next circuit of its stock, with one share behind it', 'Logged in full and kept as one Merkle root', 'Runs on fixed gas: a fault here gives an empty batch'], events: ['events BatchOpened'], tags: [open('What keeps one party from holding all three operators of a deposit')] },
      { lane: 'O', kind: 'stays', title: 'Work out the epoch', by: 'Every party, from on-chain data', details: ['Committee: the first 5 picks that checked in', 'Key: MuSig2 aggregate; the batch\'s signatures are under its Taproot tweak, the word under the key before it', '9 messages per request, three for each operator, or 1 heartbeat', 'From each request\'s operators and their circuits\' entries, read from the logs'] },
      { lane: 'O', kind: 'open', title: 'Sign over the relay (2 min)', by: 'The 5 seats', details: ['Nonces: 66 bytes per message, and one more nonce for the word', 'Partial signatures: 32 bytes per message', 'Then the word: each seat that has checked every signature and worked out every record signs the root of the records and the blob\'s hash', 'With no deposits, each seat\'s miner signs the heartbeat with its Ethereum address', 'Each post on the relay carries its place\'s BIP-340 signature, so nobody else can post in a seat\'s name'], tags: [open('The off-chain channel for a public testnet; today it is one relay server')] },
      { lane: 'O', kind: 'stays', title: 'Combine', by: 'Helper', details: ['Checks every partial signature', 'Puts every signature in one blob, in order, and after them the hash of each request\'s record', 'Combines the committee\'s one signature over the root and the blob', 'Sends the word at a fee that rises while it waits, up to a cap, and its other calls from a second account where it has one'] },
      { lane: 'E', kind: 'stays', call: 'Ceremony.completeBatch(epoch, root, blobHash, signature, committee)', by: 'Helper (anyone)', details: ['Verifies one BIP-340 signature by the whole committee, under its key before the Taproot tweak, in the transaction that carries the blob', 'committee: each member\'s entry and key, checked against the list its credit registered, and aggregated in the same call', 'Nodes keep the blob for about 18 days; a mint logs its own signatures for good', 'With no deposits, completeIdle(epoch, signatures) takes the miners\' address signatures', 'When the committee gives no word, submitFinal takes all the signatures and verifies each; in stage 2 only once the word\'s head start is over (WORD_FIRST)'], events: ['events BatchSigned, CeremonyCompleted'], tags: [plan('Stage 5', 'Whoever sends this is paid from the bid floor; today the helper is unpaid')] },
      { lane: 'O', kind: 'stays', title: 'Delete the signing keys', by: 'Every miner with live credit', details: ['Each credit\'s key for the epoch, which signs for nothing else', 'A list\'s keys come from a chain of seeds that only runs forward, so a deleted key cannot be made again'] },
      { lane: 'E', kind: 'temp', call: 'Ceremony.claimRewards(epoch, ranks)', by: 'Anyone', details: ['Seat 51, a standby in the ready pool 12, any other standby 7 tAZAD, the test reward token', 'The whole of it goes to the miner that claimed the solution and signs for the place', 'Only while the contracts keep the epoch\'s records, about a week in the design; later epochs write over them'], tags: [temp('Stage 5', 'STUB: StubEmitter mints a test token; the real emitter replaces it')] },
    ],
  },
  {
    id: '4b', title: 'If the off-chain attempt fails: the on-chain round',
    intro: 'If the seats do not finish off-chain in time, the round moves on-chain, where every step has a deadline and the contract checks every post. A signer that misses a deadline or posts something invalid is removed, and a standby takes its seat. It loses the epoch\'s reward and the credit behind its place. If the standbys run out, the epoch fails and its batch goes to the next epoch.',
    caption: 'Starts when the 2-minute off-chain deadline passes with no valid signatures. A nonce phase and a signature phase take 2 minutes each, 10 blocks, and the finish window up to 10 minutes. Every post and check happens on Ethereum, a missed deadline removes a signer, and a standby takes the seat. A completed round ends like phase 4: keys deleted, rewards claimed.',
    edges: [[0, 1], [1, 2], [2, 3, 'posts'], [3, 4, 'a bad post'], [3, 5, 'all valid']],
    boxes: [
      { lane: 'E', kind: 'stays', call: 'postNonces(epoch, round, rank, blobHash)', by: 'The 5 seats and the ready pool, 2 min', details: ['Fresh nonces, in a blob of each place\'s own; the contract keeps the blob\'s hash, for three epochs', 'A post that waits is sent again at a rising fee, up to 0.002 ETH of tips (a client setting)', 'Ready pool: the first 2 of the 5 standbys (3 of 10 in the design)', 'Committee: the 5 best who posted', 'A signer asked who missed it is removed', 'The other standbys do nothing until called', 'Too few: the next standbys are called, as many as are missing and a pool\'s worth more'] },
      { lane: 'E', kind: 'stays', call: 'aggregateKey(epoch, committee)', by: 'Anyone', details: ['Checks each member\'s key against its credit\'s list, and stores the committee key', 'Needed before a partial is accused'] },
      { lane: 'E', kind: 'stays', call: 'postPartialSignatures(epoch, round, rank, blobHash)', by: 'The 5 members, 2 min (10 blocks)', details: ['32 bytes per message, in a blob, priced again while it waits as a nonce post is', 'What the committee\'s word takes goes over the relay', 'A member who misses it is removed'] },
      { lane: 'O', kind: 'stays', title: 'Check every post', by: 'Signers and helper', details: ['Each nonce: two curve points?', 'Each partial: passes BIP-327?'] },
      { lane: 'E', kind: 'stays', call: 'accuseNonce / accusePartialSignature', by: 'Anyone', details: ['Opens the accused item from its blob, and the contract runs the check itself', 'A partial comes with its request\'s draw, its circuits\' entries and the products for its keys, which ChallengeSet checks', 'Upheld: member out, standby in', 'The round is void, and a new nonce phase runs, at the deadline in the signature phase and at once in the finish window: the voided committee posts fresh nonces, and standbys that never signed keep theirs', 'Also for 10 minutes after the epoch failed, which still cancels the credit'] },
      { lane: 'E', kind: 'stays', title: 'The call that completes the epoch, by the end of the finish window (10 min)', by: 'Helper (anyone)', details: ['Same calls and checks as phase 4', 'Taken in the signature phase and the finish window', 'The window is a backstop: valid signatures or a proven accusation end it at once', 'In stage 2 the committee\'s word has the window\'s first quarter; the long way, submitFinal, comes only after it', 'Nothing valid in time: the epoch fails', 'A failed batch moves to the next epoch, with the same operators and circuits'] },
    ],
  },
  {
    id: '5', title: 'Deposit on Bitcoin and mint',
    intro: 'With the signatures public, the depositor checks everything itself and only then sends its bitcoin to the committee\'s key, with a small ticket for each of its operators. Once the deposit has enough confirmations, anyone proves it to the portal on Ethereum, which mints on the record the committee gave its word for: the public token on Ethereum, or a message to Aztec that lets whoever knows the request\'s secret claim the private token there.',
    caption: 'The depositor checks the committee\'s signatures for its own transactions, then sends the coins with a ticket for each of its three operators. For an hour after the epoch nothing mints, ten minutes on the testnet runs. In that time anyone who finds a record wrong can have the portal work that deposit out in full, and from then on only what the portal found can mint. After it, anyone proves the deposit to the portal with its record, and the portal mints. The depositor\'s tool reports a deposit spent on Bitcoin before it minted, and does not mint it. For a private request the portal sends a mint message to Aztec through its gate, and whoever holds the request\'s secret claims the unit there in private. That path ran on Aztec\'s public testnet, with the bridge on Sepolia and the deposit on signet.',
    edges: [[0, 1, 'a wrong record'], [0, 2, 'signs, sends'], [2, 3, 'block header'], [3, 4, 'proof + record'], [4, 5, 'mint message']],
    boxes: [
      { lane: 'O', kind: 'stays', title: 'Verify everything (rule 8)', by: 'Depositor', details: ['The draw: its seed block\'s header, its picks, every check-in, and the rankings the credits came from, all worked out again', 'The rankings are rebuilt by the contract\'s own rule, replayed over the reveals in the order of the log', 'The committee\'s key, from the keys those check-ins showed', 'Its operators and circuits, from BatchOpened and the circuit check\'s logs', 'Its 9 signatures, in the epoch\'s blob, and its record under the root the committee signed', 'Where the record is not there, it has the portal work the deposit out before it pays', 'Keeps the batch\'s blob on disk before it pays, so it can mint where no beacon node serves the blob', 'Not built yet: downloading its circuits\' tables from Celestia and checking them against the entries, which the spec has the tool do'] },
      { lane: 'E', kind: 'stays', call: 'ChallengePortal.check(deposit, context, signatures)', by: 'Anyone, in the check window after the epoch, an hour (10 minutes on the testnet runs); the helper always', details: ['The second check: works the deposit out in full and verifies its 9 signatures', 'context: the request\'s operators and circuits, its circuits\' entries and the products for its keys', 'The record it finds is then the only one that can mint', 'refuse(deposit, context, index, r, s, opening) shows a signature in the blob that does not hold: the request never mints', 'A request that is checked or refused touches no other'], events: ['events DepositChecked, DepositRefused'] },
      { lane: 'B', kind: 'stays', title: 'Deposit transaction', by: 'Depositor signs and sends', details: ['out 0: 5,000,000 sats to the committee key', 'out 1: OP_RETURN claim + request ID', 'outs 2 to 4: a 1,320-sat ticket per operator, holding its claim connector and the three coins a proof spends', 'out 5: change, if any', 'A ticket waits one block, so until the deposit confirms only its change can be spent', 'Sent right after the signing, never in the last three days before the deadline', 'A child of its change pulls in a slow deposit; one still unconfirmed with a day left is cancelled'] },
      { lane: 'E', kind: 'temp', call: 'StubHeaderSource.vouch(header, height)', by: 'Relayer, every block', details: ['One trusted key vouches for each header'], tags: [temp('Stage 4', 'A Bitcoin light client on Ethereum')] },
      { lane: 'E', kind: 'temp', call: 'ChallengePortal.mint(id, epoch, record, signatures, proof, inclusion)', by: 'Anyone, once the check window is over', details: ['record: the claim, the deposit\'s transaction, its operators, its other transactions and its 9 signatures', 'Proven under the root the committee signed, or the one the check found', 'Merkle proof with 6 confirmations', 'Logs the 9 signatures, which the operators claim with', 'A public request: mints 0.05 taBTC to the claim address', 'A private request: AztecGate sends Aztec a mint message for one unit under the claim hash', 'Only until a week after the epoch completes; then the request\'s operators free their bond shares with releaseLapsed', 'Every minter reads the record the portal holds and mints on that one', 'The depositor\'s tool reports a deposit whose coin was spent before it minted, and does not mint it', 'A challenger mints a deposit nobody has minted a day before its deadline'], events: ['events DepositSigned, Minted, MintSent'], tags: [
        temp('Stage 4', 'aBTC\'s own contract, with the conversions to and from zBTC, in place of the stand-in that mints taBTC today'),
      ] },
      { lane: 'A', kind: 'stays', call: 'FeeReserve.claim(recipient, secret, index)', by: 'Whoever holds the secret', details: ['The mint message carries the claim hash from the request', 'Showing the secret behind it claims one unit of zBTC in a private transaction', 'The recipient is named here, so no Aztec address appears on L1', 'Free: the fee reserve pays the Aztec fee'] },
    ],
  },
  {
    id: '6', title: 'Withdraw: the user gets bitcoin',
    intro: 'To get bitcoin back, a user locks one unit of the token on Ethereum, or burns it privately on Aztec. An operator reserves the request with a bond and pays the user from its own bitcoin first, and anyone then proves the payment, which burns the locked tokens. The user is paid before any deposit is touched. A request no operator holds can be cancelled, and a private one\'s unit goes back to Aztec.',
    caption: 'The user locks one token unit on Ethereum. An operator reserves the request with a bond, naming the deposit it will claim, pays the user from its own coins on Bitcoin, and anyone proves the payment, which burns the locked tokens. The user is paid before anyone touches a deposit. A zBTC holder burns the unit in private on Aztec instead. The burn posts what it names in a public log, an operator that finds it there brings it to the desk as a private request and reserves it in the same call, and the user\'s own tool brings it only if no operator has after half an hour. Private requests are served before public requests at their fee or lower. While no reservation holds it, the holder of its cancel key may cancel it, and the unit goes back to Aztec.',
    edges: [[0, 1, 'burn message'], [1, 2, 'open withdrawal'], [2, 3, 'pays'], [3, 4, 'block header'], [4, 5], [5, 6, 'paid']],
    boxes: [
      { lane: 'A', kind: 'stays', call: 'FeeReserve.burn(from, script, length, fee, secret, nonce)', by: 'User', details: ['Burns one unit of zBTC in a private transaction', 'Names the Bitcoin address to pay and the fee', 'Carries two hashes of a new secret: the refund hash, the SHA-256 of its cancel key, and Aztec\'s hash of the secret', 'Reaches L1 as an L2-to-L1 message', 'Posts the same values in a public log, so anyone can find the burn and bring it', 'Sends the burner an encrypted record, so a wallet restored from the seed gets the burn back', 'Free: the fee reserve pays the Aztec fee', 'A refund, after a cancel or with the bonds a paid request collected, is claimed here with the secret: claim_refund'] },
      { lane: 'E', kind: 'temp', call: 'WithdrawalDesk.requestWithdrawal(script, fee)', by: 'User', details: ['Locks 0.05 taBTC', 'Pays out 5,000,000 sats minus the fee', 'cancelWithdrawal(id) while not reserved', 'For zBTC: requestPrivateWithdrawal(script, fee, hashes, proof, place), by anyone, takes the burn from Aztec\'s outbox and places it in the fee-sorted waiting list', 'Operators bring the burns they find in the public log with requestPrivateWithdrawalAndReserve, which also reserves the request for them; the user\'s tool brings its own burn only after half an hour', 'cancelPrivateWithdrawal(id, cancelKey) while not reserved, or cancelBurn for a burn nobody brought: the unit and any collected bonds go back to Aztec'], events: ['events WithdrawalRequested, PrivateWithdrawalRequested'], tags: [temp('Stage 4', 'aBTC\'s own contract in place of the stand-in that mints taBTC today; the withdrawal itself stays as it is')] },
      { lane: 'E', kind: 'stays', call: 'WithdrawalDesk.reserve(id, depositTxid)', by: 'Operator', details: ['Posts a bond of 0.25% of the unit, 12,500 sats', 'Names a deposit it serves, which it will claim, and holds it', 'Payment due, with 6 confirmations, 12 Bitcoin blocks after the tip, more when the tip was old, never sooner than an hour', 'Refused while the tip is over an hour old', 'One that lets it lapse can never reserve that request again', 'A public request waits while a private one at its fee or a higher one waits', 'An operator unwinds its own aBTC with requestWithdrawalAndReserve, which locks the unit and reserves it in one call', 'The operator client reserves a deposit only while Bitcoin shows its coin unspent and no other claim on it can still pay out'], events: ['events WithdrawalReserved'], tags: [plan('Stage 5', 'The operator also locks the bridge fees in aBTC with its reservation')] },
      { lane: 'B', kind: 'stays', title: 'Payment transaction', by: 'Operator, from its own coins', details: ['Pays the user\'s script', 'OP_RETURN: a 32-byte tag naming the withdrawal, the operator, the chain and the desk', 'Version 3: while it is unconfirmed, the one child anyone may hang on it is at most 1,000 virtual bytes, so the user cannot make replacing it dear', 'Its fee is raised from the last block that still keeps the bond; past the last block that can still be proven, its coins are taken back'] },
      { lane: 'E', kind: 'temp', call: 'StubHeaderSource.vouch(header, height)', by: 'Relayer, every block', details: ['As in phase 5'], tags: [temp('Stage 4', 'A Bitcoin light client on Ethereum')] },
      { lane: 'E', kind: 'stays', call: 'WithdrawalDesk.provePayment(id, operator, payment, inclusion)', by: 'Anyone', details: ['Checks the amount, the tag and the proof, with 6 confirmations', 'Burns the locked tokens and makes the match of operator, deposit and withdrawal final', 'On time the bond returns; in the 6 blocks of grace it goes to the user', 'A payment mined too late for its confirmations can be shown in its block with showPayment, by anyone, once: the reservation gets 6 more blocks', 'With no proof by then the reservation is abandoned: half the bond goes to the user and half to the reserve, and the request reopens; anyone may settle that with settleAbandoned', 'A payment proven later, or made by an operator with no reservation, never counts, and a payment counts for one withdrawal only'], events: ['events WithdrawalPaid, MatchFinal, PaymentShown, ReservationAbandoned'] },
      { lane: 'O', kind: 'stays', title: 'Check the payment', by: 'User', details: ['On its own Bitcoin node', 'Amount and tag must match'] },
    ],
  },
  {
    id: '7', title: 'Repay the operator: an unchallenged claim',
    intro: 'An operator that paid a withdrawal takes back the deposit its payment is matched to, through transactions the committee signed in advance. Its claim carries no proof. If nobody challenges it within the first wait, about two days, the quick payout gives it the deposit, and proving that payout on Ethereum releases the operator\'s bond shares for it.',
    caption: 'The operator takes the deposit its paid withdrawal is matched to, through the transactions the committee pre-signed. A claim carries no proof. If nobody challenges it, the quick payout pays the operator after the first wait, and anyone proves the payout to the portal, which frees that operator\'s bond share. A claim with no paid withdrawal matched to it is challenged (phase 7b).',
    edges: [[0, 1, 'confirmed'], [1, 2, 'no challenge'], [2, 3, 'confirmed']],
    boxes: [
      { lane: 'B', kind: 'stays', title: 'Claim transaction, no proof', by: 'Operator', details: ['Spends its ticket into the claim connector, the three proof coins and an empty anchor', 'Pays no fee: a child of the anchor pays it', 'Its block starts the first wait: 288 blocks, about two days'] },
      { lane: 'O', kind: 'stays', title: 'Check the claim', by: 'Challengers, anyone', details: ['Challengers find every deposit and claim on Bitcoin, minted or not, reading each block once', 'Does the portal match this deposit and operator with a paid withdrawal?', 'A deposit not yet minted: the challenger mints it first, since the portal shows a claim only on a minted deposit', 'If not, show the claim to the portal (showClaim), after which its operator can reserve no withdrawal with this deposit, then challenge it (phase 7b)', 'A reservation of that operator\'s that already holds the deposit is let run out, if it can before half the first wait; the challenge goes out by then in any case', 'A claim someone else challenged first is followed all the same, once that challenge is in a block: that party may be the claiming operator', 'Once a spend of the deposit is in a block, no claim on it is challenged', 'The operator matched to the deposit should challenge any other operator\'s claim on it: if that claim pays out, the loss is its own'] },
      { lane: 'B', kind: 'stays', title: 'Quick payout', by: 'Operator, if nobody challenges', details: ['After the first wait', 'Spends the deposit and the claim connector, and pays both to the operator', 'One committee signature, on the deposit', 'Pays no fee: a child of the anchor pays it'] },
      { lane: 'E', kind: 'stays', call: 'ChallengePortal.proveSpend(depositTxid, transactions, spend, inclusion)', by: 'Anyone', details: ['A spend of a minted deposit, with 6 confirmations', 'The payout of the operator matched to it frees that operator\'s bond share, and at once those of the operators nobody showed a claim of', 'A shown claim\'s share is freed 18 days later (releaseShares), while its failure can still be proven', 'Any other spend is a theft: that operator\'s share goes to the reserve, which burns tokens to keep the bridge backed', 'A paid withdrawal takes another deposit, with matchDeposit, only where the committee\'s keys stole its own or its payment was proven after the theft'], events: ['events DepositSpent, DepositStolen'] },
    ],
  },
  {
    id: '7b', title: 'A challenged claim: proof, then cancel or payout',
    intro: 'Anyone who sees a claim with no paid withdrawal behind it can challenge it on Bitcoin. The operator must then post its proof, and anyone holding its circuit runs the circuit on it: a false proof gives up a secret that cancels the payout. A claim with no proof in time is closed by a timeout. Either way the deposit is freed for another operator, and the operator\'s bond share goes to the address the challenge named. An operator that had paid a withdrawal for the deposit keeps its share, but its payment gets no other deposit, so it answers a challenge with its proof.',
    caption: 'A challenge makes the operator post its proof on Bitcoin, and anyone holding its circuit can then cancel a false one. A challenged claim with no proof by the deadline is closed by a timeout that anyone can send, with no signature. After a cancel or a timeout the portal frees the deposit for another operator and pays the operator\'s share of the bond to the address the challenge named, or gives it back to an operator that had paid. Operators and a challenger, each a process of its own, have run every case on regtest with a local chain: a false claim cancelled, claims with no proof timed out, one of them from an operator that lost its circuit\'s seed, an honest claim paid by the slow payout, a circuit that fails to evaluate, and a challenger too late. On regtest a real SP1 proof of the reduced proof program, made on a GPU, answered a challenge and the honest claim was paid. On public signet the cases ran up to the proof transaction, which signet\'s miner does not take, and the rounds that post one ran on testnet4, where the honest claim was paid and the alarm and the late claim were proven thefts, as planned. A round of its own there answered a challenge with a real SP1 proof made on a rented GPU, and the slow payout repaid the operator. It was made twice, the second time on 21 and 22 December 2026 with the draws from credit and the changes of step 7aa. In the public rehearsal on Sepolia with signet, a false claim and an early claim were each challenged, timed out and their failures proven, and a false claim left unchallenged was proven a theft once its payout went out.',
    edges: [[0, 1, 'challenged'], [1, 2, 'labels'], [2, 3, 'nothing, after the wait'], [2, 4, 'a secret'], [4, 5, '144 confirmations']],
    boxes: [
      { lane: 'B', kind: 'open', title: 'Challenge transaction', by: 'Challenger, with its own coins', details: ['Spends the claim connector, so the quick payout can never be mined', 'Burns 15,000 sats and names the address to repay', 'One committee signature, for that input and output; the challenger adds the rest', 'Only a challenge in a block counts: the challenger keeps one waiting or mined, sends its own again at twice the fee rate whenever none stands, and pays its cap, 100 sat/vB by default, with 3 blocks of the first wait left'], tags: [open('Whether the burn is the right size')] },
      { lane: 'B', kind: 'temp', title: 'Proof transaction', by: 'Operator', details: ['Reveals a hash preimage for each of the 2,032 bits of its proof, and the key to its encrypted tables', 'Three inputs; 46,055 virtual bytes with 32-byte hashes, measured on regtest', 'Makes the proof connector and starts the second wait', 'Due 2,016 blocks, about two weeks, after the first wait ends, or anyone closes the claim with a timeout'], tags: [temp('Stage 3', 'A proof of the reduced proof program shows the burn and the payment, with one trusted key vouching that the Ethereum state it reads is final; stage 3 proves that too. Two rounds on testnet4 proved it for real; the other testnet runs prove a stand-in claim program')] },
      { lane: 'O', kind: 'stays', title: 'Run the circuit', by: 'Anyone holding the operator\'s circuit', details: ['On the revealed labels and the decrypted tables', 'An invalid proof gives up a secret', 'A valid proof gives up nothing', 'A circuit that fails to evaluate gives up nothing either, and raises an alarm'] },
      { lane: 'B', kind: 'stays', title: 'Slow payout', by: 'Operator, if the proof was valid', details: ['After the second wait: 1,008 blocks, about a week', 'Spends the deposit and the proof connector', 'One committee signature, on the deposit', 'Proven with proveSpend, as in phase 7'] },
      { lane: 'B', kind: 'stays', title: 'Cancel transaction', by: 'Challenger', details: ['Spends the proof connector with the secret', 'No committee signature', 'The slow payout can never be mined'] },
      { lane: 'E', kind: 'stays', call: 'proveFailedClaim(depositTxid, place, transactions, failure)', by: 'Anyone, at ChallengePortal', details: ['The challenge, then the cancel or the timeout, each with 144 confirmations', 'Each is known by the coin it spends', 'The operator\'s share of the bond goes to the address the challenge named, or to the reserve', 'An operator whose payment was proven before its claim was shown keeps its share, and the challenger gets nothing', 'On a spent deposit, only for a claim shown before the spend, with a challenge mined no later than the spend', 'The deposit is free for another operator', 'A paid withdrawal behind the failed claim gets no other deposit, unless this one is stolen'], events: ['events ClaimFailed'] },
    ],
  },
];

const light = `--bg: #f3f4f7; --fg: #15171c; --fg-soft: #343946; --muted: #5c6274; --line: #c3c8d3; --surface: #ffffff;
      --lane-O: #eaecf0; --lane-E: #e7ecfa; --lane-B: #fbefe1; --lane-A: #e4f3ee;
      --eth: #3a4fae; --btc: #a8560a; --temp: #b01f4e; --temp-bg: #fbe2ea; --open: #7d5300; --open-bg: #f6ecd0;
      --plan: #0b6553; --plan-bg: #d6efe8;`;
const dark = `--bg: #0f1116; --fg: #e9ebf0; --fg-soft: #c6cad5; --muted: #99a0b2; --line: #3b404d; --surface: #181b22;
      --lane-O: #14171d; --lane-E: #141a2b; --lane-B: #21180e; --lane-A: #0f211c;
      --eth: #9aaaf4; --btc: #f0a54e; --temp: #ff85a9; --temp-bg: #3b1724; --open: #efc15a; --open-bg: #352a10;
      --plan: #5fd0b8; --plan-bg: #0f2f29;
      color-scheme: dark;`;

// The charts are shown as images, which load no web fonts, so each family falls back to fonts
// found on most machines.
const css = `
  svg {
    ${light}
    --font-display: "Space Grotesk", "Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif;
    --font-body: "Inter", "Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif;
    --font-mono: "JetBrains Mono", ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, monospace;
  }
  @media (prefers-color-scheme: dark) {
    svg { ${dark} }
  }
  text { font-family: var(--font-body); }
  .frame { fill: none; stroke: var(--line); stroke-width: 1; }
  .surface { fill: var(--surface); }
  .lane-O { fill: var(--lane-O); }
  .lane-E { fill: var(--lane-E); }
  .lane-B { fill: var(--lane-B); }
  .lane-A { fill: var(--lane-A); }
  .lane-rule { stroke: var(--line); stroke-width: 1; }
  .lane-name { font-family: var(--font-display); font-weight: 600; font-size: 14px; fill: var(--fg); }
  .lane-name-E { fill: var(--eth); }
  .lane-name-B { fill: var(--btc); }
  .lane-name-A { fill: var(--plan); }
  .lane-sub { font-family: var(--font-body); font-size: 11px; fill: var(--muted); }
  .edge { fill: none; stroke: var(--muted); stroke-width: 1.4; }
  .arrowhead { fill: var(--muted); }
  .edge-label { font-family: var(--font-body); font-size: 11px; font-style: italic; fill: var(--muted); paint-order: stroke; stroke: var(--bg); stroke-width: 4px; stroke-linejoin: round; }
  .box { fill: var(--surface); stroke: var(--line); stroke-width: 1.2; }
  .box-temp { stroke: var(--temp); stroke-width: 1.5; stroke-dasharray: 7 4; }
  .box-open { stroke: var(--open); stroke-width: 1.5; stroke-dasharray: 2 3; }
  .box-plan { stroke: var(--plan); stroke-width: 1.5; stroke-dasharray: 11 3 2 3; }
  .box-title { font-family: var(--font-display); font-weight: 600; font-size: 13.5px; fill: var(--fg); }
  .box-call { font-family: var(--font-mono); font-weight: 500; font-size: 11.5px; fill: var(--fg); }
  .box-by { font-family: var(--font-body); font-size: 10.5px; fill: var(--muted); }
  .box-detail { font-family: var(--font-body); font-size: 11.5px; fill: var(--fg-soft); }
  .box-event { font-family: var(--font-mono); font-size: 10.5px; fill: var(--muted); }
  .pill-temp { fill: var(--temp-bg); }
  .pill-open { fill: var(--open-bg); }
  .pill-plan { fill: var(--plan-bg); }
  .pill-text { font-family: var(--font-mono); font-weight: 500; font-size: 10px; letter-spacing: 0.04em; }
  .pill-text-temp { fill: var(--temp); }
  .pill-text-open { fill: var(--open); }
  .pill-text-plan { fill: var(--plan); }
  .note { font-family: var(--font-body); font-size: 10.5px; }
  .note-temp { fill: var(--temp); }
  .note-open { fill: var(--open); }
  .note-plan { fill: var(--plan); }
  .key-head { font-family: var(--font-mono); font-size: 11px; letter-spacing: 0.08em; fill: var(--muted); }
  .key-label { font-size: 13px; fill: var(--fg); }
`.replace(/\/\*[^*]*\*\//g, '').replace(/\s+/g, ' ').trim();

// One standalone SVG file: its own styles, a title for screen readers, and rounded corners with a
// thin frame.
function svgFile(width, height, label, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${esc(label)}">
<title>${esc(label)}</title>
<style>${css}</style>
<defs><clipPath id="corners"><rect width="${width}" height="${height}" rx="10"/></clipPath></defs>
<g clip-path="url(#corners)">${body}</g>
<rect class="frame" x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="9.5"/>
</svg>
`;
}

// The key to the charts: how a step is outlined, the tags inside a step, and the color of each lane.
function drawKey() {
  const width = 874;
  const height = 210;
  const out = [`<rect class="surface" width="${width}" height="${height}"/>`];
  const head = (x, y, text) => `<text class="key-head" x="${x}" y="${y}">${esc(text)}</text>`;
  const label = (x, y, text) => `<text class="key-label" x="${x}" y="${y}">${esc(text)}</text>`;
  const swatch = (cls, x, top) => `<rect class="${cls}" x="${x + 1}" y="${top + 1}" width="32" height="16" rx="4"/>`;
  const steps = [
    ['box', 'Built, and stays as it is'],
    ['box box-temp', 'Built as a stand-in that a later stage replaces'],
    ['box box-open', 'Built, but will change in a way not yet decided'],
    ['box box-plan', 'Planned for a later stage, not built yet'],
  ];
  const tags = [
    ['temp', 'Temporary · Stage 4', 'replaced in that stage'],
    ['plan', 'Added · Stage 4', 'added in that stage'],
    ['open', 'Open decision', 'not settled'],
  ];
  const lanes = [['lane-O', 'Off-chain'], ['lane-E', 'Ethereum'], ['lane-B', 'Bitcoin'], ['lane-A', 'Aztec']];
  out.push(head(18, 30, 'STEPS'));
  steps.forEach(([cls, text], i) => { const top = 44 + i * 26; out.push(swatch(cls, 18, top), label(62, top + 14, text)); });
  out.push(head(470, 30, 'TAGS INSIDE A STEP'));
  tags.forEach(([kind, pill, text], i) => {
    const top = 44 + i * 26;
    const w = Math.ceil(14 + pill.length * 6.45);
    out.push(`<rect class="pill-${kind}" x="470" y="${top + 1.5}" width="${w}" height="15" rx="7.5"/><text class="pill-text pill-text-${kind}" x="477" y="${r(top + 12.7)}">${esc(pill)}</text>`, label(480 + w, top + 14, text));
  });
  out.push(head(470, 148, 'LANES'));
  lanes.forEach(([cls, text], i) => { const x = 470 + (i % 2) * 200; const top = 162 + Math.floor(i / 2) * 26; out.push(swatch(cls, x, top), label(x + 44, top + 14, text)); });
  return svgFile(width, height, 'How to read the charts: how each step is outlined, the tags inside a step, and the color of each lane', out.join(''));
}

const code = (s) => `\`${s}\``;

// The page's own text, in Markdown.
const LEAD = `Every step from a deposit request to the operator being repaid for a withdrawal it paid, placed in the lane where it happens: off-chain, on Ethereum, on Bitcoin, or on Aztec. Each phase opens with a short account of what happens in it and why. Each step names the call or transaction, who sends it, and the data it carries. Tags inside a step say what a later stage replaces or adds, and what is still undecided.`;

const DEFAULTS = `The charts show stage 2 as it is built. It runs whole on Bitcoin regtest with a local Ethereum chain, and it has run in rounds on public testnets: Sepolia, the default, or Hoodi for Ethereum; signet for Bitcoin, or testnet4 for the rounds that post a proof transaction, which signet's miner does not take; Celestia's Mocha; and Aztec's testnet. Its newest parts, the draws of signers and operators from credit and the committee's one signature for a batch (steps 7j to 7y), ran there in the rehearsal of 18 and 19 December 2026. With the changes of step 7aa they ran on Sepolia and testnet4 on 21 and 22 December, in one round: a deposit, and an honest claim that was challenged and paid on a real proof. The rule of step 7ab, one claim for each payment, has run on local chains only. Numbers are the deploy settings for the public testnets: 5 seats and 5 standbys with 2 of them in the ready pool, 8 ranked places an epoch whose credit counts in 8 draws, 10 picks a draw, an off-chain attempt, a nonce phase and a signature phase of 2 minutes each and a finish window of up to 10 minutes, operator lists of 5 places, 3 operators for each request, a deposit unit of 0.05 BTC (5,000,000 sats), and 9 signatures per request, three for each operator. The design's sizes stand beside them where they differ: 20 seats and 10 standbys with 3 in the pool, 10 ranked places and 5 operator places an epoch whose credit counts for a week, 40 picks a draw, and 5 operators and 15 signatures for each request. The testnet runs use shorter waits of their own, and the regtest runs waits of a few blocks. Stage 1 ran on signet and Hoodi with a unit of 0.01 BTC. Later-stage and open items follow ${code('SPEC.md')} as of 29 December 2026.`;

const TOKENS = [
  ['zBTC', `Private, on Aztec, the default. tzBTC on testnets; its contract carries no name or symbol on chain, so this page calls it zBTC throughout`],
  ['aBTC', `Public, on Ethereum, beside zBTC, as settled. Minted and withdrawn today as taBTC, its testnet name, from a stand-in contract: the conversions to and from zBTC come in stage 4, and the stand-in's free first-bond mint goes in stage 5`],
];

const LANE_NOTES = [
  ['Off-chain', `miners, signers, the relay, helper programs`],
  ['Ethereum', `contract calls, on Sepolia for testnet runs, or Hoodi`],
  ['Bitcoin', `transactions, on signet or testnet4 for testnet runs`],
  ['Aztec', `the private token. Drawn only in the phases where it acts. Built, and run on Aztec's public testnet with the bridge on Sepolia`],
];

// The roadmap, one line for each stage, as SPEC.md section 2.6 has it.
const ROADMAP = [
  ['Stage 1, built', `the mined committee: mining for seats, the signing ceremony and the deposit. Its withdrawal path was a stub, which stage 2 replaces`],
  ['Stage 2, built and run on public testnets', `the withdrawal path, where garbled circuits judge a challenged claim`],
  ['Stage 3', `the whole proof program, which also proves that the Ethereum state it reads is final`],
  ['Stage 4', `the token on Aztec with its public twin on Ethereum, and a Bitcoin light client on Ethereum`],
  ['Stage 5', `a public testnet, with miners, operators and challengers from outside the project`],
  ['Stage 6', `review, audits, mainnet`],
];

const SETTINGS = `Settings, not code, and a file in \`settings/\` changes them for a deployment (\`docs/settings.md\`): the design moves from 5 seats and 5 standbys, 2 of them in the ready pool, to 20 and 10 with 3 in the pool; from 8 ranked places and a credit window of 8 epochs to 10 and 1,008; from 10 picks a draw to 40; and from 3 operators for each request to 5. The phases are the same in both: 2 minutes each for the off-chain attempt, a nonce phase and a signature phase, and a finish window of up to 10 minutes. The operators' list has the design's 5 places an epoch already. These are the public testnets' figures; a local run keeps a window of 2 epochs and a longer operators' list. The claim's waits, two days, a week and two weeks, are the starting figures; the regtest runs use a few blocks, the signet run an hour, an hour and two hours, and the testnet4 run eight times those.`;

const phases = PHASES.map(drawPhase);
const nav = [
  ...phases.map((_, i) => { const p = PHASES[i]; return `- [Phase ${p.id} · ${md(p.title)}](#phase-${p.id})${p.stamp ? ` · *${md(tagLabel(p.stamp))}*` : ''}`; }),
  '- [Roadmap](#roadmap)',
  '- [Settings](#settings)',
].join('\n');

const page = `<!-- Written by azad-bridge-flow.mjs beside this file, with the charts in ${CHARTS}/. Edit that file and run \`node docs/azad-bridge-flow.mjs\`: an edit made here is lost on the next run. -->

# Azad Bridge Flow

*Mined committee prototype · stage 2*

${LEAD}

${DEFAULTS}

## How to read the charts

![The key to the charts: step outlines, tags and lane colors](${CHARTS}/key.svg)

**Tokens**

${TOKENS.map(([name, text]) => `- ${code(name)}: ${text}`).join('\n')}

**Lanes**

${LANE_NOTES.map(([name, text]) => `- **${name}:** ${text}`).join('\n')}

## Phases

${nav}

${phases.map((p) => p.page).join('\n\n')}

<a id="roadmap"></a>

## Roadmap

${ROADMAP.map(([name, text]) => `- **${name}:** ${text}`).join('\n')}

Prototype 1, the current target, cuts across the stages: every part that is new in this design works, and the rest may stay a stand-in, labeled as a stub. ${code('SPEC.md')} section 2.7 lists both.

<a id="settings"></a>

## Settings

${SETTINGS}
`;

mkdirSync(CHART_DIR, { recursive: true });
const written = new Set();
const put = (file, text) => { writeFileSync(join(CHART_DIR, file), text); written.add(file); };
put('key.svg', drawKey());
for (const p of phases) put(p.file, p.svg);
// A phase taken out of PHASES leaves no chart behind.
for (const file of readdirSync(CHART_DIR)) if (file.endsWith('.svg') && !written.has(file)) rmSync(join(CHART_DIR, file));
writeFileSync(PAGE, page);
console.log(`Wrote ${PAGE} and ${written.size} charts in ${CHART_DIR}`);
