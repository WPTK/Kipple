package store

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestLooksCutShort(t *testing.T) {
	long := strings.Repeat("A sentence of an article that goes on for a while. ", 12) // about 600 characters
	p := func(s string) string { return "<p>" + s + "</p>" }
	for _, tc := range []struct {
		name string
		e    EntryShape
		want bool
	}{
		{"complete entry", EntryShape{HTML: p(long)}, false},
		{"title only", EntryShape{HTML: ""}, true},
		{"one line teaser", EntryShape{HTML: p("The council voted on Tuesday.")}, true},
		{"just under the limit", EntryShape{HTML: p(strings.Repeat("a", 299))}, true},
		{"at the limit", EntryShape{HTML: p(strings.Repeat("a", 300))}, false},
		{"just under the limit in Japanese", EntryShape{HTML: p(strings.Repeat("語", 149))}, true},
		{"at the limit in Japanese", EntryShape{HTML: p(strings.Repeat("語", 150))}, false},
		{"long summary ending in a full stop", EntryShape{HTML: p(long)}, false},
		{"long entry in Thai", EntryShape{HTML: p(strings.Repeat("วันนี้อากาศดีมาก", 25))}, false},
		{"very short with one thumbnail", EntryShape{HTML: `<img src="https://site.example/t.jpg">` + p("A short teaser.")}, true},

		{"ellipsis character", EntryShape{HTML: p(long + "And then…")}, true},
		{"three dots", EntryShape{HTML: p(long + "And then...")}, true},
		{"bracketed ellipsis", EntryShape{HTML: p(long + "And then [&#8230;]")}, true},
		{"bracketed dots", EntryShape{HTML: p(long + "And then [...]")}, true},
		{"ellipsis entity", EntryShape{HTML: p(long + "And then&hellip;")}, true},
		{"to be continued", EntryShape{HTML: p(long + "To be continued...")}, true},
		// The words of a link are read in English only: the link's words end the text, not the ellipsis.
		{"ellipsis before a link in another language", EntryShape{HTML: p(long + `Und dann… <a href="https://site.example/a">Weiterlesen</a>`)}, false},
		{"picture with a caption after a long entry", EntryShape{HTML: p(long) + `<figure><img src="https://site.example/1.jpg"><figcaption>The view.</figcaption></figure>`}, false},
		{"ellipsis before a closing quote", EntryShape{HTML: p(long + "“And then…”")}, true},
		{"ellipsis in the middle only", EntryShape{HTML: p(long + "Wait… it ends here.")}, false},
		{"ellipsis before a footer in another language", EntryShape{HTML: p(long+"Und dann [&#8230;]") + p(`Der Beitrag <a href="https://site.example/a?utm_source=rss">X</a> erschien zuerst auf <a href="https://site.example">Seite</a>.`)}, true},
		{"nothing but the footer", EntryShape{HTML: p(`The post <a href="https://site.example/a">A title</a> appeared first on <a href="https://site.example/">Site</a>.`)}, true},
		{"a footer that asks to read on stays", EntryShape{HTML: p(long) + p(`<a href="https://site.example/a">Read more</a> | <a href="https://site.example/">Site</a>`)}, true},
		{"a last paragraph naming only the site is the text", EntryShape{HTML: p(long+"And then…") + p(`Visit <a href="https://site.example/">the site</a> for more of this.`)}, false},
		{"pre is no paragraph", EntryShape{HTML: p(long) + `<pre>x := <a href="https://site.example/a">a</a> <a href="https://site.example/">b</a> done</pre>`}, false},
		{"ellipsis before the plugin footer", EntryShape{HTML: p(long+"And then [&#8230;]") + p(`The post <a href="https://site.example/a">A title</a> appeared first on <a href="https://site.example/">Site</a>.`)}, true},
		{"plugin footer on a complete entry", EntryShape{HTML: p(long) + p(`The post <a href="https://site.example/a">A title</a> appeared first on <a href="https://site.example/">Site</a>.`)}, false},

		{"read more link", EntryShape{HTML: p(long) + p(`<a href="https://site.example/a">Read more</a>`)}, true},
		{"continue reading with the title and an arrow", EntryShape{HTML: p(long + `<a href="https://site.example/a">Continue reading <span>A title</span> →</a>`)}, true},
		{"read the rest in brackets", EntryShape{HTML: p(long + `<a href="https://site.example/a">[Read the rest of this entry…]</a>`)}, true},
		{"a bare more link", EntryShape{HTML: p(long + `(<a href="https://site.example/a">more…</a>)`)}, true},
		{"read more link followed by a comments link", EntryShape{HTML: p(long) + p(`<a href="https://site.example/a">Read full article</a>`) + p(`<a href="https://site.example/a#comments">Comments</a>`)}, true},
		{"comments link alone", EntryShape{HTML: p(long) + p(`<a href="https://site.example/a#comments">Comments</a>`)}, false},
		{"read more link with words after it", EntryShape{HTML: p(`<a href="https://site.example/a">Read more</a> about this below. ` + long)}, false},
		{"ends in an ordinary link", EntryShape{HTML: p(long + `<a href="https://site.example/a">our earlier report</a>.`)}, false},
		{"ends in a link that only starts alike", EntryShape{HTML: p(long + `<a href="https://site.example/a">Reading list</a>`)}, false},
		{"more as part of a link", EntryShape{HTML: p(long + `<a href="https://site.example/a">more of the same</a>`)}, false},

		{"short post without a title", EntryShape{HTML: p("Shipped the new release today."), Title: "-"}, false},
		{"post without a title that breaks off", EntryShape{HTML: p("Shipped the new release today and…"), Title: "-"}, true},
		{"nothing at all and no title", EntryShape{HTML: "", Title: "-"}, true},

		{"video page", EntryShape{HTML: "", Link: "https://www.youtube.com/watch?v=abc", SiteURL: "https://www.youtube.com/channel/x", FeedURL: "https://www.youtube.com/feeds/videos.xml"}, false},
		{"short video page", EntryShape{HTML: p("A clip."), Link: "https://youtu.be/abc", SiteURL: "https://youtu.be/", FeedURL: "-"}, false},
		{"numbered video page", EntryShape{HTML: p("A clip."), Link: "https://vimeo.com/123456", SiteURL: "https://vimeo.com/", FeedURL: "-"}, false},
		{"a written page on a video host", EntryShape{HTML: p("A teaser."), Link: "https://vimeo.com/blog/post/news", SiteURL: "https://vimeo.com/", FeedURL: "-"}, true},

		{"whole post in Japanese", EntryShape{HTML: p(strings.Repeat("今日は良い天気でした。", 25))}, false},
		{"teaser in Japanese", EntryShape{HTML: p(strings.Repeat("今日は良い天気でした。", 6))}, true},
		{"Chinese ellipsis", EntryShape{HTML: p(strings.Repeat("这是文章的正文内容。", 40) + "……")}, true},

		{"long entry ending in a read more link", EntryShape{HTML: strings.Repeat(p(long), 40) + p(`<a href="https://site.example/a">Read more</a>`)}, true},
		{"long complete entry", EntryShape{HTML: p("Starts…") + strings.Repeat(p(long), 40)}, false},
		{"much markup, few words", EntryShape{HTML: p("A teaser.") + strings.Repeat(`<span class="x"></span>`, 1000)}, true},

		{"link blog", EntryShape{HTML: p("Worth your time."), Link: "https://elsewhere.test/story"}, false},
		{"link blog even with an ellipsis", EntryShape{HTML: p("They wrote that…"), Link: "https://elsewhere.test/story"}, false},
		{"another host of the same site", EntryShape{HTML: p("A teaser."), Link: "https://blog.site.example/a"}, true},
		{"the feed's address names the site", EntryShape{HTML: p("A teaser."), SiteURL: "https://hosting.test/", FeedURL: "https://site.example/feed"}, true},
		{"no site address known", EntryShape{HTML: p("A teaser."), SiteURL: "-", FeedURL: "-"}, false},
		{"kept from a link blog after unsubscribing", EntryShape{HTML: p("They wrote that…"), Link: "https://elsewhere.test/story", SiteURL: "-", FeedURL: "kipple:archive"}, false},
		{"no link to fetch", EntryShape{HTML: p("A teaser."), Link: "-"}, false},
		{"not a web link", EntryShape{HTML: p("A teaser."), Link: "mailto:someone@site.example"}, false},

		{"podcast", EntryShape{HTML: p("Show notes."), Enclosures: `[{"url":"https://site.example/e.mp3","type":"audio/mpeg"}]`}, false},
		{"file of no stated kind", EntryShape{HTML: p("Show notes."), Enclosures: `[{"url":"https://site.example/e"}]`}, false},
		{"picture enclosure on a teaser", EntryShape{HTML: p("A teaser."), Enclosures: `[{"url":"https://site.example/t.jpg","type":"image/jpeg"}]`}, true},

		{"picture only", EntryShape{HTML: `<p><img src="https://site.example/comic.png" alt="a long description of the drawing"></p>`}, false},
		{"player only", EntryShape{HTML: `<iframe src="https://www.youtube.com/embed/abc"></iframe>`}, false},
		{"counter pixel is no picture", EntryShape{HTML: `<img src="https://stats.test/p.gif" width="1" height="1">`}, true},
		{"gallery with captions", EntryShape{HTML: `<img src="https://site.example/1.jpg"><img src="https://site.example/2.jpg">` + p("Two views.")}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := tc.e
			for _, f := range []struct {
				v   *string
				def string
			}{{&e.Link, "https://site.example/a"}, {&e.SiteURL, "https://www.site.example/"}, {&e.FeedURL, "https://www.site.example/feed.xml"}, {&e.Title, "A title"}} {
				switch *f.v {
				case "":
					*f.v = f.def
				case "-":
					*f.v = ""
				}
			}
			require.Equal(t, tc.want, LooksCutShort(e))
		})
	}
}

// A long entry whose last 2 KB hold no words is read a growing window at a time from its end, not whole,
// and the answer is the one the whole entry gives.
func TestReadEndWidensFromTheEnd(t *testing.T) {
	markup := strings.Repeat("<p>"+strings.Repeat("A sentence of an article that goes on for a while. ", 8)+"</p>", 50) +
		strings.Repeat(`<figure><img src="https://site.example/a-rather-long-picture-name.jpg" alt=""></figure>`, 30)
	require.Greater(t, len(markup), 20_000)
	whole := scanMarkup(markup, nil)
	r := readEnd(markup)
	require.False(t, isShort(r.text))
	require.Less(t, len(r.text), len(whole.text)/2, "only the end was read")
	require.False(t, LooksCutShort(EntryShape{HTML: markup, Link: "https://site.example/a", SiteURL: "https://site.example/", FeedURL: "https://site.example/feed", Title: "A title"}))
}

func BenchmarkReadEndWordlessTail(b *testing.B) {
	markup := strings.Repeat("<p>"+strings.Repeat("A sentence of an article that goes on for a while. ", 8)+"</p>", 50) +
		strings.Repeat(`<figure><img src="https://site.example/a-rather-long-picture-name.jpg" alt=""></figure>`, 30)
	for b.Loop() {
		readEnd(markup)
	}
}
