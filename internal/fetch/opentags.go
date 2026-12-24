package fetch

import (
	"maps"
	"slices"
	"strings"

	a "golang.org/x/net/html/atom"
)

// openTags are the elements open in an article that is being written out and decide where others end. An end tag may be
// left out in HTML, or stand where it ends nothing, and what a browser makes of it depends on every element around it, by
// the rules of the standard's "in body" and "in table" modes. The parser's page tree follows them, and so do the articles
// stored by the releases that had one. Kipple's cleaner does not: it drops the tags it does not keep, and with them what
// they ended. So each of these elements is ended with a tag of its own where it ends, and an end tag of none is left out.
//
// Formatting (<b>, <font>) and unknown elements are not among them: they are written as they are, and end where a browser
// ends them. What stands in a <select> besides its options is not left out as a browser does.
type openTags struct {
	b     *strings.Builder
	open  []openTag
	link  bool // an <a> is open in the innermost wall
	form  bool // a <form> is open
	moved []move
}

type openTag struct {
	name  a.Atom
	drawn string // the name of an <svg> or <math>, or of an element that is part of one; name is then 0
	kind  tagKind
	svg   bool     // it is drawn and in an <svg>
	link  bool     // it is a wall, and a link is open outside it
	at    int      // where it is written
	loose []a.Atom // the links, formatting and unknown elements that are open directly in it, up to maxLoose
}

// move is a stretch of what is written that is directly in a table and in none of its cells. It goes before the table.
type move struct {
	from, to, table int  // to is 0 until it ends; table is where the table is written
	depth           int  // the elements open around it
	link            bool // a link was open before it
}

// maxOpenTags is how deep they are followed. The page tree has the same limit, and gives up at it. maxLoose is how many of
// the others are remembered in one.
const (
	maxOpenTags = 512
	maxLoose    = 64
)

// tagKind is what the rules ask of an element. One that has none is not followed.
type tagKind uint16

const (
	blockTag   tagKind = 1 << iota // its start ends the paragraph it is in
	firmTag                        // an item of a list in it does not end one it is in
	itemTag                        // <li>
	termTag                        // <dt> and <dd>
	headingTag                     // <h1> to <h6>
	listTag                        // <ol> and <ul>
	tableTag                       // <table>
	partTag                        // a part of a table
	bodyTag                        // <tbody>, <thead> and <tfoot>
	rowTag                         // <tr>
	cellTag                        // <td>, <th> and <caption>
	columnsTag                     // <colgroup>
	wallTag                        // an end tag in it ends nothing around it, but for a part of its table, and a link in it ends with it
	drawnHTML                      // a part of a drawing that holds elements of HTML

	noCell = tableTag | bodyTag | rowTag | columnsTag // a table and those of its parts that hold only other parts
)

func tagKindOf(name a.Atom) tagKind {
	switch name {
	case a.Address, a.Div, a.P:
		return blockTag
	case a.Article, a.Aside, a.Blockquote, a.Center, a.Details, a.Dialog, a.Dir, a.Dl, a.Fieldset, a.Figcaption, a.Figure, a.Footer,
		a.Form, a.Header, a.Hgroup, a.Hr, a.Listing, a.Main, a.Menu, a.Nav, a.Plaintext, a.Pre, a.Search, a.Section, a.Summary, a.Xmp:
		return blockTag | firmTag
	case a.Li:
		return blockTag | firmTag | itemTag
	case a.Dd, a.Dt:
		return blockTag | firmTag | termTag
	case a.H1, a.H2, a.H3, a.H4, a.H5, a.H6:
		return blockTag | firmTag | headingTag
	case a.Ol, a.Ul:
		return blockTag | firmTag | listTag
	case a.Table:
		return blockTag | firmTag | tableTag
	case a.Tbody, a.Tfoot, a.Thead:
		return firmTag | partTag | bodyTag
	case a.Tr:
		return firmTag | partTag | rowTag
	case a.Caption, a.Td, a.Th:
		return firmTag | partTag | cellTag | wallTag
	case a.Colgroup, a.Col:
		return firmTag | partTag | columnsTag
	case a.Button:
		return firmTag
	case a.Applet, a.Marquee, a.Object:
		return firmTag | wallTag
	}
	return 0
}

// notDrawn reports an element that is no part of a drawing: its start ends the one around it.
func notDrawn(name a.Atom) bool {
	switch name {
	case a.B, a.Big, a.Blockquote, a.Br, a.Center, a.Code, a.Dd, a.Div, a.Dl, a.Dt, a.Em, a.Embed, a.Font, a.H1, a.H2, a.H3, a.H4,
		a.H5, a.H6, a.Hr, a.I, a.Img, a.Li, a.Listing, a.Menu, a.Nobr, a.Ol, a.P, a.Pre, a.Ruby, a.S, a.Small, a.Span, a.Strike,
		a.Strong, a.Sub, a.Sup, a.Table, a.Tt, a.U, a.Ul, a.Var:
		return true
	}
	return false
}

// top is the innermost element.
func (s *openTags) top() openTag {
	if len(s.open) == 0 {
		return openTag{}
	}
	return s.open[len(s.open)-1]
}

// last is the place of the innermost element of a kind, -1 when there is none or one that stops the search is inside it.
func (s *openTags) last(is, stops tagKind) int {
	for i := len(s.open) - 1; i >= 0; i-- {
		if k := s.open[i].kind; k&is != 0 {
			return i
		} else if k&(stops|drawnHTML) != 0 {
			return -1
		}
	}
	return -1
}

// lastNamed is last for the elements of a name.
func (s *openTags) lastNamed(name a.Atom, stops tagKind) int {
	for i := len(s.open) - 1; i >= 0; i-- {
		if s.open[i].name == name {
			return i
		} else if s.open[i].kind&(stops|drawnHTML) != 0 {
			return -1
		}
	}
	return -1
}

// closeTo writes the end tags of all but the first n, and of none when n is -1.
func (s *openTags) closeTo(n int) {
	for n >= 0 && len(s.open) > n {
		s.endMove()
		e := s.top()
		s.open = s.open[:len(s.open)-1]
		if e.kind&wallTag != 0 {
			if s.link {
				s.b.WriteString("</a>")
			}
			s.link = e.link
		}
		if e.drawn == "" {
			e.drawn = e.name.String()
		}
		s.b.WriteString("</" + e.drawn + ">")
	}
}

// drawing reports whether the innermost element is part of an <svg> or <math> and holds no elements of HTML.
func (s *openTags) drawing() bool { return s.top().drawn != "" && s.top().kind == 0 }

func (s *openTags) leaveDrawing() {
	for s.drawing() {
		s.closeTo(len(s.open) - 1)
	}
}

// draw opens an <svg>, a <math> or an element that is part of one, and reports false for any other.
func (s *openTags) draw(name a.Atom, data string) bool {
	e := openTag{drawn: data, svg: name == a.Svg}
	if s.drawing() {
		if notDrawn(name) {
			s.leaveDrawing()
			return false
		}
		e.svg = s.top().svg
	} else if name != a.Svg && name != a.Math {
		return false
	}
	switch data {
	case "desc", "foreignobject", "title":
		if e.svg {
			e.kind = drawnHTML
		}
	case "annotation-xml", "mi", "mn", "mo", "ms", "mtext":
		if !e.svg {
			e.kind = drawnHTML
		}
	}
	s.move()
	if len(s.open) < maxOpenTags {
		s.open = append(s.open, e)
	}
	return true
}

func (s *openTags) push(name a.Atom, kind tagKind) {
	if len(s.open) == maxOpenTags {
		return
	}
	s.open = append(s.open, openTag{name: name, kind: kind, link: s.link, at: s.b.Len()})
	s.link = s.link && kind&wallTag == 0
	s.form = s.form || name == a.Form
}

// start ends what the start of an element ends, and reports whether its tag is written. It is open from then on.
func (s *openTags) start(name a.Atom) bool {
	kind := tagKindOf(name)
	switch {
	case name == a.A:
		s.move()
		if s.link {
			s.b.WriteString("</a>")
			s.tighten(name)
		}
		s.link = true
		s.loosen(name)
		return true
	case name == a.Frame, name == a.Frameset, name == a.Form && s.form:
		return false
	case name == a.Form && s.top().kind&noCell != 0: // it holds nothing there, but no other starts before its end
		s.form = true
		return false
	case name == a.Script, name == a.Style:
		return true
	case kind == 0:
		if s.move(); !voids[name.String()] {
			s.loosen(name)
		}
		return true
	case kind&partTag != 0:
		return s.startPart(name, kind)
	case kind&(itemTag|termTag) != 0:
		s.closeTo(s.last(kind&(itemTag|termTag), firmTag))
	case kind&tableTag != 0: // one in another, but in none of its cells, ends it
		s.closeTo(s.last(tableTag, cellTag))
	case name == a.Button:
		s.closeTo(s.lastNamed(name, wallTag|tableTag))
	}
	if kind&blockTag != 0 && s.top().name == a.P { // every other block has ended it, or keeps it out of reach
		s.closeTo(len(s.open) - 1)
	}
	if kind&s.top().kind&headingTag != 0 && len(s.top().loose) == 0 {
		s.closeTo(len(s.open) - 1)
	}
	s.move()
	if name != a.Hr {
		s.push(name, kind)
	}
	return true
}

// startPart is start for a part of a table. It is left out where there is none, and what is missing around it is put in.
func (s *openTags) startPart(name a.Atom, kind tagKind) bool {
	in := s.last(tableTag, 0)
	if in < 0 {
		return false
	}
	// within ends what is in the innermost part of a kind, or opens one in what is around it.
	within := func(k tagKind, name a.Atom) {
		i := s.last(k, tableTag)
		in = max(in, i)
		s.closeTo(in + 1)
		if s.endMove(); i >= 0 {
			return
		}
		s.b.WriteString("<" + name.String() + ">")
		s.push(name, tagKindOf(name))
		in = len(s.open) - 1
	}
	switch {
	case name == a.Col:
		within(columnsTag, a.Colgroup)
		return true
	case name == a.Td, name == a.Th:
		if s.last(rowTag, tableTag) < 0 {
			within(bodyTag, a.Tbody)
		}
		within(rowTag, a.Tr)
	case kind&rowTag != 0:
		within(bodyTag, a.Tbody)
	default:
		s.closeTo(in + 1)
		s.endMove()
	}
	s.push(name, kind)
	return true
}

// end ends what an end tag ends, and reports whether the tag itself is still to be written.
func (s *openTags) end(name a.Atom, data string) bool {
	for i := len(s.open) - 1; i >= 0 && s.open[i].drawn != ""; i-- {
		if s.open[i].drawn == data {
			s.closeTo(i)
			return false
		}
	}
	if name == a.P || name == a.Br || name == a.A && s.link {
		s.leaveDrawing()
	}
	kind := tagKindOf(name)
	switch {
	case name == a.A:
		open := s.link
		s.link = false
		s.tighten(name)
		return open
	case name == a.Frame, name == a.Frameset, name == a.Svg, name == a.Math:
	case kind == 0:
		if name == a.Br {
			s.move()
		}
		s.tighten(name)
		return true
	case name == a.P:
		if s.top().name != a.P {
			s.move()
			return true // it stands for an empty one
		}
		s.closeTo(len(s.open) - 1)
	case name == a.Form:
		if s.form {
			s.endForm()
		}
	case kind&itemTag != 0:
		s.closeTo(s.last(itemTag, listTag|wallTag|tableTag))
	case kind&headingTag != 0:
		s.closeTo(s.last(headingTag, wallTag|tableTag))
	case kind&(partTag|tableTag) != 0:
		s.closeTo(s.lastNamed(name, tableTag))
	default:
		s.closeTo(s.lastNamed(name, wallTag|tableTag))
	}
	return false
}

// endForm ends a form, but not the blocks in it that are open: they go on after it.
func (s *openTags) endForm() {
	s.form = false
	i := s.lastNamed(a.Form, wallTag|tableTag)
	if i < 0 {
		return
	}
	for s.top().name == a.P || s.top().kind&(itemTag|termTag) != 0 {
		s.closeTo(len(s.open) - 1)
	}
	s.b.WriteString("</form>")
	s.open = append(s.open[:i], s.open[i+1:]...)
}

// moving is the move that what is written next is directly in, nil when there is none.
func (s *openTags) moving() *move {
	if n := len(s.moved); n > 0 && s.moved[n-1].to == 0 && s.moved[n-1].depth == len(s.open) {
		return &s.moved[n-1]
	}
	return nil
}

// move begins one when what is written next is directly in a table. There is none in another: a table that starts in one
// ends the table around it.
func (s *openTags) move() *move {
	if s.top().kind&columnsTag != 0 {
		s.closeTo(len(s.open) - 1)
	}
	if n := len(s.moved); s.top().kind&noCell == 0 || n > 0 && s.moved[n-1].to == 0 {
		return s.moving()
	}
	table := s.open[s.last(tableTag, 0)].at
	s.moved = append(s.moved, move{from: s.b.Len(), table: table, depth: len(s.open), link: s.link})
	return s.moving()
}

// endMove ends the one there is, and in it what it left open.
func (s *openTags) endMove() {
	m := s.moving()
	if m == nil {
		return
	}
	if s.link && !m.link {
		s.b.WriteString("</a>")
		s.link = false
	}
	in := &s.open[len(s.open)-1]
	for _, name := range slices.Backward(in.loose) {
		if name != 0 && name != a.A {
			s.b.WriteString("</" + name.String() + ">")
		}
	}
	in.loose = nil
	m.to = s.b.Len()
}

// loosen and tighten are called for the start and the end of an element that is not followed.
func (s *openTags) loosen(name a.Atom) {
	if n := len(s.open); n > 0 && len(s.open[n-1].loose) < maxLoose {
		s.open[n-1].loose = append(s.open[n-1].loose, name)
	}
}

func (s *openTags) tighten(name a.Atom) {
	if n := len(s.open); n > 0 {
		if i := slices.Index(s.open[n-1].loose, name); i >= 0 {
			s.open[n-1].loose = slices.Delete(s.open[n-1].loose, i, i+1)
		}
	}
}

// text is called before a text is written. White space between the parts of a table stays there.
func (s *openTags) text(blank bool) {
	if m := s.moving(); !blank {
		s.move()
	} else if m != nil && len(s.top().loose) == 0 {
		s.endMove()
	}
}

// ordered is the first n bytes of what is written, with what is directly in a table before it.
func (s *openTags) ordered(n int) string {
	out := s.b.String()[:n]
	if len(s.moved) == 0 {
		return out
	}
	of := map[int][]string{} // by where their table is
	for i := range s.moved {
		m := &s.moved[i]
		if m.from = min(m.from, n); m.to == 0 || m.to > n {
			m.to = n
		}
		of[m.table] = append(of[m.table], out[m.from:m.to])
	}
	var b strings.Builder
	b.Grow(n)
	from, m := 0, 0
	upTo := func(at int) {
		for ; m < len(s.moved) && s.moved[m].from < at; m++ {
			b.WriteString(out[from:s.moved[m].from])
			from = s.moved[m].to
		}
		b.WriteString(out[from:at])
		from = at
	}
	for _, table := range slices.Sorted(maps.Keys(of)) {
		if table < n {
			upTo(table)
			for _, text := range of[table] {
				b.WriteString(text)
			}
		}
	}
	upTo(n)
	return b.String()
}

// endAll ends what is open at the end of the article.
func (s *openTags) endAll() {
	s.closeTo(0)
	if s.link {
		s.b.WriteString("</a>")
	}
}
