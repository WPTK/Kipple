package store

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestExcerpt(t *testing.T) {
	t.Parallel()
	exact := strings.Repeat("a", ExcerptChars)
	long := strings.Repeat("word ", 100)
	cjk := strings.Repeat("字", 400)
	spaceAtCut := strings.Repeat("a", ExcerptChars-2) + " bcd"

	require.Equal(t, "short text here", excerpt("short  text\n here"))
	require.Equal(t, exact, excerpt(exact), "exactly the limit is not cut")

	got := excerpt(long)
	require.True(t, strings.HasSuffix(got, "…"), got)
	require.LessOrEqual(t, len([]rune(got)), ExcerptChars)
	require.NotContains(t, got, " …", "no space before the ellipsis")

	got = excerpt(spaceAtCut)
	require.True(t, strings.HasSuffix(got, "…"), got)
	require.NotContains(t, got, " …")

	got = excerpt(cjk)
	require.Len(t, []rune(got), ExcerptChars)
	require.True(t, strings.HasSuffix(got, "…"))
}
