package extract

import (
	"bufio"
	"bytes"
	"context"
	"encoding/gob"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"os"
	"os/exec"
	"runtime/debug"
	"runtime/metrics"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/html/charset"
)

// What readability does with a page cannot be stopped, and the page does not tell how long that takes or how much memory:
// a few hundred kilobytes can be made to take hours. So a page is read in a process of its own, which can be stopped. It is
// this program again, with another command (Options.Process), and gets nothing but the page and its address.

// The most memory the process may have: more for a larger page, as its tree is, up to what is free in a small container
// while no large feed is worked on (fetch.Turn). Ordinary pages take a third of it at most.
const (
	leastMemory   = 48 << 20 // the process itself takes 10 of it
	memoryPerByte = 64
)

// Variables so that tests can set others.
var (
	mostMemory = 128 << 20
	leastTime  = 10 * time.Second
)

// The exit status of a process that would have taken more.
const exitMemory = 3

// memoryFor and timeFor are what a page of that size gets. A page that takes seconds is rare, so the time is there for a
// slow or busy machine.
func memoryFor(size int) int { return min(leastMemory+memoryPerByte*size, mostMemory) }

func timeFor(size int) time.Duration { return leastTime + time.Duration(size>>20)*time.Second }

// One page is read at a time: two could take twice the memory, and most take a few hundredths of a second.
var reading turns

// turns gives one turn at a time, first come, first served, but to those a person waits for before all others.
type turns struct {
	mu     sync.Mutex
	taken  bool
	people []chan struct{} // each closed once it has its turn
	others []chan struct{}
}

// take waits for a turn, which give ends.
func (t *turns) take(ctx context.Context, person bool) error {
	in, line := make(chan struct{}), &t.others
	if person {
		line = &t.people
	}
	t.mu.Lock()
	*line = append(*line, in)
	t.let()
	t.mu.Unlock()
	select {
	case <-in:
		return nil
	case <-ctx.Done():
	}
	t.mu.Lock()
	i := slices.Index(*line, in)
	if i >= 0 {
		*line = slices.Delete(*line, i, i+1)
	}
	t.mu.Unlock()
	if i < 0 {
		t.give() // it came at the same moment
	}
	return ctx.Err()
}

func (t *turns) give() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.taken = false
	t.let()
}

func (t *turns) let() {
	for _, line := range []*[]chan struct{}{&t.people, &t.others} {
		if !t.taken && len(*line) > 0 {
			t.taken = true
			close((*line)[0])
			*line = (*line)[1:]
		}
	}
}

// job is what the process is told. The page follows it, as it was sent.
type job struct {
	URL     string // the article address from the feed item
	Final   string // where redirects ended
	Type    string // the Content-Type of the page
	Size    int    // of the page, in bytes
	MaxBody int64  // Options.MaxBody

	Time   time.Duration // the most it may take (timeFor)
	Memory int           // and have, in bytes (memoryFor)
}

// answer is what the process answers: a Result, or an Error.
type answer struct {
	Result Result
	Failed *Error
}

// inProcess reads a page in a process of its own.
func inProcess(ctx context.Context, command []string, j job, raw []byte, log *slog.Logger) (Result, error) {
	j.Time, j.Memory = timeFor(j.Size), memoryFor(j.Size)
	var in, out, said bytes.Buffer
	if err := gob.NewEncoder(&in).Encode(j); err != nil {
		return Result{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, j.Time)
	defer cancel()
	if len(raw) >= 1<<20 {
		debug.FreeOSMemory() // what reading it left behind takes as much as the process may need, in the same container
	}
	cmd := exec.CommandContext(ctx, command[0], command[1:]...)
	cmd.Env = []string{}
	cmd.Stdin = io.MultiReader(&in, bytes.NewReader(raw))
	cmd.Stdout, cmd.Stderr = &out, &said
	cmd.WaitDelay = time.Second
	err := cmd.Run()
	var a answer
	if err == nil {
		err = gob.NewDecoder(&out).Decode(&a)
	}
	switch {
	case err == nil && a.Failed != nil:
		return Result{}, a.Failed
	case err == nil:
		return a.Result, nil
	case ctx.Err() != nil && context.Cause(ctx) != context.DeadlineExceeded:
		return Result{}, ctx.Err()
	case ctx.Err() != nil:
		return Result{}, failTransient("no readable content found: reading the page took longer than %d seconds", j.Time/time.Second)
	case cmd.ProcessState != nil && cmd.ProcessState.ExitCode() == exitMemory:
		return Result{}, fail("no readable content found: document too large: reading the page takes more than %d MB of memory", j.Memory>>20)
	}
	what, _, _ := strings.Cut(said.String(), "\n\n") // of a panic, not where it was
	log.Error("extract: the process that reads a page failed", "url", j.URL, "err", err, "said", what[:min(len(what), 1000)])
	return Result{}, failTransient("the page could not be processed")
}

// ReadPage is what the process does. It reads a page as inProcess sends it, and writes the answer. It ends itself when it
// takes too much memory, or much longer than Kipple would have let it.
func ReadPage(in io.Reader, out io.Writer) error {
	r := bufio.NewReader(in) // the decoder reads no further than the job with it
	var j job
	if err := gob.NewDecoder(r).Decode(&j); err != nil {
		return fmt.Errorf("no page to read: %w", err)
	}
	time.AfterFunc(2*j.Time, func() { os.Exit(1) })
	limitMemory(j.Memory)
	var a answer
	var err error
	if a.Result, err = read(r, j); err != nil && !errors.As(err, &a.Failed) {
		return err
	}
	return gob.NewEncoder(out).Encode(a)
}

// limitMemory ends the process once it has more than that many bytes from the system. The collector works harder before.
func limitMemory(most int) {
	// Should the container run out of memory all the same, this process is the one to end.
	_ = os.WriteFile("/proc/self/oom_score_adj", []byte("1000"), 0)
	debug.SetMemoryLimit(int64(most) * 3 / 4)
	go func() {
		m := [...]metrics.Sample{{Name: "/memory/classes/total:bytes"}, {Name: "/memory/classes/heap/released:bytes"}}
		for range time.Tick(5 * time.Millisecond) {
			metrics.Read(m[:])
			if m[0].Value.Uint64()-m[1].Value.Uint64() > uint64(most) {
				os.Exit(exitMemory)
			}
		}
	}()
}

// read is what is done with a page: into UTF-8, and readable.
func read(raw io.Reader, j job) (Result, error) {
	final, err := url.Parse(j.Final)
	if err != nil {
		return Result{}, err
	}
	body, err := charset.NewReader(raw, j.Type)
	if err != nil {
		body = raw
	}
	// A character of one byte can take three in UTF-8, and the parser holds the page more than once.
	page, err := io.ReadAll(io.LimitReader(body, j.MaxBody+1))
	if err != nil {
		return Result{}, fail("could not read the page: %s", cleanErr(err))
	}
	if int64(len(page)) > j.MaxBody {
		return Result{}, tooLarge(j.MaxBody)
	}
	return readable(page, j.URL, final)
}

func tooLarge(limit int64) error { return fail("the page is larger than %d MiB", limit>>20) }
