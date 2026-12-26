package sanitize

import (
	"net/url"
	"regexp"
	"strings"

	"golang.org/x/net/html"
)

// EmbedSandbox is the sandbox the stored YouTube/Vimeo iframes carry. bluemonday
// would otherwise write sandbox="", which blocks the player's script and shows
// a blank box in Reader clients that render the stored
// HTML. The four tokens are what the tap-to-load iframe uses (design 7.8); the
// page is never a same-origin parent of the player, so they are the least the
// player needs. Only the two allowlisted hosts ever reach this.
const EmbedSandbox = "allow-scripts allow-same-origin allow-presentation allow-popups"

// vimeoEmbed is a Vimeo player: /video/ and a numeric id, then embedTail.
var vimeoEmbed = regexp.MustCompile(`^https://player\.vimeo\.com/video/[0-9]{1,20}` + embedTail)

// IframesToLinks is the ingest pre-pass that runs before bluemonday (design
// 4.4): a YouTube or Vimeo iframe is kept for the policy to vet, any other
// iframe with an absolute http(s) source becomes a plain link paragraph
// ("Embedded content from host"), and an iframe without a usable source goes,
// with an empty comment in its place, which keeps the text on its two sides
// apart until the policy drops it. Before this the policy dropped every other
// iframe silently. Markup without an iframe comes back byte for byte.
func IframesToLinks(src string) string {
	if !strings.Contains(strings.ToLower(src), "<iframe") {
		return src
	}
	var b strings.Builder
	b.Grow(len(src))
	z := newTokenizer(src)
	skip := 0
	for {
		tt := z.Next()
		if tt == html.ErrorToken {
			return b.String()
		}
		raw := append([]byte(nil), z.Raw()...)
		if skip > 0 {
			switch tt {
			case html.StartTagToken:
				if z.Token().Data == "iframe" {
					skip++
				}
			case html.EndTagToken:
				if z.Token().Data == "iframe" {
					skip--
				}
			}
			continue
		}
		if tt != html.StartTagToken && tt != html.SelfClosingTagToken {
			b.Write(raw)
			continue
		}
		t := z.Token()
		if t.Data != "iframe" {
			b.Write(raw)
			continue
		}
		if tt == html.StartTagToken {
			skip = 1
		}
		u := attrVal(t, "src")
		if youtubeEmbed.MatchString(u) || vimeoEmbed.MatchString(u) {
			// Re-emit the opening tag (with the stored sandbox, see EmbedSandbox)
			// and the end tag the skip would swallow.
			setAttr(&t, "sandbox", EmbedSandbox)
			b.WriteString(t.String())
			b.WriteString("</iframe>")
			continue
		}
		if p, err := url.Parse(u); err == nil && isHTTP(u) && p.Hostname() != "" {
			host := strings.TrimPrefix(strings.ToLower(p.Hostname()), "www.")
			b.WriteString(`<p><a href="` + html.EscapeString(u) + `">Embedded content from ` + html.EscapeString(host) + `</a></p>`)
		} else {
			b.WriteString("<!---->")
		}
	}
}
