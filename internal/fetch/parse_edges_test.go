package fetch

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/mmcdole/gofeed"
	ext "github.com/mmcdole/gofeed/extensions"
	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/sanitize"
)

// Edges of the parser's rules, found by mutation testing: each test fails if a limit moves by one or a check flips.

// A future date is capped at now: a dated entry from the future ties with an undated one (which takes the time of
// the fetch), and the tie goes to the undated entry, which gets the higher id.
func TestNewestEntriesCapIsNow(t *testing.T) {
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	at := func(d time.Duration) *time.Time { t := now.Add(d); return &t }
	require.Equal(t, []int{0}, newestEntries([]*time.Time{nil, at(12 * time.Hour)}, 1, now))
	require.Equal(t, []int{0}, newestEntries([]*time.Time{nil, at(48 * time.Hour)}, 1, now))
	require.Equal(t, []int{1}, newestEntries([]*time.Time{at(-time.Hour), at(time.Hour)}, 1, now), "a future date outranks a past one")
	// Both capped: the later real date wins, in either document order; a full tie goes to the earlier entry.
	require.Equal(t, []int{0}, newestEntries([]*time.Time{at(72 * time.Hour), at(48 * time.Hour)}, 1, now))
	require.Equal(t, []int{1}, newestEntries([]*time.Time{at(48 * time.Hour), at(72 * time.Hour)}, 1, now))
	require.Equal(t, []int{0, 1}, newestEntries([]*time.Time{at(time.Hour), at(time.Hour), at(time.Hour)}, 2, now))
	require.Equal(t, []int{1, 2}, newestEntries([]*time.Time{at(-time.Hour), at(time.Hour), at(time.Hour)}, 2, now))
}

// A document may nest exactly MaxNesting elements; one more is refused. The scan stops when the root closes.
func TestNestingEdges(t *testing.T) {
	doc := func(depth int, after string) []byte {
		return []byte(`<?xml version="1.0"?><rss version="2.0">` + strings.Repeat("<a>", depth-1) + strings.Repeat("</a>", depth-1) + "</rss>" + after)
	}
	require.NoError(t, scanErr(doc(MaxNesting, "")))
	require.Error(t, scanErr(doc(MaxNesting+1, "")))
	require.NoError(t, scanErr(doc(2, strings.Repeat("<b>", MaxNesting+1))), "nothing after the root is read")
}

// A date after the unix epoch is kept; the epoch itself and earlier ones, in any zone, are treated as none.
func TestValidTimeEpochEdge(t *testing.T) {
	in := time.Date(1970, 1, 1, 0, 0, 1, 0, time.UTC)
	require.NotNil(t, validTime(&in))
	half := time.Date(1970, 1, 1, 0, 0, 0, 500_000_000, time.UTC)
	require.NotNil(t, validTime(&half))
	out := time.Date(1969, 12, 31, 23, 59, 59, 0, time.UTC)
	require.Nil(t, validTime(&out))
	epoch := time.Unix(0, 0).UTC()
	require.Nil(t, validTime(&epoch))
	// The epoch written west of UTC reads as 1969, east of UTC as a negative instant at year 1970.
	west := time.Date(1969, 12, 31, 19, 0, 0, 0, time.FixedZone("", -5*3600))
	require.Nil(t, validTime(&west))
	east := time.Date(1970, 1, 1, 0, 0, 0, 0, time.FixedZone("", 3600))
	require.Nil(t, validTime(&east))
}

// media:content counts as an image by its type or its medium, and only with a usable URL; otherwise the thumbnail.
func TestMediaImageOrder(t *testing.T) {
	m := func(content ...map[string]string) map[string][]ext.Extension {
		out := map[string][]ext.Extension{"thumbnail": {{Attrs: map[string]string{"url": "https://x.example/thumb.jpg"}}}}
		for _, a := range content {
			out["content"] = append(out["content"], ext.Extension{Attrs: a})
		}
		return out
	}
	require.Equal(t, "https://x.example/c.jpg", mediaImage(m(map[string]string{"type": "IMAGE/jpeg", "url": "https://x.example/c.jpg"}), nil))
	require.Equal(t, "https://x.example/c.jpg", mediaImage(m(map[string]string{"medium": "image", "url": "https://x.example/c.jpg"}), nil))
	require.Equal(t, "https://x.example/thumb.jpg", mediaImage(m(map[string]string{"type": "video/mp4", "url": "https://x.example/c.mp4"}), nil))
	require.Equal(t, "https://x.example/thumb.jpg", mediaImage(m(map[string]string{"type": "image/jpeg", "url": ""}), nil))
}

// An item keeps at most imagesPerItem images.
func TestPickImagesLimit(t *testing.T) {
	var html strings.Builder
	for i := range imagesPerItem + 2 {
		fmt.Fprintf(&html, `<p><img src="https://x.example/%d.jpg" width="600" height="400"></p>`, i)
	}
	got := pickImages(&gofeed.Item{}, html.String(), nil)
	require.Len(t, got, imagesPerItem)
	require.Equal(t, "https://x.example/0.jpg", got[0])
	// The limit holds across the sources, not only within the content's own images.
	got = pickImages(&gofeed.Item{Image: &gofeed.Image{URL: "https://x.example/lead.jpg"}}, html.String(), nil)
	require.Len(t, got, imagesPerItem)
	require.Equal(t, "https://x.example/lead.jpg", got[0])
}

// An entry with only an image (no text, link, guid or enclosure) is kept, keyed on its image.
func TestImageOnlyEntryIsKept(t *testing.T) {
	f, err := ParseFeed([]byte(`<?xml version="1.0"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>Photos</title>
<item><media:thumbnail url="https://x.example/p.jpg"/></item></channel></rss>`), ParseOptions{})
	require.NoError(t, err)
	require.Len(t, f.Items, 1)
	require.Equal(t, "https://x.example/p.jpg", f.Items[0].GUID)
}

// A numeric reference to no character is dropped, at each edge of the ranges that are characters.
func TestDecodeReferenceEdges(t *testing.T) {
	for ref, want := range map[string]string{
		"&#0;": "", "&#1;": "\x01", "&#xD7FF;": "\uD7FF", "&#xD800;": "", "&#xDFFF;": "", "&#xE000;": "\uE000",
		"&#x10FFFF;": "\U0010FFFF", "&#x110000;": "", "&#9999999;": "", "&#xFFFD;": "", "&#x2019;": "’",
		"&amp;": "&", "&notit;": "&notit;",
	} {
		require.Equal(t, want, decodeReference(ref), ref)
	}
}

// The character ranges of the name rules, each one in at both ends and out one step past them.
func TestNameRuleRanges(t *testing.T) {
	for r, want := range map[rune]bool{0xDFFFF: false, 0xE0000: true, 0xE007F: true, 0xE0080: false} {
		require.Equal(t, want, isTag(r), "isTag %U", r)
	}
	for r, want := range map[rune]bool{0xFDFF: false, 0xFE00: true, 0xFE0F: true, 0xFE10: false, 0xE00FF: false, 0xE0100: true, 0xE01EF: true, 0xE01F0: false} {
		require.Equal(t, want, needsBase(r), "needsBase %U", r)
	}
	// A cut before a character that extends the one before it moves back; before any other it stays.
	for r, extends := range map[rune]bool{
		0xFDFF: false, 0xFE00: true, 0xFE0F: true, 0xFE10: false,
		0x1F3FA: false, 0x1F3FB: true, 0x1F3FF: true, 0x1F400: false,
		0xE001F: false, 0xE0020: true, 0xE007F: true, 0xE0080: false,
	} {
		want := 2
		if extends {
			want = 1
		}
		require.Equal(t, want, clusterStart([]rune{'a', 'b', r}, 2), "%U", r)
	}
}

// A cut never splits a flag, counting regional indicators back to the very first character, at both ends of their
// range; a run of marks is cut at its base, never before the first character; either end of the text is kept.
func TestClusterStartFlagsAndMarks(t *testing.T) {
	flags := []rune("\U0001F1FA\U0001F1F8\U0001F1E6\U0001F1FF") // US, AZ
	require.Equal(t, 0, clusterStart(flags, 1))
	require.Equal(t, 2, clusterStart(flags, 2))
	require.Equal(t, 2, clusterStart(flags, 3))
	require.Equal(t, 1, clusterStart([]rune{'a', 0x1F1E5, 0x1F1E6}, 1), "U+1F1E5 is not a regional indicator")
	require.Equal(t, 2, clusterStart([]rune{'a', 0x1F1FF, 0x1F200}, 2), "U+1F200 is not one either")

	// Both ends of the text are boundaries: the start stays, and the end is never moved back or read past.
	require.Equal(t, 0, clusterStart([]rune("\u0301a"), 0))
	require.Equal(t, 2, clusterStart([]rune("a\u0301"), 2))
	require.Equal(t, 1, clusterStart(flags[:1], 1))

	marks := "a" + strings.Repeat("\u0301", 300)
	require.NotPanics(t, func() { require.Equal(t, MaxTitleRunes, len([]rune(CleanName(marks)))) })
}

// Categories: blanks dropped, each cut to MaxCategoryRunes, at most MaxCategories.
func TestItemCategoriesEdges(t *testing.T) {
	require.Equal(t, []string{"a", "b"}, itemCategories([]string{" ", "a", "", "b"}))
	long := strings.Repeat("é", MaxCategoryRunes+1)
	require.Equal(t, []string{strings.Repeat("é", MaxCategoryRunes)}, itemCategories([]string{long}))
	var many []string
	for i := range MaxCategories + 5 {
		many = append(many, fmt.Sprintf("c%d", i))
	}
	got := itemCategories(many)
	require.Len(t, got, MaxCategories)
	require.Equal(t, "c19", got[MaxCategories-1])
}

// A negative or zero ttl is no hint; a positive one is kept.
func TestTTLEdges(t *testing.T) {
	for ttl, want := range map[string]int{"-5": 0, "0": 0, "1": 1} {
		f, err := ParseFeed([]byte(`<?xml version="1.0"?><rss version="2.0"><channel><title>t</title><ttl>`+ttl+`</ttl><item><title>i</title></item></channel></rss>`), ParseOptions{})
		require.NoError(t, err)
		require.Equal(t, want, f.TTLMinutes, ttl)
	}
}

// A picture URL that declares a size under 300 px is small; one that declares none, or a larger one, is not.
func TestSmallPicture(t *testing.T) {
	for raw, want := range map[string]bool{
		"https://x.example/a.jpg?resize=55%2C55":      true,
		"https://x.example/a.jpg?resize=55,55":        true,
		"https://x.example/a.jpg?w=120":               true,
		"https://x.example/a.jpg?width=299&height=10": true,
		"https://x.example/logo-150x150.png":          true,
		"https://x.example/a.jpg?resize=800%2C600":    false,
		"https://x.example/a.jpg?w=300":               false,
		"https://x.example/a-1200x630.jpg":            false,
		"https://x.example/a.jpg":                     false,
		"https://x.example/a.jpg?id=55":               false,
		"://bad":                                      false,
	} {
		require.Equal(t, want, SmallPicture(raw), raw)
	}
}

// A picture the feed names with a declared size under 300 px ranks behind the body's own pictures; with no body
// picture it is still the lead. media:content width and height count as well as the URL.
func TestPickImagesSmallFeedPictureRanksBehindBodyPictures(t *testing.T) {
	body := `<p><img src="https://x.example/body.jpg" width="600" height="400"></p>`
	small := map[string][]ext.Extension{"content": {{Attrs: map[string]string{"type": "image/jpeg", "url": "https://x.example/s.jpg?resize=55%2C55"}}}}
	got := pickImages(&gofeed.Item{Extensions: map[string]map[string][]ext.Extension{"media": small}}, body, nil)
	require.Equal(t, []string{"https://x.example/body.jpg", "https://x.example/s.jpg?resize=55%2C55"}, got)

	got = pickImages(&gofeed.Item{Extensions: map[string]map[string][]ext.Extension{"media": small}}, "<p>text</p>", nil)
	require.Equal(t, []string{"https://x.example/s.jpg?resize=55%2C55"}, got)

	attrs := map[string][]ext.Extension{"content": {{Attrs: map[string]string{"medium": "image", "url": "https://x.example/m.jpg", "width": "100", "height": "80"}}}}
	got = pickImages(&gofeed.Item{Extensions: map[string]map[string][]ext.Extension{"media": attrs}}, body, nil)
	require.Equal(t, []string{"https://x.example/body.jpg", "https://x.example/m.jpg"}, got)

	enc := &gofeed.Item{Enclosures: []*gofeed.Enclosure{{URL: "https://x.example/e-150x150.jpg", Type: "image/jpeg"}}}
	require.Equal(t, []string{"https://x.example/body.jpg", "https://x.example/e-150x150.jpg"}, pickImages(enc, body, nil))

	// A fair size, or none declared, keeps the feed's picture first.
	big := map[string][]ext.Extension{"content": {{Attrs: map[string]string{"type": "image/jpeg", "url": "https://x.example/b.jpg?resize=800%2C600", "width": "800"}}}}
	got = pickImages(&gofeed.Item{Extensions: map[string]map[string][]ext.Extension{"media": big}}, body, nil)
	require.Equal(t, []string{"https://x.example/b.jpg?resize=800%2C600", "https://x.example/body.jpg"}, got)
}

// gofeed copies an RSS media:content picture into the item's image, so the size attributes on that element
// must still decide whether it is small, whichever way they point.
func TestParseFeedRSSMediaContentSizeAttributesDecide(t *testing.T) {
	doc := func(url, w, h string) []byte {
		return []byte(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>t</title><link>https://x.example/</link>
<item><title>a</title><link>https://x.example/a</link><guid>a</guid>
<description><![CDATA[<p><img src="https://x.example/body.jpg" width="600" height="400"></p>]]></description>
<media:content url="` + url + `" medium="image" width="` + w + `" height="` + h + `"/></item></channel></rss>`)
	}
	lead := func(url, w, h string) string {
		f, err := ParseFeed(doc(url, w, h), ParseOptions{})
		require.NoError(t, err)
		require.Len(t, f.Items, 1)
		return f.Items[0].ImageURL
	}
	require.Equal(t, "https://x.example/body.jpg", lead("https://x.example/m.jpg", "100", "80"))
	require.Equal(t, "https://x.example/p-150x150.jpg", lead("https://x.example/p-150x150.jpg", "1200", "800"))
}

// An entry can list a hundred thousand pictures, and each is looked up once, not compared with all before it.
func TestManySmallPictures(t *testing.T) {
	gi := &gofeed.Item{}
	for i := range 300_000 {
		gi.Enclosures = append(gi.Enclosures, &gofeed.Enclosure{URL: fmt.Sprintf("http://a.example/%d?w=1", i), Type: "image/png"})
	}
	start := time.Now()
	require.Equal(t, []string{gi.Enclosures[0].URL, gi.Enclosures[1].URL, gi.Enclosures[2].URL, gi.Enclosures[3].URL}, pickImages(gi, "", sanitize.NewLinks(nil)))
	require.Less(t, time.Since(start), 30*time.Second) // about one; minutes when each is compared with all before it
}

// A feed's title is read from its start: the rest of a long one could not be shown.
func TestFeedTitleReadsOnlyTheStart(t *testing.T) {
	require.Equal(t, strings.Repeat("é", MaxTitleRunes), FeedTitle(strings.Repeat("é", MaxTitleRunes)))
	require.Equal(t, "a", FeedTitle("  a"+strings.Repeat(" ", maxRawTitle)+"b"))
	long := strings.Repeat("&amp;amp; ", 1<<20)
	require.Less(t, bytesAllocated(func() { FeedTitle(long) }), uint64(4<<20))
}
