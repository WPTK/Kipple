package fetch

import (
	gatom "github.com/mmcdole/gofeed/atom"
	grss "github.com/mmcdole/gofeed/rss"
)

// readLegacyFacts is readFacts for a document the parser was given whole.
func readLegacyFacts(body []byte, orig any) legacyFacts {
	switch f := orig.(type) {
	case *gatom.Feed:
		return readFacts(body, true, atomIDsNeedBase(body, f.Entries))
	case *grss.Feed:
		return readFacts(body, false, false)
	}
	return legacyFacts{}
}
