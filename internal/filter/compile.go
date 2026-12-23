package filter

import (
	"errors"
	"fmt"
	"regexp"
	"regexp/syntax"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Compiled is one validated, ready-to-run rule. It is immutable and safe for concurrent use.
type Compiled struct {
	rule   Rule
	fields []Field
	// hasCategory: the rule scans the category field (an inverted one never fires on an item without categories).
	hasCategory bool
	text        *textMatcher
	res         []cre
	// cost is a regex rule's worst-case evaluation cost: program instructions times KiB scanned
	// (see MaxRegexCost). 0 for a text rule.
	cost int
}

type textTerm struct {
	text string
	tok  string // first word when it is a token-eligible word (phrase prefilter), else ""
}

type textMatcher struct {
	fold, lower, whole bool
	singleSet          map[string]struct{} // token-eligible single-word terms (whole word only)
	singles            []string
	others             []textTerm // phrases, punctuation terms, CJK terms, every term when not whole word
}

// Rule returns a copy of the rule this was compiled from.
func (c *Compiled) Rule() Rule {
	r := c.rule
	r.Terms = append([]string(nil), r.Terms...)
	r.Fields = append([]Field(nil), r.Fields...)
	return r
}

// Cost is a regex rule's worst-case evaluation cost (see MaxRegexCost); 0 for a text rule.
func (c *Compiled) Cost() int { return c.cost }

// CompileRule validates and compiles one rule. The error, when not nil, is an *Error.
func CompileRule(r Rule) (*Compiled, error) {
	c, err := compileRule(r)
	if err != nil {
		return nil, err
	}
	return c, nil
}

func compileRule(r Rule) (*Compiled, *Error) {
	if e := validString("name", r.Name); e != nil {
		return nil, e
	}
	if len(r.Name) > MaxNameBytes {
		return nil, bad("name", "is longer than %d bytes", MaxNameBytes)
	}
	switch r.Scope {
	case ScopeGlobal:
		if r.FolderID != 0 || r.FeedID != 0 {
			return nil, bad("scope", "a global rule has no folder or feed")
		}
	case ScopeFolder:
		if r.FolderID <= 0 || r.FeedID != 0 {
			return nil, bad("scope", "a folder rule needs exactly a folder")
		}
	case ScopeFeed:
		if r.FeedID <= 0 || r.FolderID != 0 {
			return nil, bad("scope", "a feed rule needs exactly a feed")
		}
	default:
		return nil, bad("scope", "must be global, folder or feed")
	}
	switch r.Kind {
	case KindText, KindRegex:
	default:
		return nil, bad("kind", "must be text or regex")
	}
	switch r.Action {
	case ActionMute, ActionMarkRead, ActionStar, ActionHighlight:
	default:
		return nil, bad("action", "must be mute, mark_read, star or highlight")
	}
	if r.Action == ActionHighlight && r.Kind != KindText {
		return nil, bad("action", "highlight works with text rules only (the client's regex engine is not RE2)")
	}

	if r.Action == ActionHighlight && r.Invert {
		return nil, bad("action", "highlight can't be inverted: there is no text to mark in items that don't match")
	}

	fields := r.Fields
	if len(fields) == 0 {
		fields = []Field{FieldTitle}
	}
	seen := map[Field]bool{}
	var fs []Field
	for i, f := range fields {
		if !validField(f) {
			return nil, bad(fieldIdx("fields", i), "must be one of title, author, content, url, category, feed")
		}
		if !seen[f] {
			seen[f] = true
			fs = append(fs, f)
		}
	}

	if len(r.Terms) == 0 {
		return nil, bad("terms", "needs at least one term")
	}
	if len(r.Terms) > MaxTermsPerRule && r.Kind == KindText {
		return nil, bad("terms", "has more than %d terms", MaxTermsPerRule)
	}
	if len(r.Terms) > MaxRegexPatterns && r.Kind == KindRegex {
		return nil, bad("terms", "has more than %d patterns", MaxRegexPatterns)
	}

	c := &Compiled{rule: r, fields: fs}
	c.rule.Terms = append([]string(nil), r.Terms...)
	c.rule.Fields = fs
	c.hasCategory = slices.Contains(fs, FieldCategory)
	if r.Kind == KindRegex {
		insts := 0
		for i, p := range r.Terms {
			re, e := compileRegex(fieldIdx("terms", i), p, r.CaseSensitive)
			if e != nil {
				return nil, e
			}
			c.res = append(c.res, re)
			insts += re.insts
		}
		kib := 0
		for _, f := range fs {
			if f == FieldContent {
				kib += MaxRegexContentScan >> 10
			} else {
				kib += MaxFieldScan >> 10
			}
		}
		c.cost = insts * kib
		if c.cost > MaxRegexCost {
			return nil, bad("terms", "These patterns are too slow to run on every article. Use fewer or simpler patterns, or fewer fields.")
		}
		return c, nil
	}

	tm := &textMatcher{fold: r.FoldDiacritics, lower: !r.CaseSensitive, whole: r.WholeWord, singleSet: map[string]struct{}{}}
	dup := map[string]bool{}
	for i, t := range r.Terms {
		field := fieldIdx("terms", i)
		if e := validString(field, t); e != nil {
			return nil, e
		}
		n := utf8.RuneCountInString(t)
		if n == 0 {
			return nil, bad(field, "is empty")
		}
		if n > MaxTermRunes {
			return nil, bad(field, "is longer than %d characters", MaxTermRunes)
		}
		nt := strings.TrimSpace(normalize(t, tm.fold, tm.lower))
		if nt == "" {
			return nil, bad(field, "has nothing to match (blank once whitespace and accents are dropped)")
		}
		if dup[nt] {
			continue
		}
		dup[nt] = true
		if tm.whole && tokenEligible(nt) {
			tm.singles = append(tm.singles, nt)
			tm.singleSet[nt] = struct{}{}
			continue
		}
		tt := textTerm{text: nt}
		if tm.whole {
			if w := words(nt); len(w) > 1 && tokenEligible(w[0]) && strings.HasPrefix(nt, w[0]+" ") {
				tt.tok = w[0]
			}
		}
		tm.others = append(tm.others, tt)
	}
	c.text = tm
	return c, nil
}

func fieldIdx(name string, i int) string {
	return name + "[" + strconv.Itoa(i) + "]"
}

func compileRegex(field, p string, caseSensitive bool) (cre, *Error) {
	if e := validString(field, p); e != nil {
		return cre{}, e
	}
	if p == "" {
		return cre{}, bad(field, "This pattern is empty.")
	}
	if len(p) > MaxRegexBytes {
		return cre{}, bad(field, "This pattern is longer than %d bytes.", MaxRegexBytes)
	}
	full, flags := p, syntax.Perl
	if !caseSensitive {
		full, flags = "(?i)"+p, flags|syntax.FoldCase // the flag, not the prefix, so an error quotes the pattern as typed
	}
	parsed, err := syntax.Parse(p, flags)
	if err != nil {
		return cre{}, bad(field, "%s", regexReason(err))
	}
	if n := maxRepeat(parsed); n > MaxRegexRepeat {
		return cre{}, bad(field, "This pattern repeats something %d times (the limit is %d, nested repeats multiplied). Use + or * instead of a large {n,m}.", n, MaxRegexRepeat)
	}
	prog, err := syntax.Compile(parsed.Simplify())
	if err != nil {
		return cre{}, bad(field, "%s", regexReason(err))
	}
	if len(prog.Inst) > MaxRegexProgInsts {
		return cre{}, bad(field, "This pattern is too complex (%d instructions, the limit is %d).", len(prog.Inst), MaxRegexProgInsts)
	}
	re, err := regexp.Compile(full)
	if err != nil {
		return cre{}, bad(field, "%s", regexReason(err))
	}
	if re.MatchString("") {
		return cre{}, bad(field, "This pattern matches the empty string, so it would match every article.")
	}
	c := newCre(re, parsed)
	c.insts = len(prog.Inst)
	return c, nil
}

// maxRepeat is the largest number of copies a counted repeat ({n}, {n,m}, {n,}) makes of its
// operand, nested repeats multiplied. Go's regexp expands a counted repeat into that many copies of
// its program, and every copy can be a live NFA thread at each byte, so this bounds the cost of a
// pattern better than its length does. * + and ? are loops, not copies: they count as 1.
func maxRepeat(re *syntax.Regexp) int {
	inner := 1
	for _, s := range re.Sub {
		inner = max(inner, maxRepeat(s))
	}
	if re.Op != syntax.OpRepeat {
		return inner
	}
	n := re.Max
	if n < 0 {
		n = re.Min
	}
	n = max(n, 1)
	if inner > 1<<20/n { // saturate rather than overflow
		return 1 << 20
	}
	return n * inner
}

// regexReason says what is wrong with a pattern, in words for the person who typed it.
func regexReason(err error) string {
	why := "Kipple cannot read it"
	if se, ok := errors.AsType[*syntax.Error](err); ok {
		quoted := "\"" + se.Expr + "\""
		switch se.Code {
		case syntax.ErrMissingParen:
			why = "a closing ) is missing"
		case syntax.ErrMissingBracket:
			why = "a closing ] is missing"
		case syntax.ErrUnexpectedParen:
			why = "it has a ) without its ("
		case syntax.ErrTrailingBackslash:
			why = `it ends with a single \`
		case syntax.ErrMissingRepeatArgument:
			why = quoted + " has nothing before it to repeat"
		case syntax.ErrInvalidRepeatOp:
			why = quoted + " repeats a repeat"
		case syntax.ErrInvalidRepeatSize:
			why = fmt.Sprintf("%s is not a count it can use (%d at most with nested repeats multiplied, and the smaller number first)", quoted, MaxRegexRepeat)
		case syntax.ErrInvalidCharRange, syntax.ErrInvalidCharClass:
			why = quoted + " is not a range of characters"
		case syntax.ErrInvalidEscape, syntax.ErrInvalidPerlOp:
			why = quoted + " is not supported"
		case syntax.ErrInvalidNamedCapture:
			why = quoted + " is not a name for a group"
		case syntax.ErrNestingDepth, syntax.ErrLarge:
			why = "it is too complex"
		}
	}
	return "This pattern is not valid: " + why + "."
}

// applies reports whether the rule's scope covers the item.
func (c *Compiled) applies(it *Item) bool {
	switch c.rule.Scope {
	case ScopeFolder:
		return slices.Contains(it.FolderIDs, c.rule.FolderID)
	case ScopeFeed:
		return it.FeedID == c.rule.FeedID
	}
	return true
}

// Set is an immutable, compiled rule set. Build one per filters generation and share it.
type Set struct {
	rules []*Compiled // ascending id
}

// NewSet validates and compiles rules, enforces the set-wide limits and orders them by id.
// Disabled rules are compiled and kept when they compile (Len counts them) but never evaluated
// and do not count toward the regex and term caps; a disabled rule that no longer compiles (a
// stored rule from an older version's limits) is left out rather than failing the set. The
// error, when not nil, is a *SetError.
func NewSet(rules []Rule) (*Set, error) {
	if len(rules) > MaxRules {
		return nil, &SetError{Index: MaxRules, Err: bad("rules", "more than %d filters", MaxRules)}
	}
	ids := map[int64]int{}
	s := &Set{}
	var tally setTally
	for i, r := range rules {
		c, err := compileRule(r)
		if err != nil {
			if !r.Enabled {
				continue
			}
			return nil, &SetError{Index: i, RuleID: r.ID, Err: err}
		}
		if j, dup := ids[r.ID]; dup && r.ID != 0 {
			return nil, &SetError{Index: i, RuleID: r.ID, Err: bad("id", "duplicates the rule at index %d", j)}
		}
		ids[r.ID] = i
		if r.Enabled {
			if e := tally.add(c); e != nil {
				return nil, &SetError{Index: i, RuleID: r.ID, Err: e}
			}
		}
		s.rules = append(s.rules, c)
	}
	sort.SliceStable(s.rules, func(i, j int) bool { return s.rules[i].rule.ID < s.rules[j].rule.ID })
	return s, nil
}

// setTally adds up the set-wide limits over enabled rules.
type setTally struct{ regexN, termN, cost int }

// add counts one enabled compiled rule and reports the first set-wide limit it breaks (the tally
// is then left unchanged).
func (t *setTally) add(c *Compiled) *Error {
	if c.rule.Kind == KindRegex {
		if t.regexN+1 > MaxRegexRules {
			return bad("kind", "No more than %d regular expression filters can be on at once. Turn one off first.", MaxRegexRules)
		}
		if t.cost+c.cost > MaxRegexSetCost {
			return bad("terms", "The regular expression filters that are on are together too slow to run on every article. Use fewer or simpler patterns or fewer fields, or turn one of them off.")
		}
		t.regexN++
		t.cost += c.cost
		return nil
	}
	if t.termN+len(c.rule.Terms) > MaxTextTerms {
		return bad("terms", "The filters that are on can hold %d words in all. Use fewer words, or turn a filter off.", MaxTextTerms)
	}
	t.termN += len(c.rule.Terms)
	return nil
}

// ValidateEdit checks rules[edited], the rule being created or edited, against every per-rule
// limit, and the set-wide limits over the enabled rules. The other rules are not held to the
// per-rule limits: one that no longer compiles (a stored rule from an older version) is left out
// of the sums, as ingest leaves it out, and never blocks this edit. A set-wide limit is only this
// edit's fault when the edited rule is enabled, so it is only then an error. The error, when not
// nil, is a *SetError naming the edited rule.
func ValidateEdit(rules []Rule, edited int) error {
	if edited < 0 || edited >= len(rules) {
		return &SetError{Index: edited, Err: bad("rules", "no rule at index %d", edited)}
	}
	r := rules[edited]
	fail := func(e *Error) error { return &SetError{Index: edited, RuleID: r.ID, Err: e} }
	if len(rules) > MaxRules {
		return fail(bad("rules", "more than %d filters", MaxRules))
	}
	c, e := compileRule(r)
	if e != nil {
		return fail(e)
	}
	if !r.Enabled {
		return nil
	}
	var tally setTally
	for i, o := range rules {
		if i == edited || !o.Enabled {
			continue
		}
		oc, e := compileRule(o)
		if e != nil {
			continue
		}
		if tally.add(oc) != nil {
			// The stored set is already over a set-wide limit (Sanitize disables the excess); the
			// edited rule is then judged against what is left.
			continue
		}
	}
	if e := tally.add(c); e != nil {
		return fail(e)
	}
	return nil
}

// Sanitize names the stored rules that cannot run under the current limits, by index, with the
// reason for the user: a rule that no longer compiles on its own (enabled or not), and an enabled
// rule that pushes the enabled rules past a set-wide limit (counted in ascending id order, so the
// newest rules give way). The store disables them and shows the reason instead of ingest skipping
// them silently.
func Sanitize(rules []Rule) map[int]string {
	out := map[int]string{}
	order := make([]int, len(rules))
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(a, b int) bool { return rules[order[a]].ID < rules[order[b]].ID })
	var tally setTally
	for _, i := range order {
		r := rules[i]
		c, e := compileRule(r)
		if e != nil {
			out[i] = e.Field + ": " + e.Message
			continue
		}
		if !r.Enabled {
			continue
		}
		if e := tally.add(c); e != nil {
			out[i] = e.Message
		}
	}
	return out
}

// Len is the number of rules in the set, enabled or not.
func (s *Set) Len() int {
	if s == nil {
		return 0
	}
	return len(s.rules)
}
