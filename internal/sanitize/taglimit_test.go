package sanitize

import (
	"fmt"
	"math/rand/v2"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"golang.org/x/net/html"
)

// mostAttrs is the most attributes the tokenizer keeps of one tag. cdata says how it reads "<![CDATA[".
func mostAttrs(s string, cdata bool) int {
	z := html.NewTokenizer(strings.NewReader(s))
	z.AllowCDATA(cdata)
	most := 0
	for {
		switch z.Next() {
		case html.ErrorToken:
			return most
		case html.StartTagToken, html.SelfClosingTagToken:
			_, more := z.TagName()
			n := 0
			for ; more; n++ {
				_, _, more = z.TagAttr()
			}
			most = max(most, n)
		}
	}
}

// Whatever a text is made of, and whoever reads it, no tag in it has more attributes than the limit: the tokenizer is asked.
func TestLimitTagsAgreesWithTheTokenizer(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2))
	bits := []string{"<a", "<b ", "<", "</a", "</a>", ">", " ", "\n", "\t", "/", "=", `"`, "'", "a", "b", "c=d", ` x="`, ` y='`, `" `, "' ",
		"<!--", "-->", "--", "<![CDATA[", "]]>", "<!x", "<?y", "<script>", "</script>", "<style ", "<title>", "</title>", "<textarea ", "<svg>", "&lt;", "é", "\x00", "-"}
	long := func() string { // names all different: the tokenizer keeps the first of each
		form := []string{" a%d", "/a%d", ` a%d=""`, " a%d=b", "\fa%d ", ` a%d = 'b"'`, " =%d", ` "%d`, "\n<c%d"}[r.IntN(9)]
		var b strings.Builder
		for i := range MaxTagAttrs - 3 + r.IntN(8) {
			fmt.Fprintf(&b, form, i)
		}
		return b.String()
	}
	cut, kept := 0, 0
	for range 3000 {
		var b strings.Builder
		for range 2 + r.IntN(12) {
			if r.IntN(5) == 0 {
				b.WriteString(long())
			}
			b.WriteString(bits[r.IntN(len(bits))])
		}
		s := b.String()
		out := LimitTags(s)
		require.Equal(t, out, string(LimitTags([]byte(s))))
		for _, cdata := range []bool{false, true} {
			require.LessOrEqual(t, mostAttrs(out, cdata), MaxTagAttrs, "%.300q", s)
		}
		if mostAttrs(s, false) > MaxTagAttrs {
			cut++
			require.NotEqual(t, s, out)
		} else if out == s {
			kept++
		}
		require.Equal(t, out, LimitTags(out), "once is enough")
	}
	require.Greater(t, cut, 100)
	require.Greater(t, kept, 1000)
}

func TestLimitTags(t *testing.T) {
	tag := func(n int) string { return "<p>x</p><img" + strings.Repeat(` a="b>" `, n) + `src="i.png">y` }
	require.Equal(t, tag(999), LimitTags(tag(999)))
	out := LimitTags(tag(1000))
	require.Equal(t, strings.Replace(tag(1000), "src", ">src", 1), out)
	for _, s := range []string{
		"", "a < b", "<", "<a", strings.Repeat("a < b and c ", 5000),
		strings.Repeat("<p a b c>", 5000),
		"<p>" + strings.Repeat("word ", 5000) + "</p>",
		`<img alt="` + strings.Repeat("word ", 5000) + `">`,
		`<img src="data:` + strings.Repeat("abc/", 5000) + `">`,
		`<a href=` + strings.Repeat("/x", 5000) + `>`,
		"</p" + strings.Repeat(" a", 5000) + ">",
	} {
		require.Equal(t, s, LimitTags(s))
	}
}

func BenchmarkLimitTags(b *testing.B) {
	s := strings.Repeat(`<p class="x">Some <b>words</b> of an <a href="https://e.example/a/b?c=d" title="a title">article</a>, and more of them after it.</p>`+"\n", 10000)
	b.SetBytes(int64(len(s)))
	for b.Loop() {
		LimitTags(s)
	}
}
