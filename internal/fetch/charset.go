package fetch

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"golang.org/x/net/html/charset"
	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/unicode"
	"golang.org/x/text/encoding/unicode/utf32"
	"golang.org/x/text/transform"
)

// Decoded is a feed body converted to UTF-8.
type Decoded struct {
	Body     []byte // UTF-8, BOM stripped, XML declaration rewritten to utf-8
	Source   string // charset the bytes were decoded from (canonical name)
	Repaired bool   // the declared/HTTP charset was overridden because it lied
	BodyHash string // hex sha256 of Body (feeds.body_hash)
	Size     int    // the bytes it was decoded from
}

var xmlDeclRe = regexp.MustCompile(`(?is)\A\s*<\?xml\b[^>]*?\bencoding\s*=\s*(["'])([^"']+)(["'])`)

// DecodeBody implements design §4.4 "Charset": gofeed only honours the XML
// declaration, so we decode to UTF-8 ourselves and hand it clean bytes.
//
//  1. A BOM wins.
//  2. Else the XML declaration's encoding (as xmlDeclRe reads it, else as the
//     parser's grammar does, parserDeclEncoding), else the HTTP charset, else
//     UTF-8.
//  3. If UTF-8 was chosen but the bytes are not valid UTF-8, retry with the
//     HTTP charset, then windows-1252.
//  4. Decode, rewrite encoding= to utf-8 (also where the parser's own reading of
//     the declaration finds it, rewriteParserDecl), sha256 the decoded bytes.
//
// One addition to the design (reported in the step notes): a declared
// single-byte-labelled body (windows-125x, ISO-8859-x, ...) that is in fact
// valid UTF-8 with multi-byte sequences is decoded as UTF-8. That is the
// common "declares latin1, sends UTF-8" lie, and honouring the label would
// produce mojibake. utf-16/utf-32 labels without a BOM are ignored.
//
// DecodeBody may modify body (and the returned Body may alias it): a UTF-8
// body is not copied and its XML declaration is rewritten in place. The caller
// must own the slice and not rely on its bytes afterwards.
func DecodeBody(body []byte, httpCharset string) Decoded {
	var (
		enc      encoding.Encoding
		name     string
		repaired bool
		size     = len(body)
	)

	bom := false
	switch {
	case bytes.HasPrefix(body, []byte{0xEF, 0xBB, 0xBF}):
		body = body[3:]
		enc, name = encoding.Nop, "utf-8"
	case bytes.HasPrefix(body, []byte{0xFF, 0xFE, 0x00, 0x00}):
		// Checked before UTF-16LE: its BOM (FF FE) is a prefix of this one.
		enc, name = utf32.UTF32(utf32.LittleEndian, utf32.IgnoreBOM), "utf-32le"
		body = body[4:]
		bom = true
	case bytes.HasPrefix(body, []byte{0x00, 0x00, 0xFE, 0xFF}):
		enc, name = utf32.UTF32(utf32.BigEndian, utf32.IgnoreBOM), "utf-32be"
		body = body[4:]
		bom = true
	case bytes.HasPrefix(body, []byte{0xFF, 0xFE}):
		enc, name = unicode.UTF16(unicode.LittleEndian, unicode.IgnoreBOM), "utf-16le"
		body = body[2:]
		bom = true
	case bytes.HasPrefix(body, []byte{0xFE, 0xFF}):
		enc, name = unicode.UTF16(unicode.BigEndian, unicode.IgnoreBOM), "utf-16be"
		body = body[2:]
		bom = true
	}

	if enc == nil {
		head := body[:min(len(body), 1024)]
		declared := ""
		if m := xmlDeclRe.FindSubmatch(head); m != nil {
			declared = string(m[2])
		} else if b := trimLeadingBlank(head); len(b) > 0 {
			// A declaration only the parser's grammar reads (a NUL before it, a ">" in an earlier quoted value):
			// the label rewriteParserDecl rewrites is the one the body is decoded from.
			if from, to, ok := parserDeclEncoding(b); ok {
				declared = string(b[from:to])
			}
		}
		enc, name = lookup(declared)
		if enc == nil {
			enc, name = lookup(httpCharset)
		}
		if enc == nil {
			enc, name = encoding.Nop, "utf-8"
		}
	}

	if !bom {
		if name == "utf-8" {
			// Also reached after a UTF-8 BOM: the BOM does not vouch for the bytes.
			if !utf8.Valid(body) {
				repaired = true
				if e, n := lookup(httpCharset); e != nil && n != "utf-8" {
					enc, name = e, n
				} else {
					enc, name = lookup("windows-1252")
				}
			}
		} else if isSingleByte(name) && utf8.Valid(body) && hasMultiByte(body) {
			// Any single-byte label that is really valid multi-byte UTF-8 lied.
			enc, name, repaired = encoding.Nop, "utf-8", true
		}
	}

	out := body
	if enc != encoding.Nop {
		if dec, err := convert(enc, body); err == nil {
			out = dec
		}
	}
	out = rewriteParserDecl(rewriteProlog(rewriteDecl(out)))

	sum := sha256.Sum256(out)
	return Decoded{Body: out, Source: name, Repaired: repaired, BodyHash: hex.EncodeToString(sum[:]), Size: size}
}

// convert is transform.Bytes for a decoder, in a buffer of the right size: one that grows until the text fits takes
// four times the body.
func convert(enc encoding.Encoding, body []byte) ([]byte, error) {
	n, err := io.Copy(io.Discard, transform.NewReader(bytes.NewReader(body), enc.NewDecoder()))
	if err != nil {
		return nil, err
	}
	out := make([]byte, n)
	_, err = io.ReadFull(transform.NewReader(bytes.NewReader(body), enc.NewDecoder()), out)
	return out, err
}

// lookup maps a label to an encoding and its canonical name; (nil, "") when
// the label is empty or unknown.
func lookup(label string) (encoding.Encoding, string) {
	if label == "" {
		return nil, ""
	}
	e, n := charset.Lookup(label)
	if e == nil {
		return nil, ""
	}
	// UTF-16/32 without a BOM is a wrong label for an XML feed (the XML
	// declaration itself would be unreadable); ignore it and fall through.
	if strings.HasPrefix(n, "utf-16") || strings.HasPrefix(n, "utf-32") {
		return nil, ""
	}
	if n == "utf-8" {
		return encoding.Nop, n
	}
	return e, n
}

// isSingleByte reports whether a canonical WHATWG encoding name is one of the
// single-byte code pages (the multi-byte CJK and UTF-16 names never match).
func isSingleByte(name string) bool {
	for _, p := range []string{"windows-125", "iso-8859-", "koi8-", "ibm866", "macintosh", "x-mac-cyrillic"} {
		if strings.HasPrefix(name, p) {
			return true
		}
	}
	return false
}

func hasMultiByte(b []byte) bool {
	for _, c := range b {
		if c >= 0xC2 {
			return true
		}
	}
	return false
}

// rewriteDecl replaces the declared encoding with utf-8 so gofeed's XML
// decoder does not try to convert an already-converted body again. An
// already-"utf-8" value returns b untouched, a 5-byte value is overwritten in
// place, and only a value of another length copies the body.
func rewriteDecl(b []byte) []byte {
	loc := xmlDeclRe.FindSubmatchIndex(b)
	if loc == nil {
		return b
	}
	// loc[4]:loc[5] is the encoding value.
	const want = "utf-8"
	val := b[loc[4]:loc[5]]
	if string(val) == want {
		return b
	}
	if len(val) == len(want) {
		copy(val, want)
		return b
	}
	return slices.Concat(b[:loc[4]], []byte(want), b[loc[5]:])
}

// leadingBlank are the bytes that may come before the first markup of a feed document: XML whitespace, NUL and the
// bytes of a byte order mark. They are exactly the bytes gofeed 1.5's type detection skipped, so a document that
// parsed then still parses.
const leadingBlank = " \r\n\t\xfe\xff\x00\xef\xbb\xbf"

// trimLeadingBlank drops the leading run of leadingBlank bytes. The parse starts at the first markup whatever comes
// before it, so whitespace before a byte order mark or a byte order mark before whitespace never decides whether a
// document parses.
func trimLeadingBlank(b []byte) []byte {
	i := 0
	for i < len(b) && strings.IndexByte(leadingBlank, b[i]) >= 0 {
		i++
	}
	return b[i:]
}

// rewriteProlog rewrites the encoding of every <?xml ...?> instruction between the start of the document and its
// first element, as rewriteDecl does for the first. encoding/xml honours the encoding of every such instruction it
// meets, wrapping one more converter round the rest of the document each time, so an instruction left in a body that
// is already UTF-8 converts it again. It reads an instruction as encoding/xml does: the target is exactly "xml" and
// the value is what follows the first "encoding=" when a quote comes next. An instruction inside the root element is
// left alone: the parse refuses such a document (errCharsetSwitch).
func rewriteProlog(b []byte) []byte {
	var out []byte // the rewritten body, built only when an instruction needs it
	last, i := 0, 0
	for {
		for i < len(b) && strings.IndexByte(leadingBlank, b[i]) >= 0 {
			i++ // the bytes trimLeadingBlank drops before the parse
		}
		rest := b[i:]
		switch {
		case bytes.HasPrefix(rest, []byte("<?")):
			end := bytes.Index(rest[2:], []byte("?>")) // after the "<?", whose "?" is not the start of the closer
			if end < 0 {
				return finishProlog(out, b, last)
			}
			end += 2
			if from, to, ok := declaredEncoding(rest[2:end]); ok && string(rest[2+from:2+to]) != "utf-8" {
				if out == nil {
					out = make([]byte, 0, len(b))
				}
				out = append(append(out, b[last:i+2+from]...), "utf-8"...)
				last = i + 2 + to
			}
			i += end + 2
		case bytes.HasPrefix(rest, []byte("<!--")):
			end := bytes.Index(rest[4:], []byte("-->"))
			if end < 0 {
				return finishProlog(out, b, last)
			}
			i += 4 + end + 3
		default:
			return finishProlog(out, b, last)
		}
	}
}

func finishProlog(out, b []byte, last int) []byte {
	if out == nil {
		return b
	}
	return append(out, b[last:]...)
}

// declaredEncoding finds the encoding value of an xml declaration's content (what follows "<?"), as encoding/xml does.
func declaredEncoding(pi []byte) (from, to int, ok bool) {
	if !bytes.HasPrefix(pi, []byte("xml")) || len(pi) > 3 && !strings.ContainsRune(" \t\r\n", rune(pi[3])) {
		return 0, 0, false
	}
	idx := bytes.Index(pi, []byte("encoding="))
	if idx < 0 || idx+len("encoding=") >= len(pi) {
		return 0, 0, false
	}
	from = idx + len("encoding=")
	quote := pi[from]
	if quote != '\'' && quote != '"' {
		return 0, 0, false
	}
	n := bytes.IndexByte(pi[from+1:], quote)
	if n < 0 {
		return 0, 0, false
	}
	return from + 1, from + 1 + n, true
}

// rewriteParserDecl rewrites to utf-8 the encoding the feed parser's charset sniff reads from b once trimLeadingBlank
// has dropped its leading bytes, as ParseDecoded does before the parse. That sniff reads a declaration by its own
// grammar (parserDeclEncoding), which finds a value in declarations xmlDeclRe does not match, and a body the parser
// decoded again from a charset Kipple did not decode it from would not be the bytes the checks before the parse read
// (feedBody). The body is returned as it is when the parser would read utf-8 or nothing.
func rewriteParserDecl(b []byte) []byte {
	lead := len(b) - len(trimLeadingBlank(b))
	from, to, ok := parserDeclEncoding(b[lead:])
	if !ok || string(b[lead+from:lead+to]) == "utf-8" {
		return b
	}
	return slices.Concat(b[:lead+from], []byte("utf-8"), b[lead+to:])
}

// parserDeclEncoding finds the bounds of the encoding value of a leading XML declaration as the feed parser's charset
// sniff reads it: gofeed 1.7.0's parseXMLDeclEncoding (internal/shared/charsetconv.go, MIT licence, listed in
// THIRD_PARTY_NOTICES.md). The declaration is "<?xml" and XML whitespace after leading XML whitespace, up to the first
// "?>"; it is read as name = "value" pairs, each after whitespace, with whitespace allowed round "=" and either quote,
// and the reading stops at the first pair that does not fit. ok is false when no pair is named encoding. The parser
// reads only its first 1024 bytes; this reads the whole declaration, so it finds a value whenever the parser does.
func parserDeclEncoding(b []byte) (from, to int, ok bool) {
	isSpace := func(c byte) bool { return c == ' ' || c == '\t' || c == '\r' || c == '\n' }
	i := 0
	for i < len(b) && isSpace(b[i]) {
		i++
	}
	if !bytes.HasPrefix(b[i:], []byte("<?xml")) {
		return 0, 0, false
	}
	i += len("<?xml")
	if i >= len(b) || !isSpace(b[i]) {
		return 0, 0, false // <?xml-stylesheet ...?> and the like
	}
	end := bytes.Index(b[i:], []byte("?>"))
	if end < 0 {
		return 0, 0, false
	}
	end += i
	for i < end {
		ws := i
		for i < end && isSpace(b[i]) {
			i++
		}
		if i == ws || i >= end {
			return 0, 0, false
		}
		name := i
		for i < end && !isSpace(b[i]) && b[i] != '=' {
			i++
		}
		nameEnd := i
		for i < end && isSpace(b[i]) {
			i++
		}
		if i >= end || b[i] != '=' {
			return 0, 0, false
		}
		i++
		for i < end && isSpace(b[i]) {
			i++
		}
		if i >= end || b[i] != '"' && b[i] != '\'' {
			return 0, 0, false
		}
		quote := b[i]
		i++
		val := i
		for i < end && b[i] != quote {
			i++
		}
		if i >= end {
			return 0, 0, false
		}
		if string(b[name:nameEnd]) == "encoding" {
			return val, i, true
		}
		i++
	}
	return 0, 0, false
}
