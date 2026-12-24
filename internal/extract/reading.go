package extract

import (
	"strings"

	"golang.org/x/net/html"
)

// Readability cannot be stopped, and other large documents wait until it is done with a page. What it does grows faster
// than some pages: it reads the text of an element again for each it is in, and for each h1 and h2 it splits that and the
// title of the page into words. maxReading is the most bytes of text it is given to read, all of that together, and the
// others are what the rest takes in terms of that.
const (
	maxReading  = 256 << 20
	wordsCost   = 64        // of a byte that is split into words
	nodeCost    = 8         // of a node passed
	attrsPerOne = 4         // attributes compared in the time of a byte
	maxJSONLD   = 256 << 10 // of JSON-LD, which takes sixty times as much memory once decoded
)

// readingOf returns what readability has to read of a page (maxReading), and whether it is to read the page's JSON-LD: that
// says who wrote the page and what its title is, which the page mostly says too, so what is too long is only left out.
func readingOf(doc *html.Node) (reading int, useJSONLD bool) {
	heads, title, jsonLD := 0, 0, 0
	// walk returns the bytes of text and the nodes there are in n. attrs is how many attributes the blocks have that n is
	// directly in: readability gives those of a block with nothing in it but another to that one, and compares them all.
	var walk func(n *html.Node, attrs int) (text, nodes int)
	walk = func(n *html.Node, attrs int) (text, nodes int) {
		switch n.Type {
		case html.TextNode:
			return len(n.Data), 1
		case html.CommentNode:
			return 0, 1
		}
		block := n.Data == "div" || n.Data == "section"
		if block {
			attrs += len(n.Attr)
			reading += attrs * attrs / attrsPerOne
		} else {
			attrs = 0
		}
		for c := range n.ChildNodes() {
			t, k := walk(c, attrs)
			text += t
			nodes += k
		}
		switch n.Data {
		case "script":
			if attr(n, "type") == "application/ld+json" {
				jsonLD += text
			}
			return 0, 1
		case "style":
			return 0, 1
		case "title":
			title = max(title, text)
		case "meta": // og:title and others
			if strings.Contains(strings.ToLower(attr(n, "name")+attr(n, "property")), "title") {
				title = max(title, len(attr(n, "content")))
			}
		case "h1", "h2":
			heads++
			reading += wordsCost * text
			title = max(title, text) // the only h1 is the title of a page that has none, or a short or long one
		case "figure":
			reading += nodeCost * nodes * len(n.Attr) // it looks for a picture in it for each that is an address of one
		}
		reading += text
		return text, nodes + 1
	}
	walk(doc, 0)
	return reading + wordsCost*heads*title, jsonLD <= maxJSONLD && wordsCost*heads*jsonLD <= maxReading
}

func attr(n *html.Node, key string) string {
	for _, a := range n.Attr {
		if a.Key == key {
			return a.Val
		}
	}
	return ""
}
