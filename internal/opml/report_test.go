package opml

import (
	"errors"
	"strings"
	"testing"

	"github.com/WPTK/kipple/internal/feedurl"
	"github.com/stretchr/testify/require"
)

// An entity neither XML nor HTML defines refuses the file instead of becoming a name (issue #467); every name HTML
// defines decodes, and a bare & in a query still reads.
func TestParseEntities(t *testing.T) {
	t.Parallel()
	for _, doc := range []string{
		`<opml><body><outline text="&x;"><outline xmlUrl="https://a.test/f"/></outline></body></opml>`,
		`<opml><body><outline title="ok" xmlUrl="https://a.test/f?&x;"/></body></opml>`,
		`<opml><body><outline text="&my-ent;"><outline xmlUrl="https://a.test/f"/></outline></body></opml>`,
		`<opml><body><outline text="&_x;"><outline xmlUrl="https://a.test/f"/></outline></body></opml>`,
		`<opml><body><outline text="&a.b;"><outline xmlUrl="https://a.test/f"/></outline></body></opml>`,
		`<opml><body><outline text="&ampx;"><outline xmlUrl="https://a.test/f"/></outline></body></opml>`,
		`<opml><body><outline text="&#99999999;"><outline xmlUrl="https://a.test/f"/></outline></body></opml>`,
		`<opml><body><outline text="&#xZZ;"><outline xmlUrl="https://a.test/f"/></outline></body></opml>`,
		hostileOPMLSeeds()[0],
		hostileOPMLSeeds()[1],
	} {
		_, err := parse(strings.NewReader(doc))
		var bad *UndefinedEntityError
		require.True(t, errors.As(err, &bad), "%s: %v", doc, err)
	}
	_, err := parse(strings.NewReader("<opml>\n<body>\n<outline text=\"a &zz; b\"/></body></opml>"))
	require.EqualError(t, err, "opml: &zz; on line 3 is not an entity XML or HTML defines")

	d := parseString(t, `<opml><body><!-- &comment; -->
	<outline text="A&nbsp;B &hellip; &NewLine;C &amp;x;" xmlUrl="https://a.test/f?a=1&b=2"/></body></opml>`)
	require.Len(t, d.Feeds, 1)
	require.Equal(t, "A B … \nC &x;", d.Feeds[0].Title)
	require.Equal(t, "https://a.test/f?a=1&b=2", d.Feeds[0].URL)
}

// A file with no element at all (JSON) is not an OPML file, not a damaged one (issue #487); a blank one is empty.
func TestParseNoElement(t *testing.T) {
	t.Parallel()
	for _, doc := range []string{"", "   \n", "\xef\xbb\xbf", "\xff\xfe \x00\n\x00", "\xfe\xff\x00 \x00\n"} {
		_, err := Parse(strings.NewReader(doc))
		var empty *EmptyError
		require.ErrorAs(t, err, &empty, "%q", doc)
		require.True(t, empty.Blank)
		ref, ok := AsRefused(err)
		require.True(t, ok)
		require.Equal(t, "empty_opml", ref.Code)
	}
	for _, doc := range []string{`{"error":"not_found"}`} {
		_, err := parse(strings.NewReader(doc))
		require.ErrorIs(t, err, ErrNotOPML, "%q", doc)
	}
}

// Every feed outline is counted once (issue #487), the skip reasons are worded for an import, and an overlong
// address is refused (issue #470).
func TestImportCountsAndSkipReasons(t *testing.T) {
	t.Parallel()
	long := "https://long.test/" + strings.Repeat("a", 4096)
	db := openDB(t)
	r := importString(t, db, `<opml><body>
	<outline text="One" xmlUrl="https://one.test/f"/>
	<outline text="One again" xmlUrl="https://one.test/f"/>
	<outline text="F"><outline text="One in F" xmlUrl="http://one.test/f"/></outline>
	<outline text="Bad" xmlUrl="ftp://bad.test/f"/>
	<outline text="Long" xmlUrl="`+long+`" htmlUrl="`+long+`"/>
	<outline text="Site" xmlUrl="https://site.test/f" htmlUrl="`+long+`"/>
	</body></opml>`, ImportOptions{})
	require.Equal(t, 2, r.FeedsAdded)
	require.Equal(t, 2, r.FeedsRepeated, "the same address again, in the same folder or another")
	require.Len(t, r.Skipped, 2)
	require.Equal(t, 6, r.FeedsAdded+len(r.FeedsExisting)+len(r.Skipped)+r.FeedsRepeated, "every outline counted once")
	require.Equal(t, "not a web address (it must start with http:// or https://)", r.Skipped[0].Reason)
	require.Contains(t, r.Skipped[1].Reason, "longer than 4,096 characters")
	require.Equal(t, feedurl.TooLongMessage, r.Skipped[1].Reason)
	require.Less(t, len(r.Skipped[1].URL), 300, "the report cuts an overlong address")
	var site string
	require.NoError(t, db.Reader().QueryRow("SELECT site_url FROM feeds WHERE url = 'https://site.test/f'").Scan(&site))
	require.Empty(t, site, "an overlong site address is dropped")
}

// A repeated feed is reported once: as listed twice, or, when another folder had it too, as listed in several folders.
func TestImportReportsARepeatedFeedOnce(t *testing.T) {
	t.Parallel()
	r := importString(t, openDB(t), `<opml><body>
	<outline text="Same" xmlUrl="https://same.test/f"/>
	<outline text="Same" xmlUrl="https://same.test/f"/>
	<outline text="Same" xmlUrl="https://same.test/f"/>
	<outline text="Mixed" xmlUrl="https://mixed.test/f"/>
	<outline text="Mixed" xmlUrl="https://mixed.test/f"/>
	<outline text="F"><outline text="Mixed" xmlUrl="https://mixed.test/f"/></outline>
	</body></opml>`, ImportOptions{})
	require.Equal(t, 2, r.FeedsAdded)
	require.Equal(t, 4, r.FeedsRepeated)
	require.Equal(t, 1, r.FeedsListedTwice)
	require.Len(t, r.MembershipsDropped, 1)
	require.Equal(t, "https://mixed.test/f", r.MembershipsDropped[0].URL)
}
