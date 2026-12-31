// Prints the IDs of the two circuits whose proofs the stage 2 step 5 regtest run reveals
// (src/stage2Step5.ts), as the prover's `claim` job takes them: the honest claim's circuit, then
// the one the false claim's proof is made for. CIRCUIT_PROGRAM names the circuit program.
import { circuitProgram } from '../circuitProgram.ts';
import { provenIds } from '../stage2Step5.ts';

const ids = await provenIds(circuitProgram());
console.log(`${ids.honest} ${ids.falseClaim}`);
