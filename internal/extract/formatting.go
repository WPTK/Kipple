package extract

import (
	"bytes"
	"regexp"
	"slices"
	"strings"

	"github.com/go-shiori/dom"
	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"

	"github.com/WPTK/kipple/internal/sanitize"
)

// The HTML standard has a parser open every formatting element that was left open once more in each paragraph that
// follows, with all its attributes, so a page of a few hundred kilobytes can become a tree of gigabytes. The page is
// therefore parsed with other names for them, which are elements like any other (plainFormatting), and the tree gets
// their own names back (parsePage). What is lost is formatting that a page never ends and a browser carries on into the next
// block.
var formatting = map[string]bool{"a": true, "b": true, "big": true, "code": true, "em": true, "font": true, "i": true, "nobr": true,
	"s": true, "small": true, "strike": true, "strong": true, "tt": true, "u": true}

// A formatting element ends at its end tag even when a block inside it is still open; another does not. So an empty
// element, endMark, is written before each such end tag and says where that was. A link also ends where the next begins:
// that end tag is not the page's, which its mark says.
const (
	other   = "kpf-"
	endMark = other + "end"
	atNext  = " next"
)

// plainFormatting renames the formatting elements of a page. Whether a "<" starts a tag depends on what is around it and
// on who reads it, so every one is taken for a tag: restore undoes it in a text or an attribute. When each is set, every
// formatting element ends where the next of its name begins, as a link does.
func plainFormatting(page []byte, each bool) []byte {
	var out []byte
	done := 0
	for i := 0; ; {
		next := bytes.IndexByte(page[i:], '<')
		if next < 0 {
			return append(out, page[done:]...)
		}
		at := i + next + 1
		i = at
		end := at < len(page) && page[at] == '/'
		if end {
			at++
		}
		n := bytes.IndexAny(page[at:min(at+len("strong")+1, len(page))], " \t\r\n\f/>")
		if n <= 0 || !formatting[strings.ToLower(string(page[at:at+n]))] {
			continue
		}
		name := page[at : at+n]
		if out == nil {
			out = make([]byte, 0, len(page)+len(page)/2)
		}
		out = append(out, page[done:i-1]...)
		start := !end && (each || n == 1 && name[0]|0x20 == 'a')
		if end || start {
			out = append(append(out, "<"+endMark+" "...), name...)
			if start {
				out = append(out, atNext...)
			}
			out = append(out, "></"+endMark+"></"+other...)
		}
		if start {
			out = append(append(out, name...), '>')
		}
		if !end {
			out = append(out, "<"+other...)
		}
		i, done = at, at
	}
}

var renamed = regexp.MustCompile(`<` + endMark + ` [a-zA-Z]+` + atNext + `></` + endMark + `></` + other + `[a-zA-Z]+>|<` + endMark + ` [a-zA-Z]+></` +
	endMark + `>|(</?)` + other)

var endMarks = regexp.MustCompile(`<` + endMark + ` [a-zA-Z]+(?:` + atNext + `)?></` + endMark + `>`)

func restore(s string) string {
	if !strings.Contains(s, other) {
		return s
	}
	return renamed.ReplaceAllString(s, "$1")
}

// ownName gives an element its own name back, and reports whether it had another.
func ownName(n *html.Node) bool {
	if n.Type != html.ElementNode || !strings.HasPrefix(n.Data, other) {
		return false
	}
	n.Data = n.Data[len(other):]
	n.DataAtom = atom.Lookup([]byte(n.Data))
	return true
}

// parsePage makes the tree of a page.
func parsePage(page []byte) (*html.Node, error) {
	doc, err := dom.Parse(bytes.NewReader(plainFormatting(page, false)))
	if err != nil {
		// The parser refuses more than 512 elements inside each other. A formatting element whose end tag is in a block stays
		// open for it, so a page of hundreds of those has that many, though it is not one a browser finds deep.
		if doc, err = dom.Parse(bytes.NewReader(plainFormatting(page, true))); err != nil {
			return nil, err
		}
	}
	ends, left := findEnds(doc)
	for _, e := range ends {
		e.apply(&left)
	}
	return doc, nil
}

// findEnds gives the formatting elements of a tree their own names back, and finds the ends of them, in their order.
func findEnds(doc *html.Node) (ends []endOf, left work) {
	left = work{elems: maxElems, bytes: sanitize.MaxItemHTMLBytes / 4}
	// open has the elements of each name that have not ended yet, as they began.
	var read func(in *html.Node, open map[string][]*html.Node)
	read = func(in *html.Node, open map[string][]*html.Node) {
		for n := range in.ChildNodes() {
			left.steps += 10
			for i, a := range n.Attr {
				n.Attr[i].Val = restore(a.Val)
			}
			switch {
			case n.Type != html.ElementNode:
				// What is in a <noscript> is text here, which readability parses to find a picture that is alone in it: the
				// other names stay, and the marks would not leave it alone.
				if in.DataAtom == atom.Noscript {
					n.Data = endMarks.ReplaceAllString(n.Data, "")
				} else {
					n.Data = restore(n.Data)
				}
			case n.Data == endMark:
				end := endOf{mark: n}
				if len(n.Attr) > 0 {
					if of := open[n.Attr[0].Key]; len(of) > 0 {
						end.of = of[len(of)-1]
						open[n.Attr[0].Key] = of[:len(of)-1]
					}
				}
				ends = append(ends, end)
			default:
				left.elems--
				if ownName(n) {
					open[n.Data] = append(open[n.Data], n)
				}
			}
			if isClosed(n) {
				read(n, map[string][]*html.Node{})
			} else {
				read(n, open)
			}
		}
	}
	read(doc, map[string][]*html.Node{})
	return ends, left
}

// work is what may still be done to give a page its formatting back: a few end tags can ask for a copy of an element in each
// of many blocks, or move the rest of the page once each. Past it the page keeps the tree the parser made.
type work struct {
	elems int // copies, so that a page with them has no more elements than any page may have
	bytes int // what the attributes of the copies take, in memory and written out: they are to leave an article room for its words
	steps int // nodes passed or moved: ten times those of the page
}

// attrSize is what an attribute takes in memory besides its text.
const attrSize = 48

// isBlock reports whether an element is not part of a line of text: those the standard calls special, but for pictures and
// others that have nothing in them and stand in a line.
func isBlock(n *html.Node) bool {
	if n.Type != html.ElementNode || n.Namespace != "" {
		return false
	}
	switch n.DataAtom {
	case atom.Address, atom.Article, atom.Aside, atom.Blockquote, atom.Body, atom.Button, atom.Center, atom.Col, atom.Colgroup, atom.Dd,
		atom.Details, atom.Dialog, atom.Dir, atom.Div, atom.Dl, atom.Dt, atom.Fieldset, atom.Figcaption, atom.Figure, atom.Footer,
		atom.Form, atom.Frameset, atom.H1, atom.H2, atom.H3, atom.H4, atom.H5, atom.H6, atom.Head, atom.Header, atom.Hgroup, atom.Hr,
		atom.Html, atom.Li, atom.Listing, atom.Main, atom.Menu, atom.Nav, atom.Ol, atom.P, atom.Param, atom.Pre, atom.Search,
		atom.Section, atom.Source, atom.Summary, atom.Table, atom.Tbody, atom.Tfoot, atom.Thead, atom.Tr, atom.Track, atom.Ul:
		return true
	}
	return isClosed(n)
}

// isClosed reports whether an end tag in this element ends nothing that was opened outside it. Some have only text in them.
func isClosed(n *html.Node) bool {
	switch n.DataAtom {
	case atom.Applet, atom.Caption, atom.Marquee, atom.Object, atom.Td, atom.Template, atom.Th,
		atom.Iframe, atom.Noembed, atom.Noframes, atom.Noscript, atom.Plaintext, atom.Script, atom.Select, atom.Style, atom.Textarea,
		atom.Title, atom.Xmp:
		return true
	}
	return false
}

// endOf is the end of a formatting element: its mark, and the element, nil when nothing of that name was open. That may
// have ended before, with a block or another element it was in.
type endOf struct {
	mark, of *html.Node
}

// apply ends the formatting element where the mark is. All that follows moves out of it: an inline element it is in goes on
// after it, with a copy that stays round what comes before the mark, and a block it is in moves too, with a copy of the
// formatting element round what comes before the mark in it. Without room for copies, what follows leaves those inline
// elements, and what comes before loses the formatting.
func (e endOf) apply(left *work) {
	f := e.of
	if left.steps < 0 {
		f = nil
	}
	if f != nil && !isIn(e.mark, f) {
		f = e.openAgain(left)
	}
	parent, next := e.mark.Parent, e.mark.NextSibling // next is the first that follows in parent
	parent.RemoveChild(e.mark)
	if f == nil {
		return
	}
	follows := next != nil
	for n := parent; n != f; n = n.Parent {
		follows = follows || n.NextSibling != nil
	}
	if !follows {
		return // it ended there
	}
	for ; parent != f && !isBlock(parent); parent = parent.Parent {
		after := parent.NextSibling
		if next == nil {
			next = after
		} else if next == parent.FirstChild {
			next = parent
		} else if before := left.copyOf(parent); before != nil {
			left.move(parent.FirstChild, next, before, nil)
			parent.Parent.InsertBefore(before, parent)
			next = parent
		} else {
			left.move(next, nil, parent.Parent, after)
		}
	}
	moved := parent != f
	for ; parent != f; next, parent = parent, parent.Parent {
		if parent.FirstChild == next {
			continue
		}
		if start := left.copyOf(f); start != nil {
			left.move(parent.FirstChild, next, start, nil)
			parent.InsertBefore(start, next)
		}
	}
	left.move(next, nil, f.Parent, f.NextSibling)
	if (moved || f != e.of) && f.FirstChild == nil {
		f.Parent.RemoveChild(f)
	}
}

// openAgain opens an element that ended early once more, where a browser does: in each block between that and the mark, from
// the first text, picture or other inline element in it to the end of the block. It returns the last one, which the mark is
// in, or nil when there is nothing between them to open it for.
func (e endOf) openAgain(left *work) *html.Node {
	to := []*html.Node{e.mark} // and what that is in, up to a child of the closest element both are in
	for with, n, dw, dn := e.mark, e.of, depth(e.mark), depth(e.of); with.Parent != n.Parent; {
		if dw < dn {
			n, dn = n.Parent, dn-1
		} else {
			with, dw = with.Parent, dw-1
			to = append(to, with)
		}
	}
	for n := after(e.of); n != e.mark; {
		left.steps--
		end := to[len(to)-1]
		if opensFormatting(n) {
			in, last := n.Parent, n
			for ; last != end && last.NextSibling != nil; left.steps-- {
				last = last.NextSibling
			}
			next := last.NextSibling
			again := left.copyOf(e.of)
			if again != nil {
				left.move(n, next, again, nil)
				in.InsertBefore(again, next)
			}
			if last == end {
				return again
			}
			n = after(in)
			continue
		}
		if n == end {
			to = to[:len(to)-1]
		}
		if n.FirstChild == nil || isClosed(n) {
			n = after(n)
		} else {
			n = n.FirstChild
		}
	}
	return nil
}

// opensFormatting reports whether the parser opens the formatting that ended early again before this. White space between
// the parts of a table does not.
func opensFormatting(n *html.Node) bool {
	switch n.Type {
	case html.ElementNode:
		return !isBlock(n) && n.Data != endMark
	case html.TextNode:
		switch n.Parent.DataAtom {
		case atom.Table, atom.Tbody, atom.Tfoot, atom.Thead, atom.Tr, atom.Colgroup:
			return false
		}
		return true
	}
	return false
}

// after is the node that comes after n and all that is in it.
func after(n *html.Node) *html.Node {
	for n.NextSibling == nil {
		n = n.Parent
	}
	return n.NextSibling
}

func isIn(n, in *html.Node) bool {
	for n != nil && n != in {
		n = n.Parent
	}
	return n != nil
}

func depth(n *html.Node) (d int) {
	for ; n.Parent != nil; n = n.Parent {
		d++
	}
	return d
}

// copyOf is an element like n with nothing in it, or nil when there is no room for one.
func (left *work) copyOf(n *html.Node) *html.Node {
	size := 0
	for _, a := range n.Attr {
		size += attrSize + len(a.Key) + len(a.Val)
	}
	left.steps -= len(n.Attr)
	if left.elems <= 0 || size > left.bytes {
		return nil
	}
	left.elems--
	left.bytes -= size
	return &html.Node{Type: n.Type, Data: n.Data, DataAtom: n.DataAtom, Namespace: n.Namespace, Attr: slices.Clone(n.Attr)}
}

// move moves the nodes from one up to another, which follows it, or to the last when that is nil, to before a child of
// parent, or to its end when that is nil.
func (left *work) move(from, to, parent, before *html.Node) {
	for from != to {
		next := from.NextSibling
		from.Parent.RemoveChild(from)
		parent.InsertBefore(from, before)
		from = next
		left.steps--
	}
}

// tooMuchMarkup reports whether a page has more tags and comments than the tree of an article may have nodes, or more than
// a hundred <html> or <body> tags: the parser compares each one's attributes with those of all before it. As with
// plainFormatting, every "<" counts: which of them the parser takes for markup only it knows.
func tooMuchMarkup(page []byte, limit int) bool {
	if bytes.Count(page, []byte("<")) > limit {
		return true
	}
	n := 0
	for i := 0; ; {
		next := bytes.IndexByte(page[i:], '<')
		if next < 0 {
			return false
		}
		i += next + 1
		if tag := page[i:min(i+4, len(page))]; bytes.EqualFold(tag, []byte("html")) || bytes.EqualFold(tag, []byte("body")) {
			if n++; n > 100 {
				return true
			}
		}
	}
}
