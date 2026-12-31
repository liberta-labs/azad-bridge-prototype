// Command celestia-vectors writes the test values that the bridge's own Celestia code is checked
// against. Every value comes from Celestia's Go libraries: go-square cuts blobs into shares, lays out
// a block's square and works out commitments, nmt builds the namespaced Merkle trees, and rsmt2d
// extends a square with Leopard Reed-Solomon codes. Two pieces here are not taken from those
// libraries, because Celestia keeps them elsewhere: the binary Merkle tree of RFC 6962, which
// Celestia takes from CometBFT (merkle.HashFromByteSlices) for its data roots and commitments, and
// the tree that feeds a block's rows and columns to nmt the way celestia-app's pkg/wrapper does.
//
// Run it from this folder with the repository's root as the argument:
//
//	go run . ../../../..
//
// It writes test/vectors/celestia/commitments.json and test/vectors/celestia/stand-in-block.json
// for the Rust code, and contracts/test/fixtures/celestia-block.json for the contracts.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/bits"
	"os"
	"path/filepath"

	square "github.com/celestiaorg/go-square/v2"
	"github.com/celestiaorg/go-square/v2/inclusion"
	"github.com/celestiaorg/go-square/v2/share"
	"github.com/celestiaorg/go-square/v2/tx"
	"github.com/celestiaorg/nmt"
	"github.com/celestiaorg/rsmt2d"
)

// subtreeRootThreshold is celestia-app's SubtreeRootThreshold, which sets how wide the subtrees of a
// blob's commitment are.
const subtreeRootThreshold = 64

// A circuit's encrypted tables take tablesBytes bytes and are cut into blobs pieces of
// ceil(tablesBytes / blobs) bytes, the last taking what is left.
const (
	tablesBytes = 18_045_159
	blobs       = 3
)

// The real block is built with Celestia's own square builder under maxSquareSize, and it is found in
// a range of the light client's data roots that runs from firstBlock up to, not including, endBlock.
const (
	maxSquareSize = 128
	firstBlock    = 1000
	blockHeight   = 1002
	endBlock      = 1005
)

var (
	// operatorSubID is the first ten bytes of the operator's EVM address
	// 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, which name its namespace.
	operatorSubID = mustHex("70997970c51812dc3a01")
	// otherSubID names the namespace of another user's blob in the same block, from the address
	// 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC. It sorts before the operator's.
	otherSubID = mustHex("3c44cdddb6a900fa2b58")
)

// shortText is the data of the short-text case.
const shortText = "Celestia names a blob by its commitment."

// otherBlobBytes is the size of the other user's blob, three shares.
const otherBlobBytes = 1200

func main() {
	if len(os.Args) != 2 {
		fail(fmt.Errorf("usage: go run . <repository root>"))
	}
	root := os.Args[1]
	file := testFile(tablesBytes)
	writeJSON(filepath.Join(root, "test", "vectors", "celestia", "commitments.json"), commitmentVectors(file))
	writeJSON(filepath.Join(root, "test", "vectors", "celestia", "stand-in-block.json"), standInBlock(file))
	writeJSON(filepath.Join(root, "contracts", "test", "fixtures", "celestia-block.json"), realBlock(file))
}

// testFile is the bytes every case is cut from: chunk j is SHA-256 of j as eight big-endian bytes,
// and the file is the chunks in order, cut to n bytes.
func testFile(n int) []byte {
	out := make([]byte, 0, n+sha256.Size)
	var counter [8]byte
	for j := uint64(0); len(out) < n; j++ {
		binary.BigEndian.PutUint64(counter[:], j)
		chunk := sha256.Sum256(counter[:])
		out = append(out, chunk[:]...)
	}
	return out[:n]
}

// tableBlob is the range of the test file that blob i of the tables takes.
func tableBlob(i int) (offset, length int) {
	piece := (tablesBytes + blobs - 1) / blobs
	offset = i * piece
	return offset, min(piece, tablesBytes-offset)
}

// bytesFor is the most data that fits in a blob of the given number of shares.
func bytesFor(shares int) int {
	return share.FirstSparseShareContentSize + (shares-1)*share.ContinuationSparseShareContentSize
}

// ---- Commitments ----

type commitmentCase struct {
	Name          string   `json:"name"`
	Namespace     string   `json:"namespace"`
	Text          string   `json:"text,omitempty"`
	Offset        int      `json:"offset"`
	Length        int      `json:"length"`
	Shares        int      `json:"shares"`
	MinSquareSize int      `json:"minSquareSize"`
	SubtreeWidth  int      `json:"subtreeWidth"`
	TreeSizes     []uint64 `json:"treeSizes"`
	SharesSha256  string   `json:"sharesSha256"`
	SubtreeRoots  []string `json:"subtreeRoots,omitempty"`
	Commitment    string   `json:"commitment"`
}

type indexCase struct {
	Cursor int `json:"cursor"`
	Shares int `json:"shares"`
	Index  int `json:"index"`
}

type commitmentFile struct {
	Note                 string           `json:"note"`
	SubtreeRootThreshold int              `json:"subtreeRootThreshold"`
	TablesBytes          int              `json:"tablesBytes"`
	Blobs                int              `json:"blobs"`
	Cases                []commitmentCase `json:"cases"`
	NextShareIndex       []indexCase      `json:"nextShareIndex"`
}

func commitmentVectors(file []byte) commitmentFile {
	operator := share.MustNewV0Namespace(operatorSubID)
	other := share.MustNewV0Namespace(otherSubID)
	var cases []commitmentCase
	add := func(name string, ns share.Namespace, text string, offset, length int) {
		data := []byte(text)
		if text == "" {
			data = file[offset : offset+length]
		} else {
			offset, length = 0, len(data)
		}
		cases = append(cases, describeBlob(name, ns, text, offset, length, data))
	}
	add("short text", operator, shortText, 0, 0)
	add("short text in another namespace", other, shortText, 0, 0)
	add("one byte", operator, "", 0, 1)
	add("first share full", operator, "", 0, bytesFor(1))
	add("second share begins", operator, "", 0, bytesFor(1)+1)
	add("two shares full", operator, "", 0, bytesFor(2))
	add("third share begins", operator, "", 0, bytesFor(2)+1)
	add("64 shares, subtrees of one", operator, "", 0, bytesFor(64))
	add("65 shares, subtrees of two", operator, "", 0, bytesFor(64)+1)
	add("1000 shares", operator, "", 7, bytesFor(1000))
	add("4097 shares", operator, "", 3, bytesFor(4096)+1)
	for i := range blobs {
		offset, length := tableBlob(i)
		add(fmt.Sprintf("table blob %d", i), operator, "", offset, length)
	}

	var indexes []indexCase
	for _, c := range [][2]int{{0, 1}, {5, 1}, {3, 65}, {4, 65}, {3, 1000}, {17, 4097}, {0, 12480}, {3, 12480}, {128, 12480}, {130, 12480}} {
		indexes = append(indexes, indexCase{c[0], c[1], inclusion.NextShareIndex(c[0], c[1], subtreeRootThreshold)})
	}
	return commitmentFile{
		Note: "Made by test/vectors/celestia/go from Celestia's go-square, nmt and rsmt2d. A case's data is its text, or " +
			"else the test file's bytes from offset for length, where chunk j of the test file is SHA-256 of j as eight " +
			"big-endian bytes and the file is the chunks in order, cut to tablesBytes.",
		SubtreeRootThreshold: subtreeRootThreshold,
		TablesBytes:          tablesBytes,
		Blobs:                blobs,
		Cases:                cases,
		NextShareIndex:       indexes,
	}
}

func describeBlob(name string, ns share.Namespace, text string, offset, length int, data []byte) commitmentCase {
	blob := must(share.NewV0Blob(ns, data))
	shares := must(blob.ToShares())
	sharesHash := sha256.New()
	for _, s := range shares {
		sharesHash.Write(s.ToBytes())
	}
	width := inclusion.SubTreeWidth(len(shares), subtreeRootThreshold)
	sizes := must(inclusion.MerkleMountainRangeSizes(uint64(len(shares)), uint64(width)))
	roots := must(inclusion.GenerateSubtreeRoots(blob, subtreeRootThreshold))
	commitment := must(inclusion.CreateCommitment(blob, merkleRoot, subtreeRootThreshold))
	if !bytes.Equal(commitment, merkleRoot(roots)) {
		fail(fmt.Errorf("%s: the commitment is not the Merkle root of the subtree roots", name))
	}
	c := commitmentCase{
		Name:          name,
		Namespace:     hex0x(ns.Bytes()),
		Text:          text,
		Offset:        offset,
		Length:        length,
		Shares:        len(shares),
		MinSquareSize: inclusion.BlobMinSquareSize(len(shares)),
		SubtreeWidth:  width,
		TreeSizes:     sizes,
		SharesSha256:  hex0x(sharesHash.Sum(nil)),
		Commitment:    hex0x(commitment),
	}
	if len(roots) <= 8 {
		for _, r := range roots {
			c.SubtreeRoots = append(c.SubtreeRoots, hex0x(r))
		}
	}
	return c
}

// ---- The stand-in's block ----

type placedBlob struct {
	Namespace  string `json:"namespace"`
	Offset     int    `json:"offset"`
	Length     int    `json:"length"`
	Start      int    `json:"start"`
	Shares     int    `json:"shares"`
	Commitment string `json:"commitment"`
}

type standInFile struct {
	Note              string       `json:"note"`
	Blobs             []placedBlob `json:"blobs"`
	SquareSize        int          `json:"squareSize"`
	OdsSha256         string       `json:"odsSha256"`
	EdsSha256         string       `json:"edsSha256"`
	RowRootsSha256    string       `json:"rowRootsSha256"`
	ColumnRootsSha256 string       `json:"columnRootsSha256"`
	DataRoot          string       `json:"dataRoot"`
	Place             placeProof   `json:"place"`
	Outside           placeProof   `json:"outside"`
}

// standInBlock lays out the stand-in's block of the other user's blob and the operator's first table
// blob: the blobs in order of namespace, each at the first index Celestia's rules allow after the one
// before, namespace padding between them, tail padding after, and the smallest square that holds
// them. It is go-square's own layout of a block with no transactions.
func standInBlock(file []byte) standInFile {
	offset, length := tableBlob(0)
	namespaces := []share.Namespace{share.MustNewV0Namespace(otherSubID), share.MustNewV0Namespace(operatorSubID)}
	placed := []placedBlob{{Offset: 0, Length: otherBlobBytes}, {Offset: offset, Length: length}}
	writer := share.NewSparseShareSplitter()
	cursor := 0
	for i := range placed {
		blob := must(share.NewV0Blob(namespaces[i], file[placed[i].Offset:placed[i].Offset+placed[i].Length]))
		count := len(must(blob.ToShares()))
		start := inclusion.NextShareIndex(cursor, count, subtreeRootThreshold)
		if i > 0 {
			check(writer.WriteNamespacePaddingShares(start - cursor))
		}
		check(writer.Write(blob))
		placed[i].Namespace = hex0x(namespaces[i].Bytes())
		placed[i].Start, placed[i].Shares = start, count
		placed[i].Commitment = hex0x(must(inclusion.CreateCommitment(blob, merkleRoot, subtreeRootThreshold)))
		cursor = start + count
	}
	k := 1
	for k*k < cursor {
		k *= 2
	}
	sq := must(square.WriteSquare(
		share.NewCompactShareSplitter(share.TxNamespace, share.ShareVersionZero),
		share.NewCompactShareSplitter(share.PayForBlobNamespace, share.ShareVersionZero),
		writer, placed[0].Start, k,
	))
	eds, rowRoots, colRoots, dataRoot := extend(sq)
	roots := append(append([][]byte{}, rowRoots...), colRoots...)
	trees := rowTrees(eds, k)
	table := placed[len(placed)-1]
	width := inclusion.SubTreeWidth(table.Shares, subtreeRootThreshold)
	place := provePlace(trees, roots, dataRoot, k, table.Start, table.Shares, width)
	if place.Commitment != table.Commitment {
		fail(fmt.Errorf("the table blob's subtree roots make %s, and its commitment is %s", place.Commitment, table.Commitment))
	}
	return standInFile{
		Note: "Made by test/vectors/celestia/go with go-square's WriteSquare, rsmt2d and nmt. Each blob's data is the " +
			"test file's bytes from offset for length (see commitments.json). The hashes are SHA-256 over the " +
			"original square's shares in row order, over the extended square's shares in row order, and over the " +
			"row and the column roots in order. The place is the table blob's, and the outside place is where a blob " +
			"of its size would run past the square's end; both are written as in contracts/test/fixtures/celestia-block.json.",
		Blobs:             placed,
		SquareSize:        k,
		OdsSha256:         hashAll(share.ToBytes(sq)),
		EdsSha256:         hashAll(eds.Flattened()),
		RowRootsSha256:    hashAll(rowRoots),
		ColumnRootsSha256: hashAll(colRoots),
		DataRoot:          hex0x(dataRoot),
		Place:             place,
		Outside:           outsidePlace(roots, rowRoots, dataRoot, k, table.Shares, width),
	}
}

// outsidePlace is the proof that a blob of the given size cannot start at the first place past
// the one where it would still fit in the square: row 0's root and its path, which fix the
// square's size.
func outsidePlace(roots, rowRoots [][]byte, dataRoot []byte, k, shares, width int) placeProof {
	outside := placeProof{Start: ((k*k-shares)/width + 1) * width, Rows: []int{0}, RowRoots: []string{hex0x(rowRoots[0])}}
	for _, n := range rowProof(roots, dataRoot, 0, k) {
		outside.RowSideNodes = append(outside.RowSideNodes, hex0x(n))
	}
	return outside
}

// ---- A real block, for the contracts ----

type placeProof struct {
	Start             int      `json:"start"`
	Rows              []int    `json:"rows"`
	RowRoots          []string `json:"rowRoots"`
	RowSideNodes      []string `json:"rowSideNodes"`
	SubtreeRoots      []string `json:"subtreeRoots"`
	SubtreeSideNodes  []string `json:"subtreeSideNodes"`
	SubtreeSideCounts []int    `json:"subtreeSideCounts"`
	Commitment        string   `json:"commitment,omitempty"`
}

type realBlockFile struct {
	Note           string     `json:"note"`
	Namespace      string     `json:"namespace"`
	BlobLength     int        `json:"blobLength"`
	Shares         int        `json:"shares"`
	SubtreeWidth   int        `json:"subtreeWidth"`
	Commitment     string     `json:"commitment"`
	SquareSize     int        `json:"squareSize"`
	DataRoot       string     `json:"dataRoot"`
	FirstBlock     int        `json:"firstBlock"`
	EndBlock       int        `json:"endBlock"`
	Height         int        `json:"height"`
	TupleRoot      string     `json:"tupleRoot"`
	TupleKey       int        `json:"tupleKey"`
	TupleLeaves    int        `json:"tupleLeaves"`
	TupleSideNodes []string   `json:"tupleSideNodes"`
	Place          placeProof `json:"place"`
	Outside        placeProof `json:"outside"`
}

// realBlock builds a block with Celestia's own square builder from two blob transactions, the
// operator's first table blob and another user's small blob, and writes the proofs a challenge of the
// operator's place gives: of the place where the builder put the blob, and of a place in the same
// block that runs past the square's end.
func realBlock(file []byte) realBlockFile {
	operatorNs := share.MustNewV0Namespace(operatorSubID)
	offset, length := tableBlob(0)
	blob := must(share.NewV0Blob(operatorNs, file[offset:offset+length]))
	other := must(share.NewV0Blob(share.MustNewV0Namespace(otherSubID), file[:otherBlobBytes]))
	txs := [][]byte{
		must(tx.MarshalBlobTx([]byte("a stand-in for the operator's payment for its blob"), blob)),
		must(tx.MarshalBlobTx([]byte("a stand-in for another user's payment for its blob"), other)),
	}
	sq := must(square.Construct(txs, maxSquareSize, subtreeRootThreshold))
	placed := must(square.BlobShareRange(txs, 0, 0, maxSquareSize, subtreeRootThreshold))
	k := sq.Size()
	shares := placed.End - placed.Start
	width := inclusion.SubTreeWidth(shares, subtreeRootThreshold)
	commitment := must(inclusion.CreateCommitment(blob, merkleRoot, subtreeRootThreshold))

	eds, rowRoots, colRoots, dataRoot := extend(sq)
	roots := append(append([][]byte{}, rowRoots...), colRoots...)
	trees := rowTrees(eds, k)

	place := provePlace(trees, roots, dataRoot, k, placed.Start, shares, width)
	if place.Commitment != hex0x(commitment) {
		fail(fmt.Errorf("the place's subtree roots make %s, and the blob's commitment is %s", place.Commitment, hex0x(commitment)))
	}
	outside := outsidePlace(roots, rowRoots, dataRoot, k, shares, width)

	tuples := make([][]byte, endBlock-firstBlock)
	for h := firstBlock; h < endBlock; h++ {
		root := dataRoot
		if h != blockHeight {
			filler := sha256.Sum256(binary.BigEndian.AppendUint64(nil, uint64(h)))
			root = filler[:]
		}
		tuples[h-firstBlock] = encodeTuple(h, root)
	}
	tupleRoot := merkleRoot(tuples)
	tupleKey := blockHeight - firstBlock
	tupleProof := merkleProof(tuples, tupleKey)
	if !bytes.Equal(rootFromProof(leafHash(tuples[tupleKey]), tupleKey, len(tuples), tupleProof), tupleRoot) {
		fail(fmt.Errorf("the tuple proof does not give the tuple root"))
	}
	var tupleSide []string
	for _, n := range tupleProof {
		tupleSide = append(tupleSide, hex0x(n))
	}

	return realBlockFile{
		Note: "Made by test/vectors/celestia/go: a block from go-square's square builder, holding the operator's first " +
			"table blob (see test/vectors/celestia/commitments.json) and another user's blob, extended by rsmt2d. " +
			"The data roots of the range's other blocks are SHA-256 of their heights as eight big-endian bytes. " +
			"Namespace nodes are 90 bytes: the least namespace, the greatest and the digest. Side nodes run from the " +
			"bottom of the tree up; a row's are bytes32, and a subtree's are namespace nodes, subtreeSideCounts of " +
			"them for each subtree in turn.",
		Namespace:      hex0x(operatorNs.Bytes()),
		BlobLength:     length,
		Shares:         shares,
		SubtreeWidth:   width,
		Commitment:     hex0x(commitment),
		SquareSize:     k,
		DataRoot:       hex0x(dataRoot),
		FirstBlock:     firstBlock,
		EndBlock:       endBlock,
		Height:         blockHeight,
		TupleRoot:      hex0x(tupleRoot),
		TupleKey:       tupleKey,
		TupleLeaves:    len(tuples),
		TupleSideNodes: tupleSide,
		Place:          place,
		Outside:        outside,
	}
}

// provePlace gives the subtree roots that make up the commitment of a blob of the given size at
// start, each with its path to its row's root, and each row's root with its path to the data root.
func provePlace(trees []*nmt.NamespacedMerkleTree, roots [][]byte, dataRoot []byte, k, start, shares, width int) placeProof {
	hasher := nmt.NewNmtHasher(sha256.New(), share.NamespaceSize, true)
	p := placeProof{Start: start}
	var subtreeRoots [][]byte
	index := start
	for _, size := range must(inclusion.MerkleMountainRangeSizes(uint64(shares), uint64(width))) {
		row, col, n := index/k, index%k, int(size)
		if len(p.Rows) == 0 || p.Rows[len(p.Rows)-1] != row {
			p.Rows = append(p.Rows, row)
			p.RowRoots = append(p.RowRoots, hex0x(roots[row]))
			for _, side := range rowProof(roots, dataRoot, row, k) {
				p.RowSideNodes = append(p.RowSideNodes, hex0x(side))
			}
		}
		node := must(trees[row].ComputeSubtreeRoot(col, col+n))
		subtreeRoots = append(subtreeRoots, node)
		p.SubtreeRoots = append(p.SubtreeRoots, hex0x(node))
		computed, count := node, 0
		for s := n; s < 2*k; s *= 2 {
			base := col / s * s
			side := must(trees[row].ComputeSubtreeRoot(base^s, (base^s)+s))
			if base/s%2 == 0 {
				computed = must(hasher.HashNode(computed, side))
			} else {
				computed = must(hasher.HashNode(side, computed))
			}
			p.SubtreeSideNodes = append(p.SubtreeSideNodes, hex0x(side))
			count++
		}
		if !bytes.Equal(computed, roots[row]) {
			fail(fmt.Errorf("the subtree at %d does not lead to its row's root", index))
		}
		p.SubtreeSideCounts = append(p.SubtreeSideCounts, count)
		index += n
	}
	p.Commitment = hex0x(merkleRoot(subtreeRoots))
	return p
}

// rowProof is the path of row's root to the data root, checked.
func rowProof(roots [][]byte, dataRoot []byte, row, k int) [][]byte {
	proof := merkleProof(roots, row)
	if len(proof) != bits.Len(uint(4*k))-1 {
		fail(fmt.Errorf("a row's path has %d steps", len(proof)))
	}
	if !bytes.Equal(rootFromProof(leafHash(roots[row]), row, len(roots), proof), dataRoot) {
		fail(fmt.Errorf("row %d's path does not give the data root", row))
	}
	return proof
}

// encodeTuple is Blobstream's data root tuple: the height as 32 big-endian bytes, then the data root,
// the same bytes as abi.encode of the contracts' DataRootTuple.
func encodeTuple(height int, dataRoot []byte) []byte {
	out := make([]byte, 64)
	binary.BigEndian.PutUint64(out[24:32], uint64(height))
	copy(out[32:], dataRoot)
	return out
}

// ---- The extended square ----

// extend erasure-codes a square with rsmt2d's Leopard codec and works out its row roots, its column
// roots and its data root, the RFC 6962 root of the row roots followed by the column roots.
func extend(sq square.Square) (*rsmt2d.ExtendedDataSquare, [][]byte, [][]byte, []byte) {
	k := sq.Size()
	eds := must(rsmt2d.ComputeExtendedDataSquare(share.ToBytes(sq), rsmt2d.NewLeoRSCodec(), newConstructor(uint64(k))))
	rowRoots := must(eds.RowRoots())
	colRoots := must(eds.ColRoots())
	dataRoot := merkleRoot(append(append([][]byte{}, rowRoots...), colRoots...))
	return eds, rowRoots, colRoots, dataRoot
}

// rowTrees builds the namespaced Merkle tree of each of the first k rows of an extended square, as its
// row roots are made, so that inner nodes and their paths can be read from it.
func rowTrees(eds *rsmt2d.ExtendedDataSquare, k int) []*nmt.NamespacedMerkleTree {
	trees := make([]*nmt.NamespacedMerkleTree, k)
	for row := range k {
		w := newErasuredTree(uint64(k), uint64(row))
		for _, s := range eds.Row(uint(row)) {
			check(w.Push(s))
		}
		trees[row] = w.tree
	}
	return trees
}

// erasuredTree feeds one row or column of an extended square to a namespaced Merkle tree as
// celestia-app's ErasuredNamespacedMerkleTree does: a share of the original square goes in under its
// own namespace, and a share of the other three quarters under the parity namespace.
type erasuredTree struct {
	squareSize uint64
	axisIndex  uint64
	shareIndex uint64
	tree       *nmt.NamespacedMerkleTree
}

func newErasuredTree(squareSize, axisIndex uint64) *erasuredTree {
	tree := nmt.New(sha256.New(), nmt.NamespaceIDSize(share.NamespaceSize), nmt.IgnoreMaxNamespace(true))
	return &erasuredTree{squareSize: squareSize, axisIndex: axisIndex, tree: tree}
}

func newConstructor(squareSize uint64) rsmt2d.TreeConstructorFn {
	return func(_ rsmt2d.Axis, axisIndex uint) rsmt2d.Tree {
		return newErasuredTree(squareSize, uint64(axisIndex))
	}
}

func (w *erasuredTree) Push(data []byte) error {
	if w.shareIndex >= 2*w.squareSize {
		return fmt.Errorf("pushed past the extended square's width")
	}
	ns := share.ParitySharesNamespace.Bytes()
	if w.shareIndex < w.squareSize && w.axisIndex < w.squareSize {
		ns = data[:share.NamespaceSize]
	}
	leaf := make([]byte, 0, share.NamespaceSize+len(data))
	leaf = append(append(leaf, ns...), data...)
	if err := w.tree.Push(leaf); err != nil {
		return err
	}
	w.shareIndex++
	return nil
}

func (w *erasuredTree) Root() ([]byte, error) {
	return w.tree.Root()
}

// ---- RFC 6962, as CometBFT's merkle.HashFromByteSlices ----

func leafHash(data []byte) []byte {
	h := sha256.Sum256(append([]byte{0}, data...))
	return h[:]
}

func innerHash(left, right []byte) []byte {
	h := sha256.New()
	h.Write([]byte{1})
	h.Write(left)
	h.Write(right)
	return h.Sum(nil)
}

// splitPoint is the largest power of two below n.
func splitPoint(n int) int {
	k := 1 << (bits.Len(uint(n)) - 1)
	if k == n {
		k >>= 1
	}
	return k
}

func merkleRoot(items [][]byte) []byte {
	switch len(items) {
	case 0:
		h := sha256.Sum256(nil)
		return h[:]
	case 1:
		return leafHash(items[0])
	}
	k := splitPoint(len(items))
	return innerHash(merkleRoot(items[:k]), merkleRoot(items[k:]))
}

// merkleProof is the path of items[index] to the root, from the bottom of the tree up.
func merkleProof(items [][]byte, index int) [][]byte {
	if len(items) <= 1 {
		return nil
	}
	k := splitPoint(len(items))
	if index < k {
		return append(merkleProof(items[:k], index), merkleRoot(items[k:]))
	}
	return append(merkleProof(items[k:], index-k), merkleRoot(items[:k]))
}

func rootFromProof(hash []byte, index, total int, proof [][]byte) []byte {
	if total == 1 {
		if len(proof) != 0 {
			fail(fmt.Errorf("a path is longer than its tree"))
		}
		return hash
	}
	if len(proof) == 0 {
		fail(fmt.Errorf("a path is shorter than its tree"))
	}
	k := splitPoint(total)
	last, rest := proof[len(proof)-1], proof[:len(proof)-1]
	if index < k {
		return innerHash(rootFromProof(hash, index, k, rest), last)
	}
	return innerHash(last, rootFromProof(hash, index-k, total-k, rest))
}

// ---- Helpers ----

func hashAll(items [][]byte) string {
	h := sha256.New()
	for _, item := range items {
		h.Write(item)
	}
	return hex0x(h.Sum(nil))
}

func hex0x(b []byte) string {
	return "0x" + hex.EncodeToString(b)
}

func mustHex(s string) []byte {
	return must(hex.DecodeString(s))
}

func writeJSON(path string, value any) {
	out := must(json.MarshalIndent(value, "", "  "))
	check(os.MkdirAll(filepath.Dir(path), 0o755))
	check(os.WriteFile(path, append(out, '\n'), 0o644))
	fmt.Printf("wrote %s (%d bytes)\n", path, len(out)+1)
}

func must[T any](value T, err error) T {
	check(err)
	return value
}

func check(err error) {
	if err != nil {
		fail(err)
	}
}

func fail(err error) {
	fmt.Fprintln(os.Stderr, err)
	os.Exit(1)
}
