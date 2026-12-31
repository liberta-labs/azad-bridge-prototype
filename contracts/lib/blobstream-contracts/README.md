# Celestia's Merkle checks from `blobstream-contracts`

The Solidity checks of Celestia's Merkle trees that the upload checker in `src/CircuitCheck.sol`
uses: the binary tree of RFC 6962, over which a block's data root and a range of data roots are
made, and the namespaced Merkle tree of a block's rows. `src/StubBlobstream.sol` checks a data
root's path to the root of its range with the same code.

The files are Celestia's own, from `celestiaorg/blobstream-contracts` at commit
`60e0c0a949b52aacd7b84b82cedb6d706f1e2584`, copied unchanged with the folder layout of their `src/`.
Celestia has deprecated that repository in favour of SP1 Blobstream, and these libraries are the
part of it this project needs. Apache License 2.0, in `LICENSE`.

| File | What it is |
|---|---|
| `src/DataRootTuple.sol` | A Celestia block's height and data root, the leaf of a range's tree |
| `src/IDAOracle.sol` | The interface a light client of Celestia's data roots answers: is this tuple in the range at this nonce |
| `src/lib/tree/binary/*.sol` | RFC 6962 proofs: one leaf's path, and a run of leaves' |
| `src/lib/tree/namespace/*.sol` | Namespaced Merkle tree nodes, their hashing and their proofs, of a leaf or of an inner node |
| `src/lib/tree/Constants.sol`, `Types.sol`, `Utils.sol` | The leaf and node prefixes, the namespace type and the parity namespace, and path lengths |

Not copied: `Blobstream.sol`, the deprecated light client with an owner, and
`lib/verifier/DAVerifier.sol`, whose checks of a row take the tree's size from the proof without
checking that it is a power of two.

SHA-256 of the files as copied, with LF line endings:

```
c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4  LICENSE
b5b8a69578ce174fe638d7060587bd208547e69d8fdee02fdb83bce3af1c9b40  src/DataRootTuple.sol
29659f5d7c2e82ed7f9d7bad6a3819caba21dd4ee2c365b9a1a773966dda125c  src/IDAOracle.sol
bcd34209c910ced348b7629270ebc1090c5f1bfd042768fc6a0accf68e7d3b9a  src/lib/tree/Constants.sol
899103f6ff640c579163e551e407f36115ef67c49704e77cd9c884ca52b705cc  src/lib/tree/Types.sol
7fa4cbf3da958c2019ee8630dd78eda115b06d6749928a5e85604167a1e18768  src/lib/tree/Utils.sol
1c3cdbc9e2d9089b8c9124129fa159a26282c549cf929ccfbb50850fab2e17df  src/lib/tree/binary/BinaryMerkleMultiproof.sol
8fa7057f2e4aafa77bdd7e25a05dbf76ad8b33c982800d646472a11f7b99f55d  src/lib/tree/binary/BinaryMerkleProof.sol
43b85b4024548985b6bc267005d9ce7afb6a1b009b2f580a4c472763506dfff6  src/lib/tree/binary/BinaryMerkleTree.sol
8c9eec4408af0aea27edf65a9be9beb840f663f8a41e0294883128fb8680596d  src/lib/tree/binary/TreeHasher.sol
179f5c6f3feac94f1e4106b815411f4012c7ac314911adc161c7d62491d25756  src/lib/tree/namespace/NamespaceMerkleMultiproof.sol
7df264db06991ca479e809ea5710d2289c63561f3f316080e61643333bd1b5d5  src/lib/tree/namespace/NamespaceMerkleProof.sol
aed2623cae21b9d5d0f48917b8896acc780fc203c95e8bb222319d59563f2318  src/lib/tree/namespace/NamespaceMerkleTree.sol
d7e7c622ba6d9effaa887267c6fa7229846ba44a3ccb5645eb47244397bbb1ce  src/lib/tree/namespace/NamespaceNode.sol
d894b615d9e0067eda9c6f0ff0dc6c35cfa31d5220d3577c7776564082c48bbf  src/lib/tree/namespace/TreeHasher.sol
```
