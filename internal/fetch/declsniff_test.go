package fetch

import (
	"bytes"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"golang.org/x/text/encoding/japanese"
)

// parserLabel is the encoding the feed parser's charset sniff reads from a body ParseDecoded hands it, "" for none.
func parserLabel(body []byte) string {
	b := trimLeadingBlank(body)
	from, to, ok := parserDeclEncoding(b)
	if !ok {
		return ""
	}
	return string(b[from:to])
}

// TestDeclarationParserReadsIsRewritten: a declaration Kipple's regular expression misses but the parser's charset
// sniff reads (a ">" inside an earlier quoted value, spaces round "=", a NUL before it) must not make the parser decode
// the body with another charset than the scan read it in. ISO-2022-JP hides the closing tags between its escapes from
// a reader that takes the bytes as they are; the body is decoded from the charset the parser reads, so the scan sees
// the nesting and refuses the document before the parser's own depth limit is reached.
func TestDeclarationParserReadsIsRewritten(t *testing.T) {
	nest := strings.Repeat("<x:a>\x1b$B</x:a>\x1b(B", 3000)
	for _, lead := range []string{"", "\x00", " \x00\n"} {
		body := lead + `<?xml version="1.0" standalone="a>b" encoding = "iso-2022-jp"?>` +
			`<rss version="2.0" xmlns:x="urn:x"><channel><title>t</title>` + nest +
			`<item><title>one</title><guid>g1</guid></item></channel></rss>`

		dec := DecodeBody([]byte(body), "")
		require.Equal(t, "iso-2022-jp", dec.Source, "lead %q", lead)
		require.Equal(t, "utf-8", parserLabel(dec.Body), "lead %q", lead)

		_, err := ParseFeed([]byte(body), ParseOptions{FeedURL: "https://decl.example.com/rss"})
		require.ErrorIs(t, err, errTooDeep, "lead %q", lead)
	}
}

// TestDeclaredCharsetParserReads: a declaration that only the parser's grammar reads (a NUL before it, a ">" inside
// an earlier quoted value) still decides the charset the body is decoded from, so the one reading that rewrites the
// label also picks the decoder and a Shift_JIS feed is not read as windows-1252.
func TestDeclaredCharsetParserReads(t *testing.T) {
	sjis, err := japanese.ShiftJIS.NewEncoder().String("日本語のタイトル")
	require.NoError(t, err)
	for _, decl := range []string{
		"\x00<?xml version=\"1.0\" encoding=\"Shift_JIS\"?>",
		`<?xml version="1.0" standalone="a>b" encoding="Shift_JIS"?>`,
	} {
		body := decl + `<rss version="2.0"><channel><title>` + sjis + `</title>` +
			`<item><title>` + sjis + `</title><guid>g1</guid></item></channel></rss>`
		dec := DecodeBody([]byte(body), "")
		require.Equal(t, "shift_jis", dec.Source, "%q", decl)
		require.False(t, dec.Repaired, "%q", decl)
		require.Contains(t, string(dec.Body), "日本語のタイトル", "%q", decl)
		require.Equal(t, "utf-8", parserLabel(dec.Body), "%q", decl)

		f, err := ParseFeed([]byte(body), ParseOptions{FeedURL: "https://decl.example.com/rss"})
		require.NoError(t, err, "%q", decl)
		require.Len(t, f.Items, 1)
		require.Equal(t, "日本語のタイトル", f.Items[0].Title, "%q", decl)
	}
}

// declGrammarRows are declarations and the encoding value the parser's grammar reads from each, "" for none.
var declGrammarRows = map[string]string{
	`<?xml version="1.0" encoding="x"?>`:                    "x",
	`<?xml version="1.0" encoding = 'x'?>`:                  "x",
	"<?xml\tversion='1.0'\nencoding\t=\r\"x\"?>":            "x",
	`<?xml version="1.0" standalone="a>b" encoding="x"?>`:   "x",
	`<?xml version="encoding='y'" encoding="x"?>`:           "x",
	`<?xml version="1.0" encoding=" x "?>`:                  " x ",
	`<?xml version="1.0" bogus encoding="x"?>`:              "",
	`<?xml version="1.0" encoding=x?>`:                      "",
	`<?xml-stylesheet encoding="x"?>`:                       "",
	`<?xml version="1.0" encoding="x"`:                      "",
	`<?xml version="1.0"?><rss encoding="x"/>`:              "",
	`<!-- c --><?xml version="1.0" encoding="x"?>`:          "",
	` <?xml version="1.0" encoding="x"?>`:                   "x",
	`<?xml version="1.0" myencoding="y" encoding="x"?><r/>`: "x",
}

// TestParserDeclEncodingGrammar pins the copy of the parser's reading of an XML declaration.
func TestParserDeclEncodingGrammar(t *testing.T) {
	for in, want := range declGrammarRows {
		got := ""
		if from, to, ok := parserDeclEncoding([]byte(in)); ok {
			got = in[from:to]
		}
		require.Equal(t, want, got, in)
	}
}

// TestDeclarationShapesHideNoNesting runs the hidden-nesting check of TestDeclarationParserReadsIsRewritten through
// ParseFeed for every declaration shape the parser's grammar reads an encoding from, with ISO-2022-JP as that value.
// Whatever charset Kipple decodes the body from, the parser must read the same text: a document Kipple's scan finds
// too deep is refused by that scan, and one it reads otherwise parses as the scan read it. A release of the parser that
// read one of these declarations differently would decode the body again, see nesting the scan did not, and fail here.
func TestDeclarationShapesHideNoNesting(t *testing.T) {
	nest := strings.Repeat("<x:a>\x1b$B</x:a>\x1b(B", 3000)
	jis, err := japanese.ISO2022JP.NewEncoder().String("日本語")
	require.NoError(t, err)
	for in, want := range declGrammarRows {
		if want == "" {
			continue
		}
		from, to, ok := parserDeclEncoding([]byte(in))
		require.True(t, ok, in)
		decl := in[:from] + "iso-2022-jp" + in[to:strings.Index(in, "?>")+2]
		body := decl + `<rss version="2.0" xmlns:x="urn:x"><channel><title>t</title>` + nest +
			`<item><title>one</title><guid>g1</guid></item></channel></rss>`

		dec := DecodeBody([]byte(body), "")
		require.Equal(t, "utf-8", parserLabel(dec.Body), "%q", decl)
		_, err := ParseFeed([]byte(body), ParseOptions{FeedURL: "https://decl.example.com/rss"})
		if dec.Source == "iso-2022-jp" {
			require.ErrorIs(t, err, errTooDeep, "%q: the scan sees the nesting", decl)
			// The same declaration over a shallow document: the parser returns the text as Kipple decoded it, so it
			// read the rewritten declaration as utf-8 and decoded nothing again.
			text := decl + `<rss version="2.0"><channel><title>t</title><item><title>` + jis +
				`</title><guid>g1</guid></item></channel></rss>`
			f, err := ParseFeed([]byte(text), ParseOptions{FeedURL: "https://decl.example.com/rss"})
			require.NoError(t, err, "%q", decl)
			require.Len(t, f.Items, 1)
			require.Equal(t, "日本語", f.Items[0].Title, "%q", decl)
			continue
		}
		// Decoded from another label (an earlier "encoding=" inside a quoted value): the scan reads the closing
		// tags, so neither its check nor the parser's own depth limit may be what stops the document.
		require.NotErrorIs(t, err, errTooDeep, "%q", decl)
		if err != nil {
			require.NotContains(t, err.Error(), "nesting", "%q: the parser decoded the body again", decl)
		}
	}
}

// TestRewriteParserDeclLeavesUTF8Alone: a body whose declaration already says utf-8 is returned as it is.
func TestRewriteParserDeclLeavesUTF8Alone(t *testing.T) {
	for _, in := range []string{`<?xml version="1.0" encoding="utf-8"?><rss/>`, `<rss/>`, ``, `<?xml version="1.0"?><rss/>`} {
		b := []byte(in)
		got := rewriteParserDecl(b)
		require.Equal(t, in, string(got))
		if len(b) > 0 {
			require.Same(t, &b[0], &got[0])
		}
	}
	got := rewriteParserDecl([]byte("\x00 <?xml version=\"1.0\" a=\">\" encoding = 'shift_jis'?><rss/>"))
	require.True(t, bytes.HasSuffix(got, []byte(`encoding = 'utf-8'?><rss/>`)), "%q", got)
}
