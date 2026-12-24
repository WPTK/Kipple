package store

import (
	"bytes"
	"database/sql/driver"
	"encoding/json"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"golang.org/x/net/html"
	"modernc.org/sqlite"

	"github.com/WPTK/kipple/internal/fetch"
	"github.com/WPTK/kipple/internal/sanitize"
)

// shortTextRunes is the length under which an entry's own text is taken to be a teaser: about two
// or three sentences (see isShort).
const shortTextRunes = 300

// tailBytes is how much of a long entry's markup is read: every rule is about how an entry ends,
// and a list asks about many entries at once.
const tailBytes = 2 << 10

// EntryShape is what LooksCutShort reads of one entry.
type EntryShape struct {
	HTML       string // the entry's own markup as stored (item_content.content_html)
	Link       string // items.url
	Title      string // items.title, "" for a post that has none
	SiteURL    string // feeds.site_url, "" when the feed names none
	FeedURL    string // feeds.url
	Enclosures string // enclosures_json, "" when the entry has none
}

// LooksCutShort reports whether an entry's own text looks like the start of a longer article, which
// is when a feed with no full text choice opens it on the web page (docs/design.md section 7.5). It
// is cut short when its text ends in an ellipsis, ends in a "read more" or "continue reading" link,
// or is very short and has a title (a post without a title is short because it is a short post).
//
// It never is when there is no page to fetch, when the link goes to another site than the feed's
// own (a link blog: the page is not the entry) or to a video, when neither the feed's site nor its
// address names a web host (the archive feed of starred articles kept after unsubscribing: whether
// the link leaves the site cannot be told), when the entry carries a file that is not a picture (a
// podcast: the entry is the file), or when it is pictures with no words.
//
// The words of the link are read in English only.
func LooksCutShort(e EntryShape) bool {
	link := webURL(e.Link)
	if link == nil || isVideoPage(link) {
		return false
	}
	var site, feed string
	siteURL := webURL(e.SiteURL)
	if siteURL != nil {
		site = siteURL.Hostname()
	}
	if u := webURL(e.FeedURL); u != nil {
		feed = u.Hostname()
	}
	if site == "" && feed == "" {
		return false
	}
	if !fetch.SameSite(link.Hostname(), site) && !fetch.SameSite(link.Hostname(), feed) {
		return false
	}
	if carriesFile(e.Enclosures) {
		return false
	}
	r := readEnd(dropSourceFooter(e.HTML, link, siteURL))
	if r.text == "" && r.pictures > 0 {
		return false
	}
	if endsInEllipsis(r.text) || r.readsOn {
		return true
	}
	if r.text != "" && strings.TrimSpace(e.Title) == "" {
		return false
	}
	return r.pictures <= 1 && isShort(r.text)
}

// webURL is raw as an http or https address with a host, else nil.
func webURL(raw string) *url.URL {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return nil
	}
	return u
}

// isVideoPage reports a link to one video: its page holds a player, not more words.
func isVideoPage(u *url.URL) bool {
	switch strings.TrimPrefix(strings.ToLower(u.Hostname()), "www.") {
	case "youtube.com", "m.youtube.com":
		return u.Path == "/watch" || strings.HasPrefix(u.Path, "/shorts/")
	case "youtu.be":
		return true
	case "vimeo.com":
		id, _, _ := strings.Cut(strings.Trim(u.Path, "/"), "/")
		_, err := strconv.ParseUint(id, 10, 64)
		return err == nil
	}
	return false
}

// carriesFile reports whether the entry has an enclosure other than a picture.
func carriesFile(enclosures string) bool {
	if enclosures == "" {
		return false
	}
	var list []fetch.Enclosure
	if json.Unmarshal([]byte(enclosures), &list) != nil {
		return false
	}
	for _, en := range list {
		if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(en.Type)), "image/") {
			return true
		}
	}
	return false
}

// pageKey names a page for comparison: host without "www.", path without surrounding slashes, and
// the query without tracking parameters.
func pageKey(u *url.URL) (host, rest string) {
	q := u.Query()
	for k := range q {
		if strings.HasPrefix(k, "utm_") {
			q.Del(k)
		}
	}
	return strings.TrimPrefix(strings.ToLower(u.Hostname()), "www."), strings.Trim(u.Path, "/") + "?" + q.Encode()
}

// dropSourceFooter cuts a last paragraph that links both to the entry and to the site's front page:
// the line publishing software appends ("this entry first appeared on ...", in any language). It is
// not the end of the text, and would hide how the text before it ends. A last paragraph that asks the
// reader to go on stays.
func dropSourceFooter(markup string, entry, site *url.URL) string {
	at := lastParagraph(markup)
	if at <= 0 || strings.Count(markup[at:], "<a ") < 2 {
		return markup
	}
	entryHost, entryRest := pageKey(entry)
	var siteHost, siteRest string
	if site != nil {
		siteHost, siteRest = pageKey(site)
	}
	toEntry, toHome, asks := false, false, false
	scanMarkup(markup[at:], func(label, href string) {
		asks = asks || isReadMore(label)
		u := webURL(href)
		if u == nil {
			return
		}
		switch host, rest := pageKey(u); {
		case host == entryHost && rest == entryRest:
			toEntry = true
		case rest == "?" && (host == entryHost || host == siteHost), host == siteHost && rest == siteRest:
			toHome = true
		}
	})
	if toEntry && toHome && !asks {
		return markup[:at]
	}
	return markup
}

// lastParagraph is the offset of the last <p> start tag, -1 when there is none.
func lastParagraph(markup string) int {
	for end := len(markup); ; {
		at := strings.LastIndex(markup[:end], "<p")
		if at < 0 || at+2 < len(markup) && strings.IndexByte("> \t\r\n/", markup[at+2]) >= 0 {
			return at
		}
		end = at
	}
}

// markupRead is what a pass over markup finds.
type markupRead struct {
	text     string // the visible text, words separated as sanitize.PlainText separates them
	pictures int    // pictures and players; a one-pixel counter is neither
	// readsOn: the markup ends in a "read more" link, that is, past other links and punctuation such a
	// link comes after the last words of the entry's own.
	readsOn bool
}

// readEnd reads only the end of an entry's markup when that end alone already holds too many words
// for the entry to be very short: the last tailBytes, then twice as much each time (an entry that
// ends in pictures has no words there), up to the whole markup. The windows before the whole read
// add less than the markup's length again.
func readEnd(markup string) markupRead {
	for size := tailBytes; size < len(markup); size *= 2 {
		from := len(markup) - size
		// Start at a tag: stored markup escapes "<" everywhere else.
		if i := strings.IndexByte(markup[from:], '<'); i >= 0 {
			if r := scanMarkup(markup[from+i:], nil); !isShort(r.text) {
				return r
			}
		}
	}
	return scanMarkup(markup, nil)
}

// scanMarkup reads markup in one pass. link, when not nil, is called with each link's words and address.
func scanMarkup(markup string, link func(label, href string)) markupRead {
	var r markupRead
	var all, label strings.Builder
	var href string
	var ends []string // the words of the links since the last words outside a link
	in, skip := false, 0
	closeLink := func() {
		if s := strings.Join(strings.Fields(label.String()), " "); s != "" {
			ends = append(ends, s)
			if link != nil {
				link(s, href)
			}
		}
		label.Reset()
		in, href = false, ""
	}
	space := func() {
		all.WriteByte(' ')
		if in {
			label.WriteByte(' ')
		}
	}
	z := html.NewTokenizer(strings.NewReader(markup))
	for {
		switch tt := z.Next(); tt {
		case html.ErrorToken:
			closeLink()
			r.text = strings.Join(strings.Fields(all.String()), " ")
			r.readsOn = slices.ContainsFunc(ends, isReadMore)
			return r
		case html.StartTagToken, html.SelfClosingTagToken:
			name, more := z.TagName()
			switch tag := string(name); tag {
			case "a":
				closeLink()
				in = true
				for more {
					var k, v []byte
					if k, v, more = z.TagAttr(); string(k) == "href" {
						href = string(v)
					}
				}
			case "img":
				if !isPixel(z, more) {
					r.pictures++
				}
			case "video", "audio", "iframe":
				r.pictures++
			case "script", "style":
				if tt == html.StartTagToken {
					skip++
				}
			default:
				if sanitize.BlockTag(tag) {
					space()
				}
			}
		case html.EndTagToken:
			name, _ := z.TagName()
			switch tag := string(name); {
			case tag == "a" && in:
				closeLink()
			case (tag == "script" || tag == "style") && skip > 0:
				skip--
			case sanitize.BlockTag(tag):
				space()
			}
		case html.TextToken:
			if skip > 0 {
				continue
			}
			t := z.Text()
			all.Write(t)
			if in {
				label.Write(t)
			} else if bytes.IndexFunc(t, isWordRune) >= 0 {
				ends = ends[:0]
			}
		}
	}
}

// isPixel reports an image declared one or two pixels wide or high: a counter, not a picture. z is at
// the image's tag, with attributes left to read when more.
func isPixel(z *html.Tokenizer, more bool) bool {
	pixel := false
	for more {
		var k, v []byte
		k, v, more = z.TagAttr()
		if key := string(k); key == "width" || key == "height" {
			if n, err := strconv.Atoi(strings.TrimSpace(string(v))); err == nil && n <= 2 {
				pixel = true
			}
		}
	}
	return pixel
}

// isShort reports a text of fewer than shortTextRunes characters, those of Chinese, Japanese and
// Korean writing counted twice: one says about as much as two Latin letters.
func isShort(s string) bool {
	n := 0
	for _, r := range s {
		n++
		if r >= 0x1100 && isCJK(r) { // the first of them is U+1100
			n++
		}
		if n >= shortTextRunes {
			return false
		}
	}
	return true
}

// endsInEllipsis reports a text that breaks off: "…", "..." or "[…]", with any closing bracket or
// quotation mark after it.
func endsInEllipsis(text string) bool {
	t := strings.TrimRightFunc(text, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.In(r, unicode.Pe, unicode.Pf) || r == '"' || r == '\''
	})
	return strings.HasSuffix(t, "…") || strings.HasSuffix(t, "...")
}

var (
	readMoreStart = regexp.MustCompile(`^(?:read more|continue reading|continue to read|keep reading|read the rest|read the full|read full|read the whole|read the entire)\b`)
	readMoreWhole = regexp.MustCompile(`^(?:more|read on|continued|full story|full article|full post|see more|view more)$`)
)

// isReadMore reports a link whose words ask the reader to go on elsewhere.
func isReadMore(label string) bool {
	s := strings.ToLower(strings.TrimFunc(label, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) }))
	return readMoreStart.MatchString(s) || readMoreWhole.MatchString(s)
}

// cutShortFunc is LooksCutShort as a SQL function: (content_html, url, title, site_url, feed url,
// enclosures_json), NULLs read as "". Queries call it; no table, index or view may name it, so the
// database still opens in a program that does not have it.
const cutShortFunc = "kipple_cut_short"

// cutShortCall is the call of it for the aliases of an entry's title and address, of its text and of its feed.
func cutShortCall(item, content, feed string) string {
	return cutShortFunc + "(" + content + ".content_html, " + AddressSQL(item+".url") + ", " + wordsSQL(item+".title") + ", " +
		AddressSQL(feed+".site_url") + ", " + feed + ".url, " + content + ".enclosures_json)"
}

func init() {
	sqlite.MustRegisterDeterministicScalarFunction(cutShortFunc, 6, func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		s := func(i int) string { v, _ := args[i].(string); return v }
		if LooksCutShort(EntryShape{HTML: s(0), Link: s(1), Title: s(2), SiteURL: s(3), FeedURL: s(4), Enclosures: s(5)}) {
			return int64(1), nil
		}
		return int64(0), nil
	})
}
