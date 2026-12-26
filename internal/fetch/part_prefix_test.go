package fetch

import (
	"testing"

	ext "github.com/mmcdole/gofeed/extensions"
	"github.com/stretchr/testify/require"
)

// What an element is goes by its namespace, whatever its prefix is called. So the parser is given each with the namespace
// it has in the document, and one it takes for no text is counted.
func TestAPartIsBoundedForAnyPrefix(t *testing.T) {
	skipLargeTest(t)
	var count func(named map[string][]ext.Extension) int
	count = func(named map[string][]ext.Extension) (n int) {
		for _, list := range named {
			for _, e := range list {
				n += 1 + count(e.Children)
			}
		}
		return n
	}
	x := rep(`<a/>`, maxBuilt+10)
	for name, doc := range map[string]string{
		"a namespace called content": `<rss xmlns:c="content"><channel><item><c:encoded>` + x + `</c:encoded></item></channel></rss>`,
		"a second prefix for xmlns": `<rss xmlns:c="http://purl.org/rss/1.0/modules/content/" xmlns:d="xmlns" d:c="urn:c"><channel><item><c:encoded>` + x +
			`</c:encoded></item></channel></rss>`,
		"a prefix called url":  `<rss xml:base="https://a.example/"><channel><item><url:description xmlns:url="rss">` + x + `</url:description></item></channel></rss>`,
		"a prefix called type": atomFeed("", `<entry><type:content xmlns:type="http://www.w3.org/2005/Atom" type="html">`+x+`</type:content></entry>`),
	} {
		withParts(1, 1, func() {
			_, d, err := feedBody([]byte(doc))
			require.NoError(t, err)
			room, most := 1<<20, 0
			require.NoError(t, d.parts(nil, &room, func(p part) error {
				for _, it := range p.gf.Items {
					for _, named := range it.Extensions {
						most = max(most, count(named))
					}
				}
				return nil
			}))
			require.LessOrEqual(t, most, maxBuilt, name)
		})
	}
}
