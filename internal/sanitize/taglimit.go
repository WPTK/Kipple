package sanitize

import (
	"bytes"
	"strings"
)

// MaxTagAttrs is the most attributes one HTML tag is read with. The tokenizer keeps all of a tag's until it is done with
// it, at dozens of bytes for two of the text, so a tag of nothing else would take twenty times its size in each of the
// passes over an article. Real tags have a few dozen.
const MaxTagAttrs = 1000

// LimitTags ends every tag that has more than MaxTagAttrs attributes after that many, with a ">" of its own. HTML from
// outside goes through it before a tokenizer reads any of it.
//
// Whether a "<" starts a tag depends on what is around it, and on who reads it: in a comment, a script or an attribute it
// does not. That is not asked here: every "<" before a letter is followed as if it did, all of them at once, and of those
// that are at the same place in their tag only the one with the most attributes counts. Where there was no tag after all,
// a thousand words with no ">" among them get one: nobody sees it in a script or a comment, and in a text it is one
// character.
func LimitTags[T string | []byte](s T) T {
	s, _ = CountAttrs(s)
	return s
}

// CountAttrs is LimitTags, and says how many attributes there may be in all tags together: never fewer than there are.
func CountAttrs[T string | []byte](s T) (limited T, attrs int) {
	// The places in a tag, as the tokenizer reads one, and one more than the attributes of a tag that is there, 0 for none.
	// key is an attribute's name, spaced after white space that follows it, and value after its "=".
	var name, between, key, spaced, value, double, single, bare int
	var out []byte
	done, live, quoted := 0, false, false // quoted: every tag there may be is inside a value
	for i := 0; i < len(s); i++ {
		if !live {
			n := nextTag(s[i:])
			if n < 0 {
				break
			}
			i += n
		}
		c := s[i]
		if quoted && c != '"' && c != '\'' && c != '<' {
			continue
		}
		if (between > MaxTagAttrs || spaced > MaxTagAttrs) && !isSpace(c) && c != '/' && c != '>' && (c != '=' || between > MaxTagAttrs) {
			out = append(append(out, s[done:i]...), '>')
			done = i
			attrs += MaxTagAttrs
			name, between, key, spaced, value, bare = 0, 0, 0, 0, 0, 0
		}
		switch {
		case isSpace(c):
			between, spaced = max(name, between, bare), max(key, spaced)
			name, key, bare = 0, 0, 0
		case c == '/':
			between, bare = max(name, between, key, spaced), max(value, bare)
			name, key, spaced, value = 0, 0, 0, 0
		case c == '>':
			attrs += max(name, between, key, spaced, value, bare, 1) - 1
			name, between, key, spaced, value, bare = 0, 0, 0, 0, 0, 0
		case c == '=':
			key, value, bare = begin(between), max(key, spaced), max(value, bare)
			between, spaced = 0, 0
		case c == '"':
			key, double, between = max(key, begin(max(between, spaced))), value, double
			spaced, value = 0, 0
		case c == '\'':
			key, single, between = max(key, begin(max(between, spaced))), value, single
			spaced, value = 0, 0
		default:
			key, bare = max(key, begin(max(between, spaced))), max(value, bare)
			between, spaced, value = 0, 0, 0
			if c == '<' && i+1 < len(s) && isLetter(s[i+1]) {
				name = 1
			}
		}
		quoted = name|between|key|spaced|value|bare == 0
		live = !quoted || double|single != 0
	}
	attrs += max(name, between, key, spaced, value, double, single, bare, 1) - 1
	if out == nil {
		return s, attrs
	}
	return T(append(out, s[done:]...)), attrs
}

func nextTag[T string | []byte](s T) int {
	switch s := any(s).(type) {
	case string:
		return strings.IndexByte(s, '<')
	case []byte:
		return bytes.IndexByte(s, '<')
	}
	return -1
}

// begin is a tag that was between two attributes, once the next one begins.
func begin(tag int) int {
	if tag == 0 {
		return 0
	}
	return tag + 1
}
