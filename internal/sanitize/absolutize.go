package sanitize

import (
	"slices"
	"strings"

	"golang.org/x/net/html"
)

// urlAttrs lists the URL-bearing attributes per element that Absolutize
// resolves (design §4.4 step 2). srcset is handled separately.
var urlAttrs = map[string][]string{
	"a":      {"href"},
	"img":    {"src"},
	"video":  {"poster", "src"},
	"audio":  {"src"},
	"source": {"src"},
	"iframe": {"src"},
}

// TextOnly are the elements whose content HTML reads as text up to their end tag. One that is written "<iframe ... />", as
// XHTML does, has no end tag, so it gets one: what follows it is the article's.
var TextOnly = map[string]bool{"iframe": true, "noembed": true, "noframes": true, "noscript": true, "script": true, "style": true, "textarea": true, "title": true, "xmp": true}

// Absolutize resolves every URL attribute in an HTML fragment against the
// base chain (first usable base wins, see ResolveURL). A value that cannot be
// resolved to an absolute http(s) URL is dropped, except fragment-only hrefs
// ("#fn1") and mailto:/tel: hrefs, which are kept verbatim. Markup that is not
// touched is emitted by the tokenizer unchanged.
func Absolutize(src string, bases ...string) string {
	return absolutize(src, NewLinks(nil, bases...))
}

func absolutize(src string, l *Links) string {
	if src == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(src) + 64)
	z := newTokenizer(src)
	for {
		tt := z.Next()
		switch tt {
		case html.ErrorToken:
			return b.String()
		case html.StartTagToken, html.SelfClosingTagToken:
			raw := append([]byte(nil), z.Raw()...)
			t := z.Token()
			changed := rewriteTag(&t, l)
			if tt == html.SelfClosingTagToken && TextOnly[t.Data] {
				z.NextIsNotRawText()
				t.Type = html.StartTagToken
				b.WriteString(t.String() + "</" + t.Data + ">")
			} else if changed {
				b.WriteString(t.String())
			} else {
				b.Write(raw)
			}
		default:
			b.Write(z.Raw())
		}
	}
}

// rewriteTag mutates t's attributes; it reports whether anything changed.
func rewriteTag(t *html.Token, l *Links) bool {
	names := urlAttrs[t.Data]
	isSrcset := t.Data == "img" || t.Data == "source"
	if len(names) == 0 && !isSrcset {
		return false
	}
	changed := false
	out := t.Attr[:0:0]
	for _, a := range t.Attr {
		key := strings.ToLower(a.Key)
		switch {
		case contains(names, key):
			nv, keep := resolveAttr(t.Data, key, a.Val, l)
			if !keep {
				changed = true
				continue
			}
			if nv != a.Val {
				changed = true
			}
			a.Val = nv
		case isSrcset && key == "srcset":
			nv := mapSrcset(a.Val, l.Resolve)
			if nv == "" {
				changed = true
				continue
			}
			if nv != a.Val {
				changed = true
			}
			a.Val = nv
		}
		out = append(out, a)
	}
	t.Attr = out
	return changed
}

func contains(l []string, s string) bool {
	return slices.Contains(l, s)
}

func resolveAttr(tag, key, val string, l *Links) (string, bool) {
	v := strings.TrimSpace(val)
	if tag == "a" && key == "href" {
		low := strings.ToLower(v)
		if strings.HasPrefix(v, "#") || strings.HasPrefix(low, "mailto:") || strings.HasPrefix(low, "tel:") {
			return v, true
		}
	}
	abs := l.Resolve(v)
	return abs, abs != ""
}

// mapSrcset applies fn to each candidate URL of a srcset value and drops the
// candidates for which it returns "". Descriptors ("2x", "480w") are preserved.
func mapSrcset(v string, fn func(string) string) string {
	var out []string
	eachSrcsetCandidate(v, func(u, desc string) {
		abs := fn(u)
		if abs == "" {
			return
		}
		if desc != "" {
			abs += " " + desc
		}
		out = append(out, abs)
	})
	return strings.Join(out, ", ")
}

// eachSrcsetCandidate calls fn(url, descriptor) for each candidate in a srcset
// value. A comma inside a URL is tolerated: only a comma after whitespace, or
// a trailing comma on the URL token, ends a candidate (so a CDN transform URL
// like ".../w_300,h_200/a.jpg 300w" is not split apart).
func eachSrcsetCandidate(v string, fn func(url, desc string)) {
	i := 0
	for i < len(v) {
		for i < len(v) && (v[i] == ',' || isSpace(v[i])) {
			i++
		}
		start := i
		for i < len(v) && !isSpace(v[i]) {
			i++
		}
		u := v[start:i]
		desc := ""
		if strings.HasSuffix(u, ",") {
			u = strings.TrimRight(u, ",")
		} else {
			ds := i
			for i < len(v) && v[i] != ',' {
				i++
			}
			desc = strings.TrimSpace(v[ds:i])
		}
		if u == "" {
			continue
		}
		fn(u, desc)
	}
}

func isSpace(c byte) bool { return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' }
