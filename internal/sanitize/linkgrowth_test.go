package sanitize

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// Resolving links stops adding to an article at MaxLinkGrowth, counted as written. A link past it is dropped, never
// resolved against another address, and an absolute one is kept.
func TestLinkGrowthIsBounded(t *testing.T) {
	end := `<a href="rel">r</a><a href="https://abs.example/z">z</a>`
	for name, c := range map[string]struct{ base, src string }{
		"links":                   {strings.Repeat("a", 4000), strings.Repeat(`<a href=x>y</a>`, 10000)},
		"address that is escaped": {strings.Repeat("'", 4000), strings.Repeat(`<a href=x>y</a>`, 2500)},
		"srcset":                  {strings.Repeat("a", 4000), `<img srcset="` + strings.Repeat("a, ", 10000) + `">`},
		"srcset, escaped commas":  {strings.Repeat("a", 4000), `<img srcset="` + strings.Repeat("a&#44; ", 10000) + `">`},
	} {
		out := Absolutize(c.src+end, "https://example.com/"+c.base+"/", "https://site.example/")
		require.Less(t, len(out), MaxLinkGrowth+len(c.src)+10_000, name)
		require.Greater(t, len(out), MaxLinkGrowth/2, name)
		require.NotContains(t, out, "site.example", name)
		require.NotContains(t, out, "rel", name)
		require.Contains(t, out, `<a href="https://abs.example/z">z</a>`, name)
	}
}

// A base that is there but cannot be read is not passed over for the next one, which is another address.
func TestABaseThatCannotBeReadResolvesNothing(t *testing.T) {
	site := "https://site.example/"
	require.Equal(t, site+"x", NewLinks(nil, "", "no address", "mailto:a", site).Resolve("x"))
	long := "https://e.example/" + strings.Repeat("a", MaxAddress)
	for _, base := range []string{NoBase, long} {
		l := NewLinks(nil, base, site)
		require.Empty(t, l.Resolve("x"))
		require.Equal(t, "https://abs.example/", l.Resolve("https://abs.example/"))
	}
	require.NotEmpty(t, NewLinks(nil, long[:MaxAddress], site).Resolve("x"))

	require.Empty(t, ResolveURL(long, site))
	require.Equal(t, long[:MaxAddress], ResolveURL(long[:MaxAddress], site))
}

// An absolute address costs only what it grows by when it is written out, and once there is no room for that it is dropped.
func TestAbsoluteAddressesAreChargedForWhatTheyGrow(t *testing.T) {
	room := 10
	l := NewLinks(&room, "https://e.example/")
	require.Equal(t, "https://a.example/b", l.Resolve("https://a.example/b"))
	require.Equal(t, 10, room)
	require.Equal(t, "https://a.example/%C3%A9%C3%A9%C3%A9", l.Resolve("https://a.example/ééé"))
	require.Equal(t, -2, room)
	require.Empty(t, l.Resolve("https://a.example/é"))
	require.Empty(t, l.Resolve("rel"))
	require.Equal(t, "https://a.example/b", l.Resolve("https://a.example/b"))
}

// Some characters take four or five bytes in the HTML that is stored, so an article of them is cut earlier than its size
// says.
func TestCutHTMLCountsWhatIsWritten(t *testing.T) {
	for _, c := range []struct {
		s    string
		want int
	}{
		{strings.Repeat("a", 1000), 1000},
		{strings.Repeat("a", 1001), 1000},
		{strings.Repeat("'", 1000), 400},
		{strings.Repeat(`"`, 400), 400},
		{strings.Repeat("& ", 500), 666},
		{strings.Repeat("<", 1000), 500},
		{strings.Repeat(">", 1000), 500},
		{strings.Repeat("<b></b>", 100), 700}, // markup is written as it is
		{"<XMP>" + strings.Repeat("<b>", 500), 668},
		{`<b title="` + strings.Repeat("<b", 500), 0},
		{strings.Repeat("a", 500) + strings.Repeat(`"`, 500), 800},
	} {
		got, cut := CutHTML(c.s, 1000)
		require.Len(t, got, c.want)
		require.Equal(t, len(c.s) > c.want, cut)
		written, _ := Content(got)
		require.LessOrEqual(t, len(written), 2000)
	}
}

func TestJoinFields(t *testing.T) {
	for _, s := range []string{"", " ", "a", " a\n\tb  c ", "\u00a0a\u2003b"} {
		require.Equal(t, strings.Join(strings.Fields(s), " "), JoinFields(s))
	}
	words := strings.Repeat("a ", 1<<20) // a list of them would take sixteen megabytes
	res := testing.Benchmark(func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			JoinFields(words)
		}
	})
	require.Less(t, res.AllocedBytesPerOp(), int64(4<<20))
}

// Of a hundred thousand pictures only the addresses that can matter are worked out, and the best are still the best.
func TestLeadImagesResolvesOnlyWhatItMayKeep(t *testing.T) {
	room := 1 << 30
	l := NewLinks(&room, "https://e.example/"+strings.Repeat("a", 1000)+"/")
	got := LeadImages(strings.Repeat(`<img src="s.png">`, 3)+`<img src="a.png"><img src="b.png">`+strings.Repeat(`<img src="c.png">`, 10_000)+`<img src="big.png" width="900">`, 3, l)
	require.Len(t, got, 3)
	require.True(t, strings.HasSuffix(got[0], "/big.png"))
	require.True(t, strings.HasSuffix(got[1], "/s.png"))
	require.True(t, strings.HasSuffix(got[2], "/a.png"))
	require.Less(t, 1<<30-room, 20_000)
}

// An article can have a hundred thousand links inside its page, and each has a stand-in while it is cleaned.
func TestFragmentStandInsAreShort(t *testing.T) {
	const in = `<a href="#a">x</a>`
	require.Less(t, len(newShielded().shield(in)), len(in)+25)
}
