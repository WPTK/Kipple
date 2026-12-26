package fetch

import (
	"bytes"
	"cmp"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	stdhtml "html"
	"io"
	"maps"
	"math"
	"net/url"
	"path"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/mmcdole/gofeed"
	gatom "github.com/mmcdole/gofeed/atom"
	ext "github.com/mmcdole/gofeed/extensions"
	gjson "github.com/mmcdole/gofeed/json"
	grss "github.com/mmcdole/gofeed/rss"
	xhtml "golang.org/x/net/html"

	"github.com/WPTK/kipple/internal/feedurl"
	"github.com/WPTK/kipple/internal/pace"
	"github.com/WPTK/kipple/internal/sanitize"
)

// Enclosure is a media attachment as stored in item_content.enclosures_json.
type Enclosure struct {
	URL    string `json:"url"`
	Type   string `json:"type,omitempty"`
	Length string `json:"length,omitempty"`
}

// Item is one normalized feed entry, ready for CommitFetch (design §4.8).
type Item struct {
	UID         string      `json:"uid"`
	GUID        string      `json:"guid,omitempty"`      // as written, untrimmed; "" too when it is not kept (identify)
	RawLink     string      `json:"raw_link,omitempty"`  // the document's link, before absolutizing and origLink; "" too when not kept
	URL         string      `json:"url"`                 // absolute; feedburner:origLink wins; "" when none
	LinkHash    string      `json:"link_hash,omitempty"` // h(URL), for GUID-migration detection
	Title       string      `json:"title"`
	Author      string      `json:"author,omitempty"`
	ContentHTML string      `json:"content_html"`
	ContentText string      `json:"content_text"`
	ImageURL    string      `json:"image_url,omitempty"` // absolute lead image
	Published   *time.Time  `json:"published,omitempty"` // PublishedParsed ?? UpdatedParsed; nil = store uses id/1e6
	Updated     *time.Time  `json:"updated,omitempty"`   // item's own updated date, if any
	Enclosures  []Enclosure `json:"enclosures,omitempty"`
	images      []string    // ranked lead candidates until dropSharedImages has chosen; never stored
	cutKey      string      // for an entry whose HTML was cut: a hash of the whole text before the cut; keys an entry with no guid and no link; never stored
	long        *longKeys   // what the keys are made of when the guid, link or title is not kept (identify)
	WordCount   int         `json:"-"` // words in ContentText; not in the golden output
	// Categories are the entry's category/tag labels (at most MaxCategories of MaxCategoryRunes),
	// stored at ingest so category filter rules can match. Not in the golden output.
	Categories  []string `json:"-"`
	ContentHash string   `json:"content_hash"`
	TextHash    string   `json:"text_hash"`
	// AltUID is the other key this entry has when the repeat state of its guid, or of its link among guid-less
	// entries, differs in the document (AssignUIDs). "" when there is none: no link, a counter key, link and
	// link_title modes. Never stored and not in the golden output; the commit carries a row stored under it over to UID.
	AltUID string `json:"-"`
	// URLLeftOut: the entry has an address, but one too long to keep (keepAddress), so URL is "" and says nothing of
	// whether a stored row is this entry's.
	URLLeftOut bool `json:"-"`
	// legacy is what LegacyKeys rebuilds the keys a 1.x release stored this entry under from. Never stored and not
	// in the golden output.
	legacy     legacyState
	legacyKeys *legacyKeys // LegacyKeys once made, shared by the item's copies
}

// LegacyKey is one key a 1.x release stored an entry under.
type LegacyKey struct {
	UID string
	// Exact: the key 1.8.1 gave this very entry for that form of its link or id, not one a similar entry could have.
	Exact bool
	// Tomb: a tombstone (a trimmed row) under this key is this entry's.
	Tomb bool
	link string // the link form the key was made from (Item.LegacyURL)
	own  bool   // that form is the entry's current link
}

// legacyState is the entry's legacySource and what the url 1.8.1 stored is made from (convertItem), with the
// document's repeat and shared state its uid was keyed in (AssignUIDs).
type legacyState struct {
	src                      legacySource
	origURL                  string // the resolved feedburner:origLink, "" when none
	feedURL                  string
	mode, guid               string
	guidRepeated, linkShared bool
	counter                  bool // the uid is a counter key, which has no stable other form
	n                        int  // entries with this guid before this one
}

// Feed is the normalized parse result.
type Feed struct {
	Format      string     `json:"format"` // rss | atom | json
	Title       string     `json:"title"`
	SiteURL     string     `json:"site_url,omitempty"`
	Description string     `json:"description,omitempty"`
	Updated     *time.Time `json:"updated,omitempty"`
	Items       []Item     `json:"items"`
	Notes       []string   `json:"notes,omitempty"`
	TTLMinutes  int        `json:"ttl_minutes,omitempty"` // RSS <ttl>, publisher cache hint (design §4.6)
	Charset     string     `json:"charset"`
	BodyHash    string     `json:"-"` // varies with nothing here; goldens stay stable without it
}

// ContentFunc turns raw item HTML into the stored form. base is the resolved
// item URL. The default is the identity plus PlainText; the content pipeline
// supplies the bluemonday policy and absolutizer later.
type ContentFunc func(rawHTML string, links *sanitize.Links) (html, text string)

// ParseOptions configure ParseFeed.
type ParseOptions struct {
	FeedURL     string      // final feed URL after redirects; base of the chain
	HTTPCharset string      // charset parameter of Content-Type, if any
	DedupMode   string      // auto (default) | link | link_title
	Content     ContentFunc // optional sanitizer hook
	// Strict makes a JSON document a feed only when it names a JSON Feed version (or is a bare "1.1" or
	// versionless one with an items array). Only discovery sets it, to tell a feed from an API response
	// at the moment an address is added. A feed already subscribed is parsed without it: any JSON object
	// with an items array is accepted, so a publisher's odd version string never stops a feed that works.
	Strict bool
}

// ErrDecodedTooLarge is ParseFeed's answer for a body that converts to far more than the response limit.
var ErrDecodedTooLarge = errors.New(tooLargeMessage(maxBodyBytes))

// maxDecodedBytes is the most a body may be once converted to UTF-8: twice the response limit, since a legacy
// charset grows by up to half and the element, entry and attribute counts bound what gofeed builds.
func maxDecodedBytes(limit int64) int64 { return 2 * limit }

// ParseFeed decodes body to UTF-8, parses it with gofeed and returns the
// normalized feed. Like DecodeBody it may modify body (only the encoding value
// of its XML declaration).
func ParseFeed(body []byte, opt ParseOptions) (*Feed, error) {
	dec := decodeBody(body, opt.HTTPCharset)
	if int64(len(dec.Body)) > maxDecodedBytes(maxBodyBytes) {
		return nil, ErrDecodedTooLarge
	}
	return ParseDecoded(dec, opt)
}

var errNotJSONFeed = errors.New("JSON document is not a JSON Feed (no JSON Feed version and no items array)")

// decodeBody is DecodeBody; a variable so a test can count the decodes.
var decodeBody = DecodeBody

// ParseDecoded is ParseFeed for a body DecodeBody has already converted: the
// fetcher decodes once for the body-hash check and parses the same bytes
// (opt.HTTPCharset is not used).
func ParseDecoded(dec Decoded, opt ParseOptions) (*Feed, error) {
	body, doc, err := feedBody(trimLeadingBlank(dec.Body)) // dec.BodyHash stays the hash of the whole body
	if err != nil {
		return nil, err
	}
	content := opt.Content
	if content == nil {
		content = func(raw string, _ *sanitize.Links) (string, string) { return raw, sanitize.PlainText(raw) }
	}

	linkRoom := min(linkRoomFactor*dec.Size+linkRoomBase, maxArticles-2*len(body))
	articles := maxArticles
	var (
		out                *Feed
		items              []Item
		inOrder            = map[int][]Item{} // by part.at
		overLimit          string
		kept, skipped, cut int
		idBase             bool
		site               string // what the links of an entry without an address are relative to
	)
	// add converts the entries of a part of the document and takes the feed's own facts from the first part.
	add := func(p part) error {
		gf := p.gf
		orig := gf.OriginalFeed()
		dropBinaryText(gf)
		if out == nil {
			if jf, ok := orig.(*gjson.Feed); doc.json && !(ok && isJSONFeed(jf, opt.Strict)) {
				return errNotJSONFeed
			}
			unread := gf.Link == sanitize.NoBase || len(gf.Link) > sanitize.MaxAddress
			if unread {
				gf.Link = ""
			}
			out = readFeed(gf, dec, opt)
			if site = out.SiteURL; unread {
				site = sanitize.NoBase
			}
			out.SiteURL = atMost(out.SiteURL, feedurl.MaxGiven) // the list of feeds holds it, and so may each article
			articles -= len(out.Description) + len(out.SiteURL)
		}
		if af, ok := orig.(*gatom.Feed); ok && doc.bases && !idBase {
			idBase = atomIDsNeedBase(body, af.Entries)
		}
		var jsonItems []*gjson.Item
		if jf, ok := orig.(*gjson.Feed); ok {
			jsonItems = jf.Items
		}
		kept += len(gf.Items)
		for i := range gf.Items {
			pace.Collect()
			p.fillItem(gf.Items[i])
			it, ok, wasCut := convertItem(i, gf.Items[i], orig, site, out.Title, opt, content, jsonItems, &linkRoom, &articles)
			if wasCut {
				cut++ // counted whatever becomes of the entry: a repeat of another one is dropped below
			}
			gf.Items[i] = nil // its resolved text is not needed any more
			if !ok {
				skipped++
				continue
			}
			inOrder[p.at] = append(inOrder[p.at], it)
		}
		return nil
	}
	newest := func(entries []*time.Time) []int {
		overLimit = fmt.Sprintf("items_over_limit: kept %d of %d", MaxItemsPerFetch, len(entries))
		return newestEntries(entries, MaxItemsPerFetch, time.Now())
	}
	var keep []int // positions in the document, in document order
	if len(doc.entries) > MaxItemsPerFetch {
		if keep, err = doc.newest(&linkRoom, newest); err != nil {
			return nil, err
		}
	}
	if err := doc.parts(keep, &linkRoom, add); err != nil {
		return nil, err
	}
	for _, at := range slices.Sorted(maps.Keys(inOrder)) {
		items = append(items, inOrder[at]...)
	}
	if !doc.json {
		facts := readFacts(body, doc.atom, idBase) // what 1.7 leaves no trace of, when one may matter (Item.LegacyKeys)
		for i := range items {
			facts.apply(&items[i].legacy.src)
		}
	}

	mode := opt.DedupMode
	if mode == "" {
		mode = DedupAuto
	}
	items, notes := AssignUIDs(items, mode)
	dropSharedImages(items) // after the duplicate entries are gone, so a post listed twice counts once
	for i := range items {
		it := &items[i]
		it.WordCount = sanitize.WordCount(it.ContentText)
		it.ContentHash = ContentHash(it.Title, it.URL, it.Author, it.ContentHTML)
		it.TextHash = it.textHash()
	}
	out.Items = items
	out.Notes = notes
	if skipped > 0 {
		out.Notes = append(out.Notes, fmt.Sprintf("skipped_malformed_items: %d/%d", skipped, kept))
	}
	if cut > 0 {
		out.Notes = append(out.Notes, fmt.Sprintf("item_html_cut: %d/%d", cut, kept))
	}
	if overLimit != "" {
		out.Notes = append(out.Notes, overLimit)
	}
	return out, nil
}

// readFeed is what the document says of the feed itself.
func readFeed(gf *gofeed.Feed, dec Decoded, opt ParseOptions) *Feed {
	out := &Feed{
		Format:      formatName(gf.FeedType),
		Title:       FeedTitle(gf.Title),
		SiteURL:     sanitize.ResolveURL(gf.Link, opt.FeedURL),
		Description: CutWords(strings.TrimSpace(gf.Description)),
		Updated:     firstTime(gf.UpdatedParsed, gf.PublishedParsed),
		Charset:     dec.Source,
		BodyHash:    dec.BodyHash,
	}
	if rf, ok := gf.OriginalFeed().(*grss.Feed); ok {
		if n, err := strconv.Atoi(strings.TrimSpace(rf.TTL)); err == nil {
			out.TTLMinutes = max(n, 0)
		}
	}
	return out
}

// isJSONFeed reports whether a JSON document is a JSON Feed. The parser takes any JSON object as one. Adding an address
// (strict) tells a feed from an API response or a config file by the spec's version URL, or, for the feeds in the wild
// that leave it out or write just "1.1", an items array. A feed already subscribed only needs the items array.
func isJSONFeed(jf *gjson.Feed, strict bool) bool {
	return strings.Contains(jf.Version, "jsonfeed.org/version/") || jf.Items != nil && (!strict || jf.Version == "" || jf.Version == "1.1")
}

// dropBinaryText treats as absent every string the parser hands back as text that is not valid UTF-8. The body is
// valid UTF-8 (DecodeBody), but the parser base64-decodes an Atom text construct (title, subtitle, summary, content,
// id, person name) whose type is a binary media type or whose mode is base64, so such a value is binary data, not text.
// Blanking it here, where the parser's strings enter, lets the usual fallbacks apply: content falls back to the
// summary, and an entry with nothing usable left is dropped and counted. Valid text is kept byte for byte. The entry's
// id is left as the parser returned it: it is only hashed into the entry's uid (AssignUIDs), and blanking it would
// change which stored article the entry is.
func dropBinaryText(gf *gofeed.Feed) {
	gf.Title, gf.Description = textOrNone(gf.Title), textOrNone(gf.Description)
	for _, gi := range gf.Items {
		if gi == nil {
			continue
		}
		gi.Title = textOrNone(gi.Title)
		gi.Description, gi.Content = textOrNone(gi.Description), textOrNone(gi.Content)
		if gi.Author != nil {
			gi.Author.Name = textOrNone(gi.Author.Name)
		}
		for _, a := range gi.Authors {
			if a != nil {
				a.Name = textOrNone(a.Name)
			}
		}
	}
}

// textOrNone is s when it is valid UTF-8, else "".
func textOrNone(s string) string {
	if utf8.ValidString(s) {
		return s
	}
	return ""
}

// MaxItemsPerFetch is the most entries one fetch keeps: the newest ones, by the order retention trims by (see
// newestEntries), whatever order the feed lists them in. It is twice the largest retention setting, so it never cuts
// what retention would keep; with unlimited retention a feed still adds at most this many entries per fetch. The cut
// comes before any entry is converted or sanitized.
const MaxItemsPerFetch = 2000

// newestEntries returns the positions of the n newest entries, in document order. Newest is retention's order
// (sort_at, then id, both descending): sort_at is the published date (else the updated date), capped at
// now, and an undated entry takes the time of the fetch, so it counts as new. Ids follow store.oldestFirst (date
// ascending, undated last, ties in reverse document order), so among equal sort_at the later uncapped date wins, then the entry
// earlier in the document; keep the two in step. It reads only the dates gofeed parsed.
func newestEntries(entries []*time.Time, n int, now time.Time) []int {
	sortAt := make([]int64, len(entries))
	date := make([]int64, len(entries))
	for i, t := range entries {
		date[i], sortAt[i] = math.MaxInt64, now.Unix() // undated: oldestFirst puts it last
		if t != nil {
			date[i] = t.Unix()
			sortAt[i] = min(date[i], now.Unix())
		}
	}
	order := make([]int, len(entries))
	for i := range order {
		order[i] = i
	}
	slices.SortFunc(order, func(a, b int) int {
		return cmp.Or(cmp.Compare(sortAt[b], sortAt[a]), cmp.Compare(date[b], date[a]), cmp.Compare(a, b))
	})
	keep := order[:n]
	sort.Ints(keep)
	return keep
}

// MaxNesting is the deepest element nesting a feed document may have. Feeds nest fewer than 20 levels, inline XHTML
// a few more. gofeed walks extension elements recursively, so the depth is checked before it runs.
const MaxNesting = 512

// MaxNamespaces is the most namespace declarations (xmlns and xmlns:prefix attributes) a feed document may have in
// scope at one element: its own and those of the elements it is inside. Feeds declare fewer than 30, nearly all on
// the root. gofeed's pull parser copies every binding in scope for each start tag and keeps one copy per open
// element, so the declarations in scope are what one open element costs.
const MaxNamespaces = 64

// maxBindings is the most of those copies there may be for all elements of a document together: MaxElements elements with
// sixteen each. The largest feeds need a tenth of it, and it is a few seconds of work.
const maxBindings = 16 * MaxElements

// MaxDocumentEntries is the most entries (RSS items, Atom entries, JSON Feed items) a feed document may have. gofeed
// builds every entry of the document, and the original beside it, before MaxItemsPerFetch picks the newest, so a
// document with more is refused before gofeed runs.
const MaxDocumentEntries = 25 * MaxItemsPerFetch

// MaxAttributes is the most attributes a feed document may have in all. gofeed keeps a map of the attributes of
// every element in an extension namespace, so a flood of attributes holds memory like a flood of elements.
const MaxAttributes = 1_000_000

// MaxElements is the most elements a feed document may have, and the most values a JSON Feed may have inside its
// arrays other than the top-level items array (attachments, authors, tags). gofeed keeps a struct and two maps for
// every element in an extension namespace, and a struct for every array value, so the count, not the body size,
// bounds what a parse holds.
const MaxElements = 500_000

// MaxTagBytes is the most markup one start or end tag may have, from its "<" to its ">", not counting the bytes
// inside quoted attribute values (the quote characters count). An XML tokenizer reads a whole tag before it hands it
// over and keeps every attribute of it, so a tag of millions of short attributes costs far more memory than its
// bytes, before any of the counts above can run; each attribute needs at least two bytes outside its value, and a feed
// read next to seven others can have such a tag too. A quoted value is one string whatever its length, so a data: URI
// image in an attribute is not limited by this, only by the body size. Real tags are a few hundred bytes. Comments,
// CDATA sections, text and instructions are not tags and are bounded by the body size alone.
const MaxTagBytes = 64 << 10

// errCharsetSwitch refuses a document whose XML decoder is told to change charset. DecodeBody has converted the body
// to UTF-8 and rewritten its declaration, so any <?xml encoding?> instruction a decoder still honours converts bytes
// that are already converted, and encoding/xml honours every one it meets, wrapping one more converter round the rest
// of the document each time. gofeed 1.7 gives its decoders a charset reader that converts nothing; the refusal stays,
// so the checks never depend on that.
var errCharsetSwitch = errors.New("document declares a charset after it was decoded")

// refuseCharset is the CharsetReader of a decoder that checks a body before gofeed reads it.
func refuseCharset(string, io.Reader) (io.Reader, error) { return nil, errCharsetSwitch }

// errTooDeep refuses a document nested deeper than MaxNesting: XML elements, or JSON objects and arrays.
var errTooDeep = fmt.Errorf("document nests elements deeper than %d levels", MaxNesting)

// errUTF16WithoutMark refuses a body in UTF-16 (or UTF-32) that has no byte order mark. DecodeBody converts those
// encodings only from their mark, so the checks below would read such a body's raw bytes, not the text a parser that
// recognises it by its zero bytes reads. Feeds in UTF-16 carry the mark.
var errUTF16WithoutMark = errors.New("document is in UTF-16 without a byte order mark, which Kipple does not read")

// errTagTooLong is what a decoder reading through a tagGuard stops on when a tag passes MaxTagBytes.
var errTagTooLong = fmt.Errorf("document has a tag with more than %d bytes of markup", MaxTagBytes)

// checkProlog refuses a charset switch between the start of an XML document and its first element, read from the bytes
// as they are, before the full scan reads them with C0 control bytes dropped: a document passes only if it passes
// both ways.
func checkProlog(body []byte) error {
	i := 0
	for i < len(body) && strings.IndexByte(leadingBlank, body[i]) >= 0 {
		i++ // the bytes trimLeadingBlank drops
	}
	if i == len(body) || body[i] != '<' {
		return nil // not XML: no XML decoder reads it
	}
	d := xml.NewDecoder(&tagGuard{r: bytes.NewReader(body[i:])})
	d.Strict = false
	d.CharsetReader = refuseCharset
	for {
		tok, err := d.Token()
		if errors.Is(err, errCharsetSwitch) || errors.Is(err, errTagTooLong) {
			return err
		}
		if err != nil {
			return nil // the full scan reads on, as the parser does, and decides
		}
		if _, ok := tok.(xml.StartElement); ok {
			return nil
		}
	}
}

// feedBody returns the bytes the parser reads: an XML document from its root element on, with the characters XML does
// not allow dropped (cleanXML), or a JSON document as it is. It reads exactly those bytes once before the parser is
// given any of them (document.parts), notes where the entries are, and refuses a document the parser would spend
// unbounded memory on: one in UTF-16 without a byte order mark, one that changes charset after DecodeBody converted it,
// one nested deeper than MaxNesting, one with more than MaxNamespaces namespace declarations in scope, one with a tag
// longer than MaxTagBytes (the decoder reads through a tagGuard), and one with more than MaxElements elements,
// MaxAttributes attributes or MaxDocumentEntries entries.
// Since the parser never sees a declaration, comment, doctype or instruction before the root, how it reads one cannot
// matter.
//
// A body that opens with "{" is scanned as JSON (checkJSON); every other body is scanned as XML, whatever the parser's
// type detection would make of it. The XML scan uses the same non-strict decoder and counts start and end tokens as
// that decoder yields them: Token closes an unclosed element (a raw <br>) at the next mismatched end tag, as RawToken
// never does. The depth counted is never less than the depth gofeed walks; it can be more, since gofeed reads some
// elements (a description) without recursing into them. A token error refuses the body: the parser's decoder would
// stop there too, so only the message differs. The scan ends where the parser does, when the root element closes. A
// refused document whose root is not a feed's is reported as not a feed, as the parser reports it.
func feedBody(body []byte) ([]byte, *document, error) {
	// The first markup of a UTF-16 document without its mark: "<" beside a zero byte, in either order (ParseDecoded
	// has dropped leading blank bytes, NUL among them, so a big-endian body reaches here as "<" then zero too).
	if len(body) >= 2 && (body[0] == '<' && body[1] == 0 || body[0] == 0 && body[1] == '<') {
		return nil, nil, errUTF16WithoutMark
	}
	if err := checkProlog(body); err != nil {
		return nil, nil, err
	}
	// Routed by the first byte, not by the parser's type detection, which differs between parser versions in what it
	// skips before the root: a document the parser reads must never miss the scan.
	if len(body) > 0 && body[0] == '{' {
		doc, err := checkJSON(body)
		return body, doc, err
	}
	body = cleanXML(body)
	doc, root, err := scanXML(body)
	if errors.Is(err, errLongToken) && (root == "" || feedRoot(root)) {
		body = shorten(body)
		doc, root, err = scanXML(body)
	}
	if err == nil && feedRoot(root) {
		return doc.body, doc, nil
	}
	if err == nil || !feedRoot(root) {
		// Not a feed: what the scan met is what a feed parser would build, and a page whose root is not a feed's is
		// never parsed. Report it as the parser does, so a web page or a text file reads as not a feed.
		if err = errNotAFeed; LooksHTML(body) {
			err = fmt.Errorf("%w: got an HTML document, not a feed", errNotAFeed)
		}
	}
	return nil, nil, err
}

// errNotAFeed is the answer for a document that is no RSS, Atom or JSON Feed. Feed Health shows it.
var errNotAFeed = gofeed.ErrFeedTypeNotDetected

// cleanXML drops the characters XML does not allow and the parser drops before its decoder reads them: the C0 control
// bytes other than tab, LF and CR, U+FFFE and U+FFFF. Dropping them here is what makes the scan and the parser read
// the same bytes: one inside the end of a comment would otherwise close it for one of them only. It works in place: the
// caller, who may read the body again (discovery), finds blanks at its end.
func cleanXML(body []byte) []byte {
	i := 0
	for i < len(body) && droppedLen(body[i:]) == 0 {
		i++
	}
	if i == len(body) {
		return body
	}
	out := body[:i]
	for i < len(body) {
		if n := droppedLen(body[i:]); n > 0 {
			i += n
			continue
		}
		out = append(out, body[i])
		i++
	}
	for j := len(out); j < len(body); j++ {
		body[j] = ' '
	}
	return out
}

// droppedLen is the length of the character at the start of b when cleanXML drops it, else 0. No byte of another UTF-8
// character is 0xEF followed by the two bytes looked for.
func droppedLen(b []byte) int {
	switch c := b[0]; {
	case c < 0x20 && c != '\t' && c != '\n' && c != '\r':
		return 1
	case c == 0xEF && len(b) > 2 && b[1] == 0xBF && (b[2] == 0xBE || b[2] == 0xBF):
		return 3
	}
	return 0
}

// feedRoot reports whether an XML root element is one a feed parser reads: rss, rdf (RSS 1.0) or feed (Atom), in any
// case, as the parser's type detection compares them.
func feedRoot(local string) bool {
	switch strings.ToLower(local) {
	case "rss", "rdf", "feed":
		return true
	}
	return false
}

// checkJSON walks the tokens of a JSON document once, building nothing, and refuses one nested deeper than
// MaxNesting (objects and arrays alike: a decoder walks both recursively), one with more than MaxDocumentEntries
// values in its top-level "items" array (the key may repeat, and gofeed decodes every one) or one with more than
// MaxElements values in any other array. Keys and the scalar fields of objects are not counted: they cost
// nothing that the array values around them do not. It notes where the entries are. The parser takes "Items" for "items".
func checkJSON(body []byte) (*document, error) {
	type frame struct {
		array, items, expectKey bool
	}
	d := json.NewDecoder(pace.NewReader(bytes.NewReader(body)))
	d.UseNumber() // else a number too large for a float64 is an error here and not to the parser, which leaves most out
	doc := &document{body: body, json: true}
	var cur *entry
	var stack []frame
	var key string
	values, entries := 0, 0
	var from int64 // where the last token ended
	comma := []byte(",")
	size := 0 // of the feed's own arrays
	left := 0 // the depth of the array the rest of which is left out
	// value is called for every value, scalar or container, before a container is pushed.
	value := func(container bool) (items bool, err error) {
		if n := len(stack); n > 0 {
			top := &stack[n-1]
			switch {
			case top.array && top.items:
				if entries++; entries > MaxDocumentEntries {
					return false, fmt.Errorf("document has more than %d entries", MaxDocumentEntries)
				}
				for bytes.IndexByte([]byte(", \t\r\n"), body[from]) >= 0 {
					from++
				}
				doc.size++
				doc.entries = append(doc.entries, entry{span: span{int32(from), int32(d.InputOffset())}, size: 1, odd: true, close: comma})
				cur = &doc.entries[len(doc.entries)-1]
			case top.array:
				if values++; values > MaxElements {
					return false, fmt.Errorf("document has more than %d array values", MaxElements)
				}
				n := size + 1
				if doc.size++; cur != nil {
					cur.size++
					n = int(cur.size)
				} else {
					size++
				}
				if n > maxBuilt && left == 0 {
					left = len(stack)
					if g := len(doc.gaps) - 1; g >= 0 && doc.gaps[g].from >= int32(from) {
						doc.gaps = doc.gaps[:g] // the end of this value, a string too long: all of it is left out
					}
					doc.gaps = append(doc.gaps, span{from: int32(from)})
				}
			default:
				top.expectKey = true // the value of a key: the next token is a key again
				items = n == 1 && strings.EqualFold(key, "items") && container
			}
		}
		return items, nil
	}
	for {
		from = d.InputOffset()
		tok, err := d.Token()
		if err == io.EOF {
			doc.all = doc.entries
			return doc, nil
		}
		if err != nil {
			return &document{body: body, json: true}, nil // malformed: the parser says so when given it whole
		}
		switch t := tok.(type) {
		case json.Delim:
			if t == '}' || t == ']' {
				if len(stack) == left {
					doc.gaps[len(doc.gaps)-1].to, left = int32(d.InputOffset()-1), 0
				}
				switch top := stack[len(stack)-1]; {
				case top.items:
					doc.lists[len(doc.lists)-1].to = int32(d.InputOffset() - 1)
				case len(stack) == 3 && stack[1].items:
					cur.to = int32(d.InputOffset())
				}
				stack = stack[:len(stack)-1]
				continue
			}
			items, err := value(true)
			if err != nil {
				return nil, err
			}
			if len(stack) == MaxNesting {
				return nil, errTooDeep
			}
			if items && t == '[' {
				entries = 0 // a repeated "items" key is a second array: the count restarts
				doc.entries, cur = nil, nil
				doc.lists = append(doc.lists, span{from: int32(d.InputOffset())})
			}
			stack = append(stack, frame{array: t == '[', items: items && t == '[', expectKey: t == '{'})
		case string:
			text := from + int64(bytes.IndexByte(body[from:], '"')) + 1
			if left == 0 {
				if g, ok := longString(body, text, d.InputOffset()-1); ok {
					doc.gaps = append(doc.gaps, g)
				}
			}
			if n := len(stack); n > 0 && !stack[n-1].array && stack[n-1].expectKey {
				stack[n-1].expectKey = false
				key = t
				continue
			}
			if len(stack) == 3 && stack[1].items && (strings.EqualFold(key, "date_published") || strings.EqualFold(key, "date_modified")) {
				doc.checkDate(text, d.InputOffset()-1)
			}
			if _, err := value(false); err != nil {
				return nil, err
			}
		default:
			if _, err := value(false); err != nil {
				return nil, err
			}
		}
	}
}

// The relative links of a document may add linkRoomFactor times what was received of it and linkRoomBase to it, and no
// more than leaves its own length of maxArticles, twice: the words come first, and are kept as HTML and as text. Each
// gets a copy of the address it is relative to, which the document gives once. Past that the rest stay unresolved, and
// are dropped.
//
// maxArticles is the most bytes the articles of one document are kept with, since all of them are in memory until they are
// stored: their HTML and text, and every address, title, name and category (keep). It is twice the largest document
// (maxDecodedBytes), so its words have room even in that one. HTML and addresses can be many times as long once they are
// written out: an article past the room is cut as one that is too long by itself is, and has no address.
const (
	linkRoomFactor = 4
	linkRoomBase   = 2 << 20
	maxArticles    = 40 << 20
)

// keep is s as it is kept with an article: the one of same that is the same text, or a copy, so that what s was cut from
// is not kept with it. room is charged for the copy, and s is left out, "", when it is longer than that.
func keep(s string, room *int, same ...string) string {
	if i := slices.Index(same, s); i >= 0 {
		return same[i]
	}
	if len(s) > *room {
		return ""
	}
	*room -= len(s)
	return strings.Clone(s)
}

// keepShort is keep for what the keys of a 1.x release are made of: it is kept whatever the room, unless it is longer than
// they take.
func keepShort(s string, room *int, same ...string) string {
	if len(s) > maxLegacyLen {
		return ""
	}
	left := maxLegacyLen
	s = keep(s, &left, same...)
	*room -= maxLegacyLen - left
	return s
}

// MaxWords is the most bytes of an article's title, and of its author, that are kept: a list has a page of articles in
// memory at once, and the database and the answer each hold it again. Real titles take 600 at most. The rest is cut off.
const MaxWords = maxLegacyLen

// CutWords is s, or its first MaxWords bytes with an ellipsis. It has no NUL character, at which SQLite's substr would end
// it: JSON can bring one in, and an Atom title in base64. That title, and one made of a file's name (mediaTitle), can also
// hold bytes that are no text: those are replaced.
func CutWords(s string) string {
	s = strings.ReplaceAll(s, "\x00", "")
	cut := len(s) > MaxWords
	s = strings.ToValidUTF8(s[:min(len(s), MaxWords)], "\uFFFD")
	if !cut && len(s) <= MaxWords {
		return s
	}
	n := min(len(s), MaxWords-len("…"))
	for n < len(s) && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n] + "…"
}

// keepAddress is keep for an address an article is listed with. One longer than a feed's may be is left out: servers and
// the image proxy take none that long, and real ones have 600 bytes at most.
func keepAddress(s string, room *int, same ...string) string {
	return keep(atMost(s, feedurl.MaxLen), room, same...)
}

// identify gives the item what its keys are made of. A guid or link longer than maxLegacyLen is not kept, since nothing
// else reads it, and a title that long is cut (CutWords). The keys are then begun here, as hashes, so they are the same
// as if it were.
func (it *Item) identify(k entryKeys, title string, room *int) {
	if len(k.guid) > maxLegacyLen {
		k.guid = strings.TrimSpace(k.guid) // as the keys take it
	}
	it.GUID = keepShort(k.guid, room)
	it.RawLink = keepShort(k.link, room, it.GUID)
	it.Title = keepShort(CutWords(title), room)
	if it.GUID != k.guid || it.RawLink != k.link || it.Title != title {
		it.long = keySource{guid: strings.TrimSpace(k.guid), link: k.link, title: title}.begin(k.legacy.oldGUIDs(k.guid))
	}
	src := k.legacy
	src.id, src.href, src.link = keepShort(src.id, room, it.GUID), keepShort(src.href, room, it.RawLink), keepShort(src.link, room, it.RawLink)
	if it.RawLink != k.link {
		src.href, src.link = "", "" // so long a link has no older form (oldLinks)
	}
	it.legacy.src = src
}

// convertItem turns one gofeed item into an Item. orig is the parser's original feed, which the guid, link and author
// are read from (keysAt), linkRoom what the links of the document may still add to it, and room what may still be kept
// of its articles. ok is false for an entry that cannot be used: a nil entry, one with no original, one with no title,
// link, guid, text, enclosure or image at all (every such entry would share one uid), or one whose conversion panics on
// hostile input. One bad entry is dropped and counted, never fatal to the fetch (design §4.8, parse-time behavior).
func convertItem(i int, gi *gofeed.Item, orig any, siteURL, feedTitle string, opt ParseOptions, content ContentFunc, jsonItems []*gjson.Item, linkRoom, room *int) (it Item, ok, cut bool) {
	defer func() {
		if r := recover(); r != nil {
			it, ok = Item{}, false
		}
	}()
	if gi == nil {
		return Item{}, false, false
	}
	k, found := keysAt(orig, i)
	if !found {
		return Item{}, false, false
	}
	title := itemTitle(gi.Title)
	it.identify(k, title, room)
	it.legacy.feedURL = opt.FeedURL
	origURL := sanitize.ResolveURL(origLink(gi), opt.FeedURL)
	address := cmp.Or(origURL, sanitize.ResolveURL(k.link, opt.FeedURL))
	it.URL = keepAddress(address, room, it.RawLink, it.GUID)
	if origURL != "" {
		it.legacy.origURL = it.URL
	}
	external := address
	if address != "" {
		it.LinkHash = H(address)
	} else if i < len(jsonItems) && jsonItems[i] != nil {
		// A JSON Feed entry that only points at another page opens that page. It is not the entry's own address, so
		// neither its keys nor its relative links use it.
		external = sanitize.ResolveURL(jsonItems[i].ExternalURL, siteURL, opt.FeedURL)
		it.URL = keepAddress(external, room)
	}
	it.URLLeftOut = it.URL == "" && external != ""
	it.Author = keep(CutWords(k.author), room)

	raw := gi.Content
	if raw == "" {
		raw = gi.Description
	}
	whole := raw // what the entry's key is taken from if the markup is cut
	// JSON Feed content_text is plain text, not markup.
	if i < len(jsonItems) && jsonItems[i] != nil && jsonItems[i].ContentHTML == "" && jsonItems[i].ContentText != "" {
		whole = jsonItems[i].ContentText
		raw = textHTML(whole)
	}
	// One entry's markup is bounded before anything reads it: the cleaner holds many times what it is given. What is
	// left of it takes three times that bound at most, as HTML (twice, CutHTML) and as text.
	raw, cut = sanitize.CutHTML(raw, min(sanitize.MaxItemHTMLBytes, max(*room, 0)/3))
	if cut {
		it.cutKey = hashChunked(whole)
	}
	raw = sanitize.LimitTags(raw)
	// Links resolve against the first of these addresses there is, or stay unresolved: never against the next one.
	own := min(*linkRoom, sanitize.MaxLinkGrowth)
	*linkRoom -= own
	defer func() { *linkRoom += own }() // what the article left
	base := address
	if base == "" && (gi.Link == sanitize.NoBase || len(k.link) > sanitize.MaxAddress) {
		base = sanitize.NoBase
	}
	links := sanitize.NewLinks(&own, base, siteURL, opt.FeedURL)
	for _, c := range itemCategories(gi.Categories) {
		if c = keep(c, room); c != "" {
			it.Categories = append(it.Categories, c)
		}
	}
	it.Published = firstTime(gi.PublishedParsed, gi.UpdatedParsed)
	it.Updated = validTime(gi.UpdatedParsed)
	// One entry per resolved URL: feeds that list the same file twice (an RSS
	// enclosure plus media:content) would otherwise show two players.
	seenEnc := map[string]bool{}
	stored := 0
	media := "" // the first file, or picture
	for _, e := range gi.Enclosures {
		u := links.Resolve(e.URL)
		if u == "" || seenEnc[u] {
			continue
		}
		seenEnc[u] = true
		enc := Enclosure{URL: u, Type: atMost(e.Type, maxType), Length: atMost(e.Length, maxLength)}
		b, _ := json.Marshal(enc)
		if stored += len(b) + len(","); stored >= maxEnclosures {
			break
		}
		media = cmp.Or(media, u)
		if enc.URL = keep(u, room); enc.URL != "" {
			*room -= enclosureSize + len(enc.Type) + len(enc.Length)
			it.Enclosures = append(it.Enclosures, enc)
		}
	}
	for _, u := range pickImages(gi, raw, links) {
		media = cmp.Or(media, u)
		if u = keepAddress(u, room); u != "" {
			it.images = append(it.images, u)
		}
	}
	if len(it.images) > 0 {
		it.ImageURL = it.images[0]
	}
	// The links in the text come last: they may take all the room there is for links, and of what may be kept as much as is
	// left beside the words.
	if over := own - max(*room-3*len(raw), 0); over > 0 {
		own -= over
		*linkRoom += over
	}
	it.ContentHTML, it.ContentText = content(raw, links)
	*room -= len(it.ContentHTML) + len(it.ContentText)
	if k.guid == "" && k.link == "" && title == "" && it.ContentText == "" {
		// An enclosure-only entry (a podcast or photo feed with no text) is real
		// content: keep it, named after its file, or the feed when there is none.
		// Its first media URL doubles as the guid so two such entries get their
		// own uids instead of sharing the empty-text one.
		if media == "" {
			return Item{}, false, cut
		}
		k.guid = media
		it.identify(k, mediaTitle(media, feedTitle), room)
	}
	return it, true, cut
}

// maxEnclosures is the most an entry's list of attached files takes as it is stored, in JSON, where a "&" takes six bytes.
// The database holds several copies of a row it writes, outside the memory the collector counts. Real lists take two
// kilobytes at most. maxLength is longer than any number of bytes, and maxType than any media type. enclosureSize is what
// one takes in memory besides its texts.
const (
	maxEnclosures = 256 << 10
	maxLength     = 20
	enclosureSize = 48
)

// atMost is s, or nothing when it is longer than n bytes.
func atMost(s string, n int) string {
	if len(s) > n {
		return ""
	}
	return s
}

// textHTML is plain text as a paragraph: the characters HTML reads as markup are escaped and a line break becomes
// <br>. It stops once the paragraph is longer than sanitize.MaxItemHTMLBytes, so the escaped copy of a long text is
// never held whole; the caller cuts what is left.
func textHTML(text string) string {
	var b strings.Builder
	b.WriteString("<p>")
	for i := 0; i < len(text) && b.Len() <= sanitize.MaxItemHTMLBytes; i++ {
		switch c := text[i]; c {
		case '&':
			b.WriteString("&amp;")
		case '<':
			b.WriteString("&lt;")
		case '>':
			b.WriteString("&gt;")
		case '"':
			b.WriteString("&#34;")
		case '\'':
			b.WriteString("&#39;")
		case '\n':
			b.WriteString("<br>")
		default:
			b.WriteByte(c)
		}
	}
	if b.Len() <= sanitize.MaxItemHTMLBytes {
		b.WriteString("</p>")
	}
	return b.String()
}

// sharedImageItems is how many items of one fetch must lead with the same image for it to count as the site's own (a
// logo, a sponsor mark, a newsletter banner) and not any article's picture. Two is too few: a photo two posts of a
// series share is still theirs. A real picture three or more posts lead with (a series banner, a show's art on every
// episode, a young feed of three posts with one hero) is dropped with the logos and those posts show their next image
// or none.
const sharedImageItems = 3

// imagesPerItem is how many ranked images an item keeps as fallbacks for a shared lead.
const imagesPerItem = 4

// dropSharedImages gives every item the first of its ranked images that fewer than sharedImageItems items lead with.
// Only a lead counts, so a thumbnail an item carries further down (a "related posts" crop) never costs another post
// its own hero. An item that moves to its next image counts again under that one, so a logo followed by a banner is
// followed past both; each round moves every item of a shared image down one place, so at most imagesPerItem rounds
// run, whatever the document holds. It decides from this fetch's document alone, so the same feed always gives the
// same pictures; the cost is that a feed listing fewer posts than that, or a sponsor on only two, is not caught, and
// a post stored earlier keeps its picture until its content changes (the store re-reads a lead image only then).
func dropSharedImages(items []Item) {
	next := make([]int, len(items)) // position in items[i].images of the current pick
	lead := func(i int) string {
		if next[i] < len(items[i].images) {
			url := items[i].images[next[i]]
			pace.Read(len(url))
			return imageKey(url)
		}
		return ""
	}
	for range imagesPerItem {
		holders := map[string]int{}
		for i := range items {
			if k := lead(i); k != "" {
				holders[k]++
			}
		}
		moved := false
		for i := range items {
			if k := lead(i); k != "" && holders[k] >= sharedImageItems {
				next[i]++
				moved = true
			}
		}
		if !moved {
			break
		}
	}
	for i := range items {
		it := &items[i]
		it.ImageURL = ""
		if next[i] < len(it.images) {
			it.ImageURL = it.images[next[i]]
		}
		it.images = nil
	}
}

// sizedSuffix is a CDN or WordPress size suffix before the extension: logo-150x150.png, logo-300x300.png.
var sizedSuffix = regexp.MustCompile(`-(\d{2,5})x(\d{2,5})(\.[A-Za-z0-9]{2,5})$`)

// sizeParams are the query parameters known to change how an image is cut, versioned or tracked, not which image it
// is. A parameter not listed stays part of the key: image hosts name the picture in the query under names like q, id
// or url, so only a known name is ever dropped.
var sizeParams = map[string]bool{
	"ver": true, "w": true, "h": true, "width": true, "height": true, "resize": true, "fit": true, "quality": true,
	"auth": true, "ssl": true, "fbclid": true,
}

// imageKey names an image for the shared count: the same file under http or https, with or without "www.", with a
// size suffix, a sizing or tracking query parameter (sizeParams, utm_*), or a different case of the host is one image.
func imageKey(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	var keep []string
	for k, vs := range u.Query() {
		if lk := strings.ToLower(k); !sizeParams[lk] && !strings.HasPrefix(lk, "utm_") {
			for _, v := range vs {
				keep = append(keep, k+"="+v)
			}
		}
	}
	sort.Strings(keep)
	return strings.TrimPrefix(strings.ToLower(u.Host), "www.") + sizedSuffix.ReplaceAllString(u.Path, "$3") + "?" + strings.Join(keep, "&")
}

// mediaTitle names an enclosure-only entry: the file name of its media URL
// (percent-decoded), else the feed title, else "Untitled".
func mediaTitle(mediaURL, feedTitle string) string {
	if u, err := url.Parse(mediaURL); err == nil {
		if name := path.Base(u.Path); name != "" && name != "." && name != "/" {
			return name
		}
	}
	if feedTitle != "" {
		return feedTitle
	}
	return "Untitled"
}

func formatName(t string) string {
	switch t {
	case "atom":
		return "atom"
	case "json":
		return "json"
	default:
		return "rss" // rss 0.9x/1.0/2.0
	}
}

func validTime(t *time.Time) *time.Time {
	if t == nil || !t.After(time.Unix(0, 0)) {
		return nil
	}
	u := t.UTC()
	return &u
}

// firstTime is the date fallback chain: the first valid of the arguments.
func firstTime(ts ...*time.Time) *time.Time {
	for _, t := range ts {
		if v := validTime(t); v != nil {
			return v
		}
	}
	return nil
}

// origLink returns feedburner:origLink, the real article URL behind a
// feedproxy.google.com tracking redirect, or "".
func origLink(gi *gofeed.Item) string {
	for _, e := range gi.Extensions["feedburner"]["origLink"] {
		if v := strings.TrimSpace(e.Value); v != "" {
			return v
		}
	}
	return ""
}

// mediaImage looks for an image in a media-namespace element map, in a fixed
// order (map iteration is random and the output must be deterministic):
// media:content with an image type/medium, media:thumbnail, then inside
// media:group.
func mediaImage(m map[string][]ext.Extension, links *sanitize.Links) string {
	u, _ := mediaImageSized(m, links)
	return u
}

// mediaImageSized is mediaImage plus whether the element declares the picture small: a width or height
// attribute, else the URL itself, under SmallPicturePx.
func mediaImageSized(m map[string][]ext.Extension, links *sanitize.Links) (string, bool) {
	pick := func(e ext.Extension) (string, bool) {
		u := links.Resolve(e.Attrs["url"])
		if u == "" {
			return "", false
		}
		side := 0
		for _, k := range []string{"width", "height"} {
			if n, err := strconv.Atoi(strings.TrimSpace(e.Attrs[k])); err == nil && n > side {
				side = n
			}
		}
		if side > 0 {
			return u, side < SmallPicturePx
		}
		return u, SmallPicture(u)
	}
	for _, c := range m["content"] {
		if strings.HasPrefix(strings.ToLower(c.Attrs["type"]), "image/") || c.Attrs["medium"] == "image" {
			if u, small := pick(c); u != "" {
				return u, small
			}
		}
	}
	for _, t := range m["thumbnail"] {
		if u, small := pick(t); u != "" {
			return u, small
		}
	}
	for _, g := range m["group"] {
		if u, small := mediaImageSized(g.Children, links); u != "" {
			return u, small
		}
	}
	return "", false
}

// pickImages ranks the item's images, best first, at most imagesPerItem distinct absolute URLs: gofeed's explicit
// image (itunes:image, media:content image, image enclosure, JSON Feed image or banner_image), media:thumbnail /
// media:content anywhere in the media namespace (Atom, media:group), image enclosures, then the real <img> tags of
// the content by sanitize.LeadImages. The first is the lead image. A feed-named picture that declares a size under
// SmallPicturePx (width and height, a resize= or w= query, a -WxH suffix) goes behind the content's own pictures.
func pickImages(gi *gofeed.Item, rawHTML string, links *sanitize.Links) []string {
	var out, small []string
	seen := map[string]bool{} // an entry can list a hundred thousand pictures
	add := func(u string, isSmall bool) {
		if u == "" || seen[u] {
			return
		}
		if isSmall {
			seen[u] = true
			small = append(small, u)
		} else if len(out) < imagesPerItem {
			seen[u] = true
			out = append(out, u)
		}
	}
	mu, mSmall := mediaImageSized(gi.Extensions["media"], links)
	if gi.Image != nil {
		u := links.Resolve(gi.Image.URL)
		if u != "" && u == mu {
			// gofeed copies an RSS media:content picture into Image; its size attributes decide, not the URL.
			add(u, mSmall)
		} else {
			add(u, SmallPicture(u))
		}
	}
	add(mu, mSmall)
	for _, e := range gi.Enclosures {
		if strings.HasPrefix(strings.ToLower(e.Type), "image/") {
			u := links.Resolve(e.URL)
			add(u, SmallPicture(u))
		}
	}
	for _, u := range sanitize.LeadImages(rawHTML, imagesPerItem, links) {
		add(u, false)
	}
	for _, u := range small {
		if len(out) < imagesPerItem {
			out = append(out, u)
		}
	}
	return out
}

// Category limits (backend additions 1.8): a feed can list dozens of tags.
const (
	MaxCategories    = 20
	MaxCategoryRunes = 100
)

// MaxTitleRunes is the longest feed name: a title a feed gives itself is cut to it, and a name the
// user types may not be longer.
const MaxTitleRunes = 200

// maxRawTitle is how much of a feed's title is read for it.
const maxRawTitle = 50 * MaxTitleRunes

// leftEntity matches a complete character reference still in a decoded title: the publisher escaped
// the title twice ("&amp;amp;", "&amp;#8217;"), so the parser's own decoding left one level behind.
var leftEntity = regexp.MustCompile(`&(?:[a-zA-Z][a-zA-Z0-9]{1,31}|#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6});`)

// decodeReference decodes one leftEntity match only when the whole reference is a known one. HTML's
// legacy rules would also decode a known prefix of an unknown name ("&notit;" as "¬it;"); such a
// match, which decodes to text still ending in its ";", is left as written. A numeric reference to
// no character (0, a surrogate half, past U+10FFFF, or U+FFFD itself) is dropped rather than stored
// as U+FFFD.
func decodeReference(ref string) string {
	// HTML decodes a numeric reference to no character (0, a surrogate half, past U+10FFFF) as U+FFFD.
	dec := stdhtml.UnescapeString(ref)
	switch {
	case dec == string(utf8.RuneError):
		return ""
	case dec != ";" && strings.HasSuffix(dec, ";"):
		return ref
	}
	return dec
}

// FeedTitle is the name a feed document (or an OPML file, the same kind of data) gives a feed, as
// Kipple stores it: any whole character reference left by double escaping decoded, then CleanName.
// "" means no title.
func FeedTitle(raw string) string {
	raw = firstRunes(strings.TrimSpace(raw), maxRawTitle)
	return CleanName(leftEntity.ReplaceAllStringFunc(raw, decodeReference))
}

// invisible reports the characters a name never keeps because they show nothing on their own and
// carry no meaning in a name: zero-width space and non-joiner, word joiner, invisible math operators,
// byte order mark, soft hyphen, combining grapheme joiner, Mongolian variation selectors and vowel
// separator, interlinear annotation marks, the Hangul fillers, the braille blank, and the bidi marks,
// embeddings, overrides and isolates.
func invisible(r rune) bool {
	switch {
	case r == 0x00AD, r == 0x034F, r == 0x061C, r == 0x115F, r == 0x1160, r == 0x180E, r == 0x200B, r == 0x200C,
		r == 0x200E, r == 0x200F, r == 0x2800, r == 0x3164, r == 0xFEFF, r == 0xFFA0,
		r >= 0x180B && r <= 0x180D, r >= 0x202A && r <= 0x202E, r >= 0x2060 && r <= 0x2064,
		r >= 0x2066 && r <= 0x2069, r >= 0xFFF9 && r <= 0xFFFB:
		return true
	}
	return false
}

const (
	zwj       = rune(0x200D)  // zero-width joiner
	blackFlag = rune(0x1F3F4) // the base of a flag tag sequence
)

// isTag reports a tag character (U+E0000 to U+E007F): only meaningful inside a flag tag sequence.
func isTag(r rune) bool { return r >= 0xE0000 && r <= 0xE007F }

// needsBase reports a character that only shows attached to the one before it: a combining mark or a
// variation selector (both ranges of variation selectors are nonspacing marks, Mn). Without a base (at a
// word's start, or after a joiner) it is dropped.
func needsBase(r rune) bool {
	return unicode.In(r, unicode.Mn, unicode.Me)
}

// normalizeName is CleanName without the length cut.
func normalizeName(raw string) string {
	out := make([]rune, 0, len(raw))
	for _, r := range raw {
		last := ' '
		if len(out) > 0 {
			last = out[len(out)-1]
		}
		switch {
		case unicode.IsSpace(r):
			out = append(out, ' ')
		case unicode.IsControl(r), r == utf8.RuneError, invisible(r):
		case isTag(r):
			// Kept only in a flag tag sequence: the black flag, then tag characters.
			if last == blackFlag || isTag(last) {
				out = append(out, r)
			}
		case needsBase(r):
			if last != ' ' && last != zwj {
				out = append(out, r)
			}
		default:
			out = append(out, r)
		}
	}
	words := strings.Fields(string(out))
	kept := words[:0]
	for _, w := range words {
		if w = strings.Trim(w, string(zwj)); w != "" {
			kept = append(kept, w)
		}
	}
	return strings.Join(kept, " ")
}

// NameRunes is the length of a name in characters (code points) once cleaned, before any cut: what a
// limit on a name a person types is checked against.
func NameRunes(raw string) int { return utf8.RuneCountInString(normalizeName(raw)) }

// CleanName is the one rule for a feed name, whoever supplies it (a document, an OPML file, a sync
// app or the web app): one line of plain text, with control characters, U+FFFD and the invisible
// characters above dropped, a combining mark or variation selector without a base dropped, tag
// characters kept only in a flag sequence, Unicode whitespace runs collapsed to one space, a
// zero-width joiner kept only inside a word, and cut to MaxTitleRunes with an ellipsis, never inside
// a combined character. A name that is blank once cleaned is "", which every caller stores as no
// name, so a stored name is never blank or made only of those characters, and the display rule's
// ASCII-blank check (feedTitleSQL) is enough.
func CleanName(raw string) string {
	t := normalizeName(raw)
	if r := []rune(t); len(r) > MaxTitleRunes {
		cut := clusterStart(r, MaxTitleRunes-1)
		body := strings.TrimRight(strings.TrimRight(string(r[:cut]), " "), string(zwj))
		if body == "" {
			// One combined character longer than the limit (a letter under hundreds of marks, a long
			// tag sequence): cut it at the limit rather than leave a name that is only an ellipsis.
			body = string(r[:MaxTitleRunes-1])
		}
		t = body + "…"
	}
	return t
}

// clusterStart moves a cut point i in r (0 <= i <= len(r)) back until it does not fall inside a combined
// character: not before a combining mark, variation selector, emoji modifier or zero-width joiner, not
// right after a zero-width joiner, and not between the two regional indicators of a flag.
func clusterStart(r []rune, i int) int {
	extends := func(c rune) bool {
		// The variation selectors are among the marks (Mn); the emoji modifiers and tag characters are not.
		return unicode.In(c, unicode.Mn, unicode.Me, unicode.Mc) || c == zwj ||
			(c >= 0x1F3FB && c <= 0x1F3FF) || (c >= 0xE0020 && c <= 0xE007F)
	}
	for i > 0 && i < len(r) && (extends(r[i]) || r[i-1] == zwj) {
		i--
	}
	regional := func(c rune) bool { return c >= 0x1F1E6 && c <= 0x1F1FF }
	if i < len(r) && regional(r[i]) {
		n := 0
		for j := i - 1; j >= 0 && regional(r[j]); j-- {
			n++
		}
		if n%2 == 1 {
			i--
		}
	}
	return i
}

// itemCategories trims, drops blanks and repeats (case-insensitively) and caps the list.
func itemCategories(in []string) []string {
	var out []string
	seen := map[string]bool{}
	for _, c := range in {
		c = sanitize.JoinFields(c)
		if c == "" {
			continue
		}
		c = firstRunes(c, MaxCategoryRunes)
		k := strings.ToLower(c)
		if seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, c)
		if len(out) == MaxCategories {
			break
		}
	}
	return out
}

func firstRunes(s string, n int) string {
	for i := range s {
		if n--; n < 0 {
			return s[:i]
		}
	}
	return s
}

// tagLike matches the start of markup in a title: a tag, a closing tag, a comment or a declaration.
var tagLike = regexp.MustCompile(`<[A-Za-z/!?]`)

// itemTitle is an item's title as plain text. Feeds put markup in titles (a CDATA title with <b>, an
// Atom html title), and a title is shown and exported as text everywhere, so the tags go and the text
// between them stays, with its character references decoded. A title with no markup is only trimmed,
// so "5 < 6" and an unchanged title keep their stored form (and content hash).
func itemTitle(raw string) string {
	t := strings.TrimSpace(raw)
	if !tagLike.MatchString(t) {
		return t
	}
	t = sanitize.LimitTags(t)
	var b strings.Builder
	z := xhtml.NewTokenizer(strings.NewReader(t))
	for {
		switch z.Next() {
		case xhtml.ErrorToken:
			if z.Err() == io.EOF {
				// A "<" the tokenizer took for a tag that never ends ("x<y matters") is text.
				b.WriteString(stdhtml.UnescapeString(string(z.Raw())))
			}
			return sanitize.JoinFields(b.String())
		case xhtml.TextToken:
			b.Write(z.Text())
		}
	}
}

// SmallPicturePx is the size under which a declared picture is a thumbnail: a list does better with the lead
// picture of the page, and an item's own body pictures rank ahead of it.
const SmallPicturePx = 300

var sizedQuery = regexp.MustCompile(`^(\d{1,5})\D+(\d{1,5})$`)

// declaredSize is the larger side a picture URL declares: resize=55,55 or fit=, w=, h=, width=, height= in the
// query, or a -WxH suffix before the extension. 0 means it declares none.
func declaredSize(raw string) int {
	u, err := url.Parse(raw)
	if err != nil {
		return 0
	}
	best := 0
	num := func(s string) {
		if n, err := strconv.Atoi(s); err == nil && n > best {
			best = n
		}
	}
	q := u.Query()
	for _, k := range []string{"w", "h", "width", "height"} {
		num(q.Get(k))
	}
	for _, k := range []string{"resize", "fit"} {
		if m := sizedQuery.FindStringSubmatch(q.Get(k)); m != nil {
			num(m[1])
			num(m[2])
		}
	}
	if m := sizedSuffix.FindStringSubmatch(u.Path); m != nil {
		num(m[1])
		num(m[2])
	}
	return best
}

// SmallPicture reports whether a picture URL declares a size under SmallPicturePx.
func SmallPicture(raw string) bool {
	n := declaredSize(raw)
	return n > 0 && n < SmallPicturePx
}
