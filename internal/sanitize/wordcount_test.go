package sanitize

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestWordCountMatchesFields(t *testing.T) {
	for _, s := range []string{
		"", " ", "\n\t ", "one", " one ", "two words", "a  b\tc\nd\r\ne",
		"nbsp joined", "nel\u0085x", "line sep para", "em space　ideo", "zws\u200bnot-space",
		" ", "café über", "bad \xff\xfe bytes", "trail ", " ogham ",
		strings.Repeat("word ", 1000),
	} {
		require.Equal(t, len(strings.Fields(s)), WordCount(s), "%q", s)
	}
}

// Chinese and Japanese are written without spaces between words: each of their characters counts
// as a word, so a count grows with the length of the text in any script. Korean puts spaces between
// words and is counted by them, as in other scripts.
func TestWordCountCountsEachCJKCharacter(t *testing.T) {
	for s, want := range map[string]int{
		"日本語の文章":       6,
		"中文 句子":        4,
		"한국어":          1,
		"한국어 문장":       2,
		"Go言語で書く":      6, // "Go" and five characters
		"a 日本 b":       4,
		"ひらがなカタカナ、漢字。": 10, // their punctuation is not a word
		"「引用」と言った":     6,
	} {
		require.Equal(t, want, WordCount(s), "%q", s)
	}
}

func BenchmarkWordCount(b *testing.B) {
	s := strings.Repeat("The quick brown fox jumps over the lazy dog. ", 200)
	b.Run("new", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			WordCount(s)
		}
	})
	b.Run("fields", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			_ = len(strings.Fields(s))
		}
	})
}
