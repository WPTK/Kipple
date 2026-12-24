package sanitize

import (
	"net/url"
	"strings"

	"golang.org/x/net/html"

	"github.com/WPTK/kipple/internal/feedurl"
)

// ResolveURL resolves ref against the first usable base and returns an
// absolute http(s) URL, or "" when ref is empty, unparseable, or not http(s)
// (javascript:, data:, mailto: ...). Fragments are kept. A ref that is already
// absolute needs no base.
func ResolveURL(ref string, bases ...string) string { return NewLinks(nil, bases...).Resolve(ref) }

// MaxAddress is the longest address that is read as one, in bytes. Written out again it can be five times as long, and
// a document can hold one of ten megabytes. A longer one is no address, and as a base it resolves nothing.
const MaxAddress = 256 << 10

// NoBase stands for an address that is there and cannot be read. What is relative to it stays unresolved: the bases after
// it are other addresses.
const NoBase = "\uFDD0"

// MaxLinkGrowth is the most bytes resolving relative links may add to one article. The database holds several copies of a
// row while it writes it, outside the memory the collector counts, so an article is not to be many times its text. In
// real ones links add 15 KB at most.
const MaxLinkGrowth = 2 << 20

// Links resolves the addresses of one article. Each relative one becomes a copy of the base, which the document gives
// once, so what they add is counted as it is added.
type Links struct {
	base *url.URL // nil: a relative address stays unresolved, and is dropped
	size int      // of the base written out
	room *int
}

// NewLinks resolves against the first usable base. room is the bytes relative addresses may still add; nil gives the
// article MaxLinkGrowth.
func NewLinks(room *int, bases ...string) *Links {
	if room == nil {
		n := MaxLinkGrowth
		room = &n
	}
	for _, b := range bases {
		b = strings.TrimSpace(b)
		if b == NoBase || len(b) > MaxAddress {
			break
		}
		if u, err := url.Parse(b); err == nil && u.IsAbs() && u.Host != "" {
			return &Links{base: u, size: len(b), room: room}
		}
	}
	return &Links{room: room}
}

// Resolve is ResolveURL for one address. Once the room is spent it is "" for a relative address and for one that grows
// when it is written out; any other absolute one still resolves.
func (l *Links) Resolve(ref string) string {
	ref = strings.TrimSpace(ref)
	if ref == "" || ref == NoBase || len(ref) > MaxAddress {
		return ""
	}
	r, err := url.Parse(ref)
	if err != nil {
		return ""
	}
	if r.IsAbs() {
		if !feedurl.IsHTTP(r) {
			return ""
		}
		abs := r.String()
		if grows := len(abs) - len(ref); grows > 0 { // "é" is written as six characters
			if *l.room < 0 {
				return ""
			}
			*l.room -= grows
		}
		return abs
	}
	if l.base == nil || *l.room < 0 {
		return ""
	}
	r = l.base.ResolveReference(r)
	if !feedurl.IsHTTP(r) {
		return ""
	}
	abs := r.String()
	*l.room -= max(l.size, len(html.EscapeString(abs))) + len(`"" rel="nofollow"`)
	return abs
}
