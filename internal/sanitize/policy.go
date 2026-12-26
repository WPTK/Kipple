package sanitize

import (
	"crypto/rand"
	"encoding/hex"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"unicode"

	"github.com/microcosm-cc/bluemonday"
	"golang.org/x/net/html"

	"github.com/WPTK/kipple/internal/pace"
)

var (
	policyOnce sync.Once
	policy     *bluemonday.Policy
)

// embedTail is what may follow an embed's id: nothing, or a query or fragment
// (start time, playlist, privacy hash). Never more path: the id ends the path,
// so a source cannot climb out of the player ("/embed/x/../../elsewhere").
const embedTail = `([?#][^\s"'<>\\]*)?$`

// youtubeEmbed is a YouTube player: /embed/ and an 11-character video id (the
// shape of every YouTube id, and of the "videoseries" and "live_stream" players).
var youtubeEmbed = regexp.MustCompile(`^https://(www\.)?(youtube\.com|youtube-nocookie\.com)/embed/[A-Za-z0-9_-]{11}` + embedTail)

// httpAddress is what the policy keeps as an address on source[src] and video[poster].
var httpAddress = regexp.MustCompile(`(?i)^https?://`)

// embedSrc is every iframe source the policy keeps: YouTube and Vimeo players.
var embedSrc = regexp.MustCompile("(?:" + youtubeEmbed.String() + ")|(?:" + vimeoEmbed.String() + ")")

// FeedPolicy is the bluemonday policy for feed content (design §4.4 step 3):
// UGCPolicy plus media elements and YouTube and Vimeo embeds, absolute URLs only.
func FeedPolicy() *bluemonday.Policy {
	policyOnce.Do(func() {
		p := bluemonday.UGCPolicy()
		p.RequireParseableURLs(true)
		p.AllowRelativeURLs(false)

		p.AllowElements("picture", "figure", "figcaption")
		p.AllowAttrs("srcset", "sizes", "media", "type").OnElements("source", "img")
		p.AllowAttrs("src").Matching(httpAddress).OnElements("source")
		p.AllowAttrs("width", "height", "loading", "decoding").OnElements("img")

		p.AllowElements("video", "audio")
		p.AllowAttrs("poster").Matching(httpAddress).OnElements("video")
		p.AllowAttrs("src", "controls", "preload", "loop", "muted", "playsinline", "width", "height").OnElements("video")
		p.AllowAttrs("src", "controls", "preload", "loop").OnElements("audio")
		p.AllowURLSchemes("http", "https", "mailto", "tel")

		p.AllowAttrs("src").Matching(embedSrc).OnElements("iframe")
		p.AllowAttrs("width", "height", "allowfullscreen", "frameborder", "sandbox").OnElements("iframe")
		// sandbox has to be an allowed attribute or bluemonday drops it and writes
		// sandbox="" (a blank player in Reader clients); IframesToLinks sets the
		// value and this filters it to the tokens Kipple grants.
		p.RequireSandboxOnIFrame(bluemonday.SandboxAllowScripts, bluemonday.SandboxAllowSameOrigin,
			bluemonday.SandboxAllowPresentation, bluemonday.SandboxAllowPopups)
		policy = p
	})
	return policy
}

// Content is the per-item content pipeline (design §4.4): resolve URLs against
// the base chain, sanitize, then derive plain text. It matches fetch.ContentFunc.
func Content(rawHTML string, bases ...string) (htmlOut, text string) {
	return ContentIn(rawHTML, NewLinks(nil, bases...))
}

// ContentIn is Content for an article whose links are resolved by l.
func ContentIn(rawHTML string, l *Links) (htmlOut, text string) {
	sh := newShielded()
	in := pace.NewReader(strings.NewReader(sh.shield(IframesToLinks(absolutize(rawHTML, l)))))
	htmlOut = strings.TrimSpace(sh.unshield(FeedPolicy().SanitizeReader(in).String()))
	return htmlOut, PlainText(htmlOut)
}

// fragmentShield stands in for the document while bluemonday runs. Its URL
// validation drops scheme-less values, and relative URLs cannot be allowed
// without weakening every other URL attribute, so in-page anchors ("#fn1",
// footnotes) travel as absolute URLs on a host of their own and are turned back
// into bare fragments afterwards. Every a[href] beginning with "#" is shielded,
// whatever characters follow (Absolutize keeps all of them).
//
// Each shielded href becomes fragmentShield + <nonce>/<index>, short because an article can have a hundred thousand; the
// original fragment is kept out of band, so it needs no escaping to survive the policy,
// and the nonce is random per call, so a literal shield URL in feed HTML is
// never mistaken for one of ours.
const fragmentShield = "http://"

type shielded struct {
	nonce string
	frags []string
}

func newShielded() *shielded {
	var n [6]byte
	if _, err := rand.Read(n[:]); err != nil {
		panic("sanitize: crypto/rand: " + err.Error())
	}
	return &shielded{nonce: hex.EncodeToString(n[:])}
}

func (s *shielded) prefix() string { return fragmentShield + s.nonce + "/" }

// shield rewrites a[href="#..."] to a placeholder URL; every other href is left
// exactly as it was.
func (s *shielded) shield(src string) string {
	if !strings.Contains(src, "#") {
		return src
	}
	var b strings.Builder
	b.Grow(len(src) + 32)
	z := newTokenizer(src)
	for {
		switch z.Next() {
		case html.ErrorToken:
			return b.String()
		case html.StartTagToken, html.SelfClosingTagToken:
			raw := append([]byte(nil), z.Raw()...)
			t := z.Token()
			changed := false
			if t.Data == "a" {
				for i, a := range t.Attr {
					if v := strings.TrimSpace(a.Val); strings.EqualFold(a.Key, "href") && strings.HasPrefix(v, "#") {
						t.Attr[i].Val = s.prefix() + strconv.Itoa(len(s.frags))
						s.frags = append(s.frags, v)
						changed = true
					}
				}
			}
			if changed {
				b.WriteString(t.String())
			} else {
				b.Write(raw)
			}
		default:
			b.Write(z.Raw())
		}
	}
}

// unshield restores the original fragments of the hrefs shield produced.
func (s *shielded) unshield(out string) string {
	pre := `href="` + s.prefix()
	if !strings.Contains(out, pre) {
		return out
	}
	var b strings.Builder
	for {
		i := strings.Index(out, pre)
		if i < 0 {
			b.WriteString(out)
			return b.String()
		}
		b.WriteString(out[:i])
		rest := out[i+len(pre):]
		j := 0
		for j < len(rest) && rest[j] >= '0' && rest[j] <= '9' {
			j++
		}
		n, err := strconv.Atoi(rest[:j])
		if j == 0 || j >= len(rest) || rest[j] != '"' || err != nil || n >= len(s.frags) {
			// not ours after all (cannot happen with a random nonce): keep as is
			b.WriteString(pre)
			out = rest
			continue
		}
		b.WriteString(`href="` + html.EscapeString(s.frags[n]) + `"`)
		out = rest[j+1:]
	}
}

// WordCount counts the words of plain text: runs of characters between spaces, and each Chinese or
// Japanese character (Han, Hiragana, Katakana) on its own, since those scripts put no spaces between
// words. Korean puts spaces between words and counts by them. Punctuation from U+3000 on separates
// like a space. Text in other scripts counts as len(strings.Fields(text)) (unicode.IsSpace) without
// building the slice.
func WordCount(text string) int {
	n, inWord := 0, false
	for _, r := range text {
		if r >= 0x1100 && countsPerChar(r) { // none of them is below U+1100
			inWord = false
			n++
		} else if unicode.IsSpace(r) || r >= 0x3000 && unicode.IsPunct(r) {
			inWord = false
		} else if !inWord {
			inWord = true
			n++
		}
	}
	return n
}

// countsPerChar reports a character WordCount counts as a word on its own: Han or Kana.
func countsPerChar(r rune) bool {
	return unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana)
}

// IsCJK reports a Han, Kana or Hangul character.
func IsCJK(r rune) bool {
	return unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul)
}

// PolicyVersion names the feed policy and pipeline above, and WordCount. Stored article HTML is cleaned
// again, and its words counted again, once, when a database was last cleaned under a different version (a
// restored backup, or this number raised after the policy or the counter changed), so old rows never keep
// a weaker policy or an older count than new ones. 3: WordCount counts each Han and Kana character. 4: an embed always has
// its end tag, and what follows it is markup again.
const PolicyVersion = 4

// Resanitize cleans stored article HTML again with the current policy. HTML the pipeline already
// produced comes back unchanged. Its tags are limited as a feed's are (LimitTags).
func Resanitize(stored string) string {
	out, _ := Content(LimitTags(openSelfClosed(LimitTags(stored))))
	return out
}

// maxEscapes is the most times openSelfClosed reads one text again.
const maxEscapes = 8

// openSelfClosed gives back the markup after a "<iframe ... />". Up to version 3 that tag was stored as it is and all
// after it as text, since HTML knows no self-closing iframe: the reader showed its tags as words. Every cleaning since
// (a restore, the first start of a release that raised the version) escaped that text once more, so it is read until a
// tag shows.
func openSelfClosed(stored string) string {
	if !strings.Contains(stored, "<iframe") {
		return stored
	}
	var b strings.Builder
	b.Grow(len(stored))
	z := newTokenizer(stored)
	for inside := false; ; {
		tt := z.Next()
		if tt == html.ErrorToken {
			return b.String()
		}
		raw := string(z.Raw())
		if inside && tt == html.TextToken {
			for n := 0; n == 0 || n < maxEscapes && !strings.Contains(raw, "<") && strings.Contains(raw, "lt;"); n++ {
				raw = html.UnescapeString(raw)
			}
		}
		b.WriteString(raw)
		name, _ := z.TagName()
		inside = tt == html.SelfClosingTagToken && string(name) == "iframe"
	}
}
