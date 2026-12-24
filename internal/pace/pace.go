// Package pace keeps the reading of documents from outside no faster than the garbage collector.
//
// The Go runtime lets go of the soft memory limit rather than give the collector more than half of the processor time,
// and on a busy machine it takes for that also the time it waited for a processor. A parser or a cleaner can leave many
// times what it reads, so one document could leave hundreds of megabytes behind before the first of it is collected.
package pace

import (
	"io"
	"math"
	"runtime"
	"runtime/metrics"
	"sync"
	"sync/atomic"
)

// maxGarbage is how much memory nobody uses any more may lie about while documents are read.
const maxGarbage = 32 << 20

// step is how much is read between two looks at it, by all readers together: an article is read by ten in turn, and a
// look takes as long as reading a short one.
const step = 16 << 10

var (
	read       atomic.Int64 // since the last look
	collecting sync.Mutex
)

// Read counts n bytes that were read, and calls Collect after each step.
func Read(n int) {
	if read.Add(int64(n)) >= step {
		read.Store(0)
		Collect()
	}
}

// Collect waits for the garbage collector when it is behind.
func Collect() {
	if !behind() {
		return
	}
	collecting.Lock()
	defer collecting.Unlock()
	if behind() {
		runtime.GC()
	}
}

// behind reports whether there is more than maxGarbage. Without a memory limit there may be.
func behind() bool {
	m := [...]metrics.Sample{{Name: "/gc/gomemlimit:bytes"}, {Name: "/memory/classes/heap/objects:bytes"}, {Name: "/gc/heap/live:bytes"}}
	metrics.Read(m[:])
	return m[0].Value.Uint64() != math.MaxInt64 && m[1].Value.Uint64() > m[2].Value.Uint64()+maxGarbage
}

// NewReader passes a document through to what reads it, and counts it.
func NewReader(r io.Reader) io.Reader { return reader{r} }

type reader struct{ r io.Reader }

func (p reader) Read(b []byte) (int, error) {
	n, err := p.r.Read(b)
	Read(n)
	return n, err
}
