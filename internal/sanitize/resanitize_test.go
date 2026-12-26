package sanitize

import (
	"html"
	"testing"

	"github.com/stretchr/testify/require"
)

// Re-sanitizing what the pipeline already produced changes nothing, so a pass over stored rows
// rewrites only the rows an older or weaker policy left behind.
func TestResanitizeKeepsWhatThePipelineProduced(t *testing.T) {
	for _, c := range corpus {
		once, _ := Content(c.in, "https://e.example/post")
		require.Equal(t, once, Resanitize(once), c.name)
	}
	const keep = `<p>See <a href="#fn1">1</a> and <a href="https://e.example/a">a</a></p><p><img src="https://e.example/i.png" alt="x"></p>`
	once, _ := Content(keep)
	require.Equal(t, once, Resanitize(once))
}

func TestResanitizeStripsWhatTheStoredRowKept(t *testing.T) {
	got := Resanitize(`<p onclick="x()">hi</p><script>alert(1)</script><a href="javascript:alert(1)">l</a>`)
	require.Equal(t, `<p>hi</p>l`, got)
}

// Up to version 3 the text after a "<iframe ... />" was escaped when the article was fetched, and once more by each
// restore and each release that raised the version (1.8.1 did): however often, the article gets its own markup back.
func TestResanitizeGivesBackWhatFollowsASelfClosedEmbed(t *testing.T) {
	const embed = `<p>a</p><iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" sandbox="` + EmbedSandbox + `"/>`
	const rest = `<p>And <b>read</b> R&amp;D at <a href="https://a.example/x">x</a>.</p>`
	want, _ := Content(embed + rest)
	stored := rest
	for level := 1; level <= 4; level++ {
		stored = html.EscapeString(stored)
		require.Equal(t, want, Resanitize(embed+stored), "escaped %d times", level)
	}
	require.Equal(t, want, Resanitize(want))
	require.Contains(t, Resanitize(embed+html.EscapeString(`AT&amp;T`)), `</iframe>AT&amp;T`)
}

// What is not allowed in the markup given back goes, and an article without such an embed comes back unchanged.
func TestResanitizeOpensWhatFollowsASelfClosedEmbed(t *testing.T) {
	const (
		player = `<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" sandbox="` + EmbedSandbox + `"`
		before = `<p>before</p>`
	)
	for _, tc := range []struct{ name, stored, want string }{
		{"not allowed", before + player + `/>&lt;p onclick=&#34;x()&#34;&gt;after&lt;script&gt;x()&lt;/script&gt;&lt;/p&gt;`,
			before + player + `></iframe><p>after</p>`},
		{"a second one", player + `/>one&lt;iframe src=&#34;https://player.vimeo.com/video/1234&#34;/&gt;&lt;i&gt;two&lt;/i&gt;`,
			player + `></iframe>one<iframe src="https://player.vimeo.com/video/1234" sandbox="` + EmbedSandbox + `"></iframe><i>two</i>`},
		{"with an end tag", before + player + `></iframe><p>1 &lt; 2, &amp;lt;p&amp;gt;</p>`, before + player + `></iframe><p>1 &lt; 2, &amp;lt;p&amp;gt;</p>`},
		{"none", before + `<p>an &lt;iframe/&gt; &amp;lt;p&amp;gt;</p>`, before + `<p>an &lt;iframe/&gt; &amp;lt;p&amp;gt;</p>`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := Resanitize(tc.stored)
			require.Equal(t, tc.want, got)
			require.Equal(t, got, Resanitize(got), "again")
		})
	}
}
