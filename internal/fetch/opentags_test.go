package fetch

import (
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	xhtml "golang.org/x/net/html"
	"golang.org/x/net/html/atom"

	"github.com/WPTK/kipple/internal/sanitize"
)

func page(t *testing.T, html string) []*xhtml.Node {
	t.Helper()
	nodes, err := xhtml.ParseFragment(strings.NewReader(html), &xhtml.Node{Type: xhtml.ElementNode, Data: "body", DataAtom: atom.Body})
	require.NoError(t, err)
	return nodes
}

// throughAPage is what releases up to 2.0.0 made of an article: a page tree, written out again.
func throughAPage(t *testing.T, html string) string {
	var b strings.Builder
	for _, n := range page(t, html) {
		require.NoError(t, xhtml.Render(&b, n))
	}
	return b.String()
}

// seen is what a reader sees of an article: each word, the link it is in, and the kinds of elements around it.
func seen(t *testing.T, html string) []string {
	stored, _ := sanitize.Content(html)
	var words []string
	var walk func(n *xhtml.Node, in string)
	walk = func(n *xhtml.Node, in string) {
		switch n.Type {
		case xhtml.TextNode:
			kinds := strings.Fields(in)
			slices.Sort(kinds)
			in = strings.Join(slices.Compact(kinds), " ")
			for _, w := range strings.Fields(n.Data) {
				words = append(words, w+" "+in)
			}
		case xhtml.ElementNode:
			switch n.Data {
			case "p", "div", "tbody", "font", "span", "details":
			case "a":
				for _, a := range n.Attr {
					if a.Key == "href" {
						in += " " + a.Val
					}
				}
			default:
				in += " " + n.Data
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c, in)
		}
	}
	for _, n := range page(t, stored) {
		walk(n, "")
	}
	return words
}

func written(html string) string {
	room := 1 << 20
	return resolveHTML(html, baseURL{}, &room)
}

// An element ends where the parser's page tree ended it, whatever is around it and whatever the cleaner leaves out.
func TestElementsEndWhereABrowserEndsThem(t *testing.T) {
	const a = `<a href="https://e.example/">`
	for in, want := range map[string]string{
		// A link: a named anchor written as if it were empty, one in another, and an end of none.
		`<a name="x"/>b ` + a + `c</a> d`:           `<a name="x">b </a>` + a + `c</a> d`,
		a + `b ` + a + `c</a> d</a> e`:              a + `b </a>` + a + `c</a> d e`,
		`b</a> c`:                                   `b c`,
		`<table><tr><td>` + a + `b</td><td>c</a> d`: `<table><tbody><tr><td>` + a + `b</a></td><td>c d</td></tr></tbody></table>`,
		// A cell is a wall: what is open around its table is not ended in it.
		`<div><table><tr><td>a</div>b</td><td>c`: `<div><table><tbody><tr><td>ab</td><td>c</td></tr></tbody></table></div>`,
		`<ul><li><table><td>a</li></ul>b`:        `<ul><li><table><tbody><tr><td>ab</td></tr></tbody></table></li></ul>`,
		// The end of a block ends what is open in it, also when the cleaner drops the block.
		`<center><p>a</center>b`:              `<center><p>a</p></center>b`,
		`<details><ul><li>a</details>b`:       `<details><ul><li>a</li></ul></details>b`,
		`<center><h2>a</center>b`:             `<center><h2>a</h2></center>b`,
		`<p>a<center>b</center>c`:             `<p>a</p><center>b</center>c`,
		`<form><p>a</form>b`:                  `<form><p>a</p></form>b`,
		`<form><div>a</form>b</div>c`:         `<form><div>a</form>b</div>c`,
		`<p>a<hr>b</hr>c`:                     `<p>a</p><hr/>bc`,
		`<ul><li>a<ul><li>b</ul><li>c</ul>d`:  `<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>d`,
		`<dl><dt>a<dd>b<p>c<dt>d</dl>`:        `<dl><dt>a</dt><dd>b<p>c</p></dd><dt>d</dt></dl>`,
		`<table><caption>a<tr><td>b<tr><td>c`: `<table><caption>a</caption><tbody><tr><td>b</td></tr><tr><td>c</td></tr></tbody></table>`,
		`<table><tr><td>a<table><tr><td>b`:    `<table><tbody><tr><td>a<table><tbody><tr><td>b</td></tr></tbody></table></td></tr></tbody></table>`,
		`<table><tr><table><tr><td>b`:         `<table><tbody><tr></tr></tbody></table><table><tbody><tr><td>b</td></tr></tbody></table>`,
		`<table><col><thead><th>a<tbody><tr>`: `<table><colgroup><col/></colgroup><thead><tr><th>a</th></tr></thead><tbody><tr></tr></tbody></table>`,
		`<td>a</td> <tr>b`:                    `a b`,
		// A drawing ends with everything in it, and where an element of HTML starts.
		`<svg><p>a</svg>b`:                             `<svg></svg><p>ab</p>`,
		`<svg><a>b</a><g/><g>c</svg><p>d`:              `<svg><a>b</a><g></g><g>c</g></svg><p>d</p>`,
		`<svg><title>a</svg>b`:                         `<svg><title>a</title></svg>b`,
		`<svg><style>a{b:"c"}</style></svg></style>b`:  `<svg><style>a{b:&#34;c&#34;}</style></svg>b`,
		`<svg><foreignObject><p>a</p>b</svg>c`:         `<svg><foreignobject><p>a</p>b</foreignobject></svg>c`,
		`<math><mi>a<mo>b</math>c`:                     `<math><mi>a<mo>b</mi></math>c`,
		`<table><td>` + a + `<svg><path></a>b</table>`: `<table><tbody><tr><td>` + a + `<svg><path></path></svg></a>b</td></tr></tbody></table>`,
		`<h2>a<h3>b</h2>c`:                             `<h2>a</h2><h3>b</h3>c`,
		`<h2><b><h3>a</h3></b></h2>b`:                  `<h2><b><h3>a</h3></b></h2>b`,
		`<h2><sup><h3></h3>a b</h2>c`:                  `<h2><sup><h3></h3>a b</h2>c`,
		`<p>a<xmp><p>b</xmp>c`:                         `<p>a</p><xmp><p>b</xmp>c`,
		`<div><p>a<plaintext>b</p></div>c`:             `<div><p>a</p><plaintext>b</p></div>c`,
		`<frameset><frame src="a">b`:                   `b`,
		`<button><p>a<button>b</button>c`:              `<button><p>a</p></button><button>b</button>c`,
		`<p>a<button><p>b</button>c</p>d`:              `<p>a<button><p>b</p></button>c</p>d`,
		`a</p>b</br>c`:                                 `a</p>b</br>c`,
		// What is directly in a table, and in none of its cells, goes before it.
		`<table><tr><td>a</td></tr>b <tr><td>c</td></tr></table>d`:        `b <table><tbody><tr><td>a</td></tr><tr><td>c</td></tr></tbody></table>d`,
		`<table><tr><td>a</td></tr><img src="i"/>b<tr>c<td>d</table>`:     `<img src="i"/>bc<table><tbody><tr><td>a</td></tr><tr><td>d</td></tr></tbody></table>`,
		`<ul><li>a<table> <p>b<ul><li>c<tr> <b>d</b> <td>e</table>f</ul>`: `<ul><li>a<p>b</p><ul><li>c</li></ul><b>d</b><table> <tbody><tr>  <td>e</td></tr></tbody></table>f</li></ul>`,
		`<table>` + a + `b<div>c</div><tr><td>d</table>`:                  a + `b<div>c</div></a><table><tbody><tr><td>d</td></tr></tbody></table>`,
		`<table>a<tr><td>b<table>c<tr>d<td>e</table>f</table>`:            `a<table><tbody><tr><td>bcd<table><tbody><tr><td>e</td></tr></tbody></table>f</td></tr></tbody></table>`,
		`<table><div>a<table>b<tr><td>c</table>d</div>e<tr><td>f`:         `<div>a</div><table></table>b<table><tbody><tr><td>c</td></tr></tbody></table>def`,
		`<table><form><tr><td>a</form>b</table>c`:                         `<table><tbody><tr><td>ab</td></tr></tbody></table>c`,
		`<table><col>a<svg><g>b</table>`:                                  `a<svg><g>b</g></svg><table><colgroup><col/></colgroup></table>`,
	} {
		require.Equal(t, want, written(in), in)
		require.Equal(t, seen(t, throughAPage(t, in)), seen(t, want), in)
	}
}

// The same of tags in any order: Kipple's own rules against the page tree. Links and formatting are left open only where
// there is no table: one that a dropped element ends just before a table is not in the table in a page tree.
func TestElementsInAnyOrderEndWhereABrowserEndsThem(t *testing.T) {
	n := 40_000
	if testing.Short() || raceEnabled {
		n = 4_000
	}
	r := rand.New(rand.NewPCG(1, 2))
	for _, pieces := range []string{
		`<a_@> <a_@> </a> <b> </b> <p> <p> </p> <div> </div> <li> <li> </li> <ul> </ul> <ol> </ol> <center> </center> <details> </details>
			<blockquote> </blockquote> <dl> </dl> <dt> <dd> </dd> <pre> </pre> <address> </address> <button> </button> <section> </section>
			<h2> </h2> </h3> <hr> <br> <span> </span> <svg> </svg> <g> </g> <path/>`,
		`<table><tr><td> <table><tr><td> <table><caption> <tbody><tr><th> <tr><td> <tr><td> <td> <td> <td> </table> </table> <a_@>w</a> </a>
			<p> </p> <div> </div> <li> </li> <ul> </ul> <center> </center> <blockquote> </blockquote> <dd> <dl> </dl> <button> </button> <h2> </h2> <hr>
			<b>w</b> <em>w</em> <table> <tr> </tr> </td> <colgroup> <col> <form> </form> <svg><path/></svg> <br> <xmp>w</xmp>`,
	} {
		pieces := strings.Fields(pieces)
		for range n {
			var b strings.Builder
			for i := range 2 + r.IntN(9) {
				piece := pieces[r.IntN(len(pieces))]
				b.WriteString(strings.Replace(piece, "_@", fmt.Sprintf(` href="https://e.example/%d"`, i), 1))
				if r.IntN(3) > 0 {
					fmt.Fprintf(&b, "w%d ", i)
				}
			}
			html := b.String()
			require.Equal(t, seen(t, throughAPage(t, html)), seen(t, written(html)), html)
		}
	}
}
