package fetch

import (
	"encoding/json"
	"mime"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/sanitize"
)

// identityFeed is what a stored feed and its articles are matched by and what tells an edit from no change: every
// field ParseFeed hands the store, including the ones the store-facing JSON leaves out. The goldens of
// TestIdentityGolden hold it for every fixture, so a change of the feed parser that changes an article's uid or hash
// fails here before it can bring stored articles in again as new or mark them edited.
type identityFeed struct {
	Format      string         `json:"format"`
	Title       string         `json:"title"`
	SiteURL     string         `json:"site_url"`
	Description string         `json:"description"`
	Updated     *time.Time     `json:"updated"`
	TTLMinutes  int            `json:"ttl_minutes"`
	Charset     string         `json:"charset"`
	Notes       []string       `json:"notes"`
	Items       []identityItem `json:"items"`
}

type identityItem struct {
	UID         string      `json:"uid"`
	AltUID      string      `json:"alt_uid"`
	GUID        string      `json:"guid"`
	RawLink     string      `json:"raw_link"`
	URL         string      `json:"url"`
	LinkHash    string      `json:"link_hash"`
	Title       string      `json:"title"`
	Author      string      `json:"author"`
	ContentHTML string      `json:"content_html"`
	ContentText string      `json:"content_text"`
	ImageURL    string      `json:"image_url"`
	Published   *time.Time  `json:"published"`
	Updated     *time.Time  `json:"updated"`
	Enclosures  []Enclosure `json:"enclosures"`
	Categories  []string    `json:"categories"`
	WordCount   int         `json:"word_count"`
	ContentHash string      `json:"content_hash"`
	TextHash    string      `json:"text_hash"`
}

func identityOf(f *Feed) identityFeed {
	out := identityFeed{
		Format: f.Format, Title: f.Title, SiteURL: f.SiteURL, Description: f.Description, Updated: f.Updated,
		TTLMinutes: f.TTLMinutes, Charset: f.Charset, Notes: f.Notes, Items: []identityItem{},
	}
	for _, it := range f.Items {
		out.Items = append(out.Items, identityItem{
			UID: it.UID, AltUID: it.AltUID, GUID: it.GUID, RawLink: it.RawLink, URL: it.URL, LinkHash: it.LinkHash,
			Title: it.Title, Author: it.Author, ContentHTML: it.ContentHTML, ContentText: it.ContentText,
			ImageURL: it.ImageURL, Published: it.Published, Updated: it.Updated, Enclosures: it.Enclosures,
			Categories: it.Categories, WordCount: it.WordCount, ContentHash: it.ContentHash, TextHash: it.TextHash,
		})
	}
	return out
}

// parseForIdentity parses as the fetcher does: the production content pipeline, the final URL and the HTTP charset.
func parseForIdentity(body []byte, feedURL, httpCharset, mode string) (*Feed, error) {
	return ParseFeed(body, ParseOptions{FeedURL: feedURL, HTTPCharset: httpCharset, DedupMode: mode, Content: sanitize.ContentIn})
}

// identityCases are the fixtures of TestIdentityGolden: a golden name, the fixture, the feed's final URL, the HTTP
// charset and the dedup mode.
var identityCases = []struct {
	name, file, feedURL, httpCharset, mode string
}{
	{"rss2", "rss2.xml", "https://example.com/feed.xml", "", ""},
	{"rss1", "rss1.xml", "https://rdf.example.org/index.rdf", "", ""},
	{"atom", "atom.xml", "https://atom.example.net/atom.xml", "", ""},
	{"jsonfeed", "jsonfeed.json", "https://json.example.com/feed.json", "", ""},
	{"missing-dates", "missing-dates.xml", "https://nodates.example.com/rss", "", ""},
	{"dup-guids-auto", "dup-guids.xml", "https://dup.example.com/rss", "", DedupAuto},
	{"dup-guids-link", "dup-guids.xml", "https://dup.example.com/rss", "", DedupLink},
	{"dup-guids-link-title", "dup-guids.xml", "https://dup.example.com/rss", "", DedupLinkTitle},
	{"charset-cp1252", "charset-cp1252.xml", "https://cs.example.com/", "", ""},
	{"charset-utf8-labelled-latin1", "charset-utf8-labelled-latin1.xml", "https://cs.example.com/", "", ""},
	{"charset-cp1252-labelled-utf8", "charset-cp1252-labelled-utf8.xml", "https://cs.example.com/", "windows-1252", ""},
	{"charset-undeclared-cp1252", "charset-undeclared-cp1252.xml", "https://cs.example.com/", "", ""},
	{"charset-shiftjis", "charset-shiftjis.xml", "https://cs.example.com/", "", ""},
	{"charset-utf16le-bom", "charset-utf16le-bom.xml", "https://cs.example.com/", "", ""},
	{"charset-utf8-bom", "charset-utf8-bom.xml", "https://cs.example.com/", "", ""},
	{"rdf-about", "identity/rdf-about.xml", "https://rdf.example.org/index.rdf", "", ""},
	{"rss09", "identity/rss09.xml", "https://old.example.org/rss.rdf", "", ""},
	{"rss-authors", "identity/rss-authors.xml", "https://authors.example.com/rss", "", ""},
	{"atom-authors", "identity/atom-authors.xml", "https://atom-authors.example.net/atom", "", ""},
	{"json-authors", "identity/json-authors.json", "https://json-authors.example.com/feed.json", "", ""},
	{"atom-ids", "identity/atom-ids.xml", "https://atom-ids.example.net/atom", "", ""},
	{"atom-hrefs", "identity/atom-hrefs.xml", "https://atom-hrefs.example.net/atom", "", ""},
	{"rss-atomlink", "identity/rss-atomlink.xml", "https://atomlink.example.com/rss", "", ""},
	{"lead-ws-bom", "identity/lead-ws-bom.xml", "https://lead.example.com/rss", "", ""},
	{"lead-bom-ws", "identity/lead-bom-ws.xml", "https://lead.example.com/rss", "", ""},
	{"atom-xhtml", "identity/atom-xhtml.xml", "https://atom-xhtml.example.net/atom", "", ""},
	{"atom-xhtml-escaped", "identity/atom-xhtml-escaped.xml", "https://atom-xhtml-escaped.example.net/atom", "", ""},
	{"rss-xmlbase", "identity/rss-xmlbase.xml", "https://rss-base.example.com/feed", "", ""},
	{"rss-dc", "identity/rss-dc.xml", "https://rss-dc.example.com/rss", "", ""},
	{"atom-xmlbase", "identity/atom-xmlbase.xml", "https://atom-base.example.net/atom", "", ""},
	{"json-noversion", "identity/json-noversion.json", "https://json-noversion.example.com/feed.json", "", ""},
	{"json-bareversion", "identity/json-bareversion.json", "https://json-bare.example.com/feed.json", "", ""},
	{"rss-rdfabout", "identity/rss-rdfabout.xml", "https://rss-about.example.com/rss", "", ""},
	{"rss-link-href", "identity/rss-link-href.xml", "https://rss-href.example.com/rss", "", ""},
	{"rss-enclosure-base", "identity/rss-enclosure-base.xml", "https://rss-enc.example.com/feed/rss", "", ""},
	{"atom-id-dots", "identity/atom-id-dots.xml", "https://atom-dots.example.net/atom", "", ""},
	{"atom-href-control", "identity/atom-href-control.xml", "https://atom-ctl.example.net/atom", "", ""},
	{"rss-comments", "identity/rss-comments.xml", "https://rss-cmt.example.com/rss", "", ""},
	{"atom-comments", "identity/atom-comments.xml", "https://atom-cmt.example.net/atom", "", ""},
	{"atom-xhtml-base", "identity/atom-xhtml-base.xml", "https://atom-xb.example.net/atom", "", ""},
}

// TestIdentityGolden pins, per fixture, every stored article's uid, the inputs it is made from, and both hashes. It
// must pass unchanged on every version of the feed parser: a golden that changes is an article that comes in again
// as new, or counts as edited, on every server that upgrades. Regenerate only for a deliberate change, with -update.
func TestIdentityGolden(t *testing.T) {
	for _, tc := range identityCases {
		t.Run(tc.name, func(t *testing.T) {
			body, err := os.ReadFile(filepath.Join("testdata", filepath.FromSlash(tc.file)))
			require.NoError(t, err)
			f, err := parseForIdentity(body, tc.feedURL, tc.httpCharset, tc.mode)
			require.NoError(t, err)
			got, err := json.MarshalIndent(identityOf(f), "", "  ")
			require.NoError(t, err)
			got = append(got, '\n')

			golden := filepath.Join("testdata", "golden", "identity", tc.name+".json")
			if *update {
				require.NoError(t, os.MkdirAll(filepath.Dir(golden), 0o755))
				require.NoError(t, os.WriteFile(golden, got, 0o644))
			}
			want, err := os.ReadFile(golden)
			require.NoError(t, err, "missing golden; run go test ./internal/fetch -run TestIdentityGolden -update")
			require.Equal(t, string(want), string(got))
		})
	}
}

// TestIdentityDump writes the identity record of every saved feed under $KIPPLE_IDENTITY_DUMP/feeds (a <id>.body file
// of the bytes as served beside a <id>.meta.json of {url, finalURL, status, contentType}) to
// $KIPPLE_IDENTITY_DUMP/out-$KIPPLE_IDENTITY_LABEL.json, so two versions of the feed parser can be compared on real
// feeds. It is a tool for a maintainer upgrading the parser and is skipped unless the variable is set.
func TestIdentityDump(t *testing.T) {
	dir := os.Getenv("KIPPLE_IDENTITY_DUMP")
	if dir == "" {
		t.Skip("KIPPLE_IDENTITY_DUMP is not set")
	}
	label := os.Getenv("KIPPLE_IDENTITY_LABEL")
	require.NotEmpty(t, label, "KIPPLE_IDENTITY_LABEL names the output file")
	metas, err := filepath.Glob(filepath.Join(dir, "feeds", "*.meta.json"))
	require.NoError(t, err)
	sort.Strings(metas)
	type result struct {
		Error string        `json:"error,omitempty"`
		Feed  *identityFeed `json:"feed,omitempty"`
	}
	out := map[string]result{}
	for _, m := range metas {
		id := strings.TrimSuffix(filepath.Base(m), ".meta.json")
		raw, err := os.ReadFile(m)
		require.NoError(t, err)
		var meta struct {
			URL, FinalURL, ContentType string
			Status                     int
		}
		require.NoError(t, json.Unmarshal(raw, &meta))
		body, err := os.ReadFile(filepath.Join(dir, "feeds", id+".body"))
		require.NoError(t, err)
		charset := ""
		if _, params, err := mime.ParseMediaType(meta.ContentType); err == nil {
			charset = params["charset"]
		}
		feedURL := meta.FinalURL
		if feedURL == "" {
			feedURL = meta.URL
		}
		f, err := parseForIdentity(body, feedURL, charset, "")
		if err != nil {
			out[id] = result{Error: err.Error()}
			continue
		}
		rec := identityOf(f)
		out[id] = result{Feed: &rec}
	}
	got, err := json.MarshalIndent(out, "", "  ")
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "out-"+label+".json"), append(got, '\n'), 0o644))
	t.Logf("%d feeds written to out-%s.json", len(out), label)
}
