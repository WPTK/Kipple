package extract

import (
	"fmt"
	"net/url"
	"regexp"
	"runtime"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/sanitize"
)

// A page with more elements than the limit is refused before a tree is built: the tokenizer counts the start tags, so
// a page of a million tiny elements does not hold a copy of each while the parser compares the count.
func TestPageWithTooManyElementsBuildsNoTree(t *testing.T) {
	u, err := url.Parse("https://example.com/a")
	require.NoError(t, err)
	page := "<html><body>" + strings.Repeat("<i></i>", 1_000_000) + "<p>" + strings.Repeat("word ", 300) + "</p></body></html>"

	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	_, err = readable([]byte(page), u.String(), u)
	runtime.ReadMemStats(&after)

	require.Error(t, err)
	require.Contains(t, err.Error(), "too large")
	// A tree of a million elements is well over 100 MB; the counted pass allocates the page's copy and little else.
	require.Less(t, after.TotalAlloc-before.TotalAlloc, uint64(48<<20))

	// Just under the limit still reads.
	ok := "<html><body><article>" + strings.Repeat("<span>a</span>", 5000) + "<p>" + strings.Repeat(para, 20) + "</p></article></body></html>"
	res, err := readable([]byte(ok), u.String(), u)
	require.NoError(t, err)
	require.NotEmpty(t, res.Text)
}

// Nor does one element with a million attributes cost a copy of each.
func TestPageWithATagOfManyAttributes(t *testing.T) {
	u, err := url.Parse("https://example.com/a")
	require.NoError(t, err)
	var tag strings.Builder
	for i := range 200_000 {
		fmt.Fprintf(&tag, " a%d", i)
	}
	page := "<html><body><article><i" + tag.String() + "></i><p>" + strings.Repeat(para, 20) + "</p></article></body></html>"
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	res, err := readable([]byte(page), u.String(), u)
	runtime.ReadMemStats(&after)
	require.NoError(t, err)
	require.NotEmpty(t, res.Text)
	require.Less(t, after.TotalAlloc-before.TotalAlloc, uint64(64<<20))
}

// An article longer than the bound handed to the cleaner is cut between tags: the cleaner is given at most the bound,
// whatever it returns.
func TestExtractedArticleIsCutBeforeTheCleaner(t *testing.T) {
	u, err := url.Parse("https://example.com/a")
	require.NoError(t, err)
	body := strings.Repeat("<p>"+para+"</p>", sanitize.MaxItemHTMLBytes/len("<p>"+para+"</p>")*2)

	given := -1
	orig := cleanArticle
	cleanArticle = func(html string, bases ...string) (string, string) {
		given = len(html)
		return orig(html, bases...)
	}
	t.Cleanup(func() { cleanArticle = orig })

	res, err := readable([]byte(article(body)), u.String(), u)
	require.NoError(t, err)
	require.LessOrEqual(t, given, sanitize.MaxItemHTMLBytes)
	require.Greater(t, given, sanitize.MaxItemHTMLBytes/2) // cut, not dropped
	require.LessOrEqual(t, len(res.HTML), sanitize.MaxItemHTMLBytes)

	// A reader is told, at the end. The words of that are not the article's: search and the word count are without them.
	require.True(t, strings.HasSuffix(res.HTML, cutNote))
	require.Equal(t, res.HTML, sanitize.Resanitize(res.HTML), "a later cleaning leaves it")
	require.NotContains(t, res.Text, "cut short")
	require.Equal(t, sanitize.WordCount(res.Text), res.WordCount)
	res, err = readable([]byte(article(longBody())), u.String(), u)
	require.NoError(t, err)
	require.NotContains(t, res.HTML, cutNote, "a whole one")

	// Whatever the cut is in ends before that line.
	row := "<tr><td><ul><li>" + strings.Repeat(para, 9) + ` <a href="https://example.com/b">` + para + "</a></li></ul></td></tr>"
	res, err = readable([]byte(article(longBody()+"<table>"+strings.Repeat(row, sanitize.MaxItemHTMLBytes/len(row)*2)+"</table>")), u.String(), u)
	require.NoError(t, err)
	require.Regexp(t, `</li></ul></td></tr></tbody>(</\w+>)*`+regexp.QuoteMeta(cutNote)+"$", res.HTML[len(res.HTML)-500:])
	res, err = readable([]byte("<html><body><article>"+longBody()+"<plaintext>"+strings.Repeat(para, sanitize.MaxItemHTMLBytes/len(para)*2)), u.String(), u)
	require.NoError(t, err)
	require.True(t, strings.HasSuffix(res.HTML, cutNote))
	require.NotContains(t, res.Text, "</", "nothing ends a <plaintext>")
}
