package fetch

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"
)

// Of a JSON list only so many values are read and the rest is cut out. What is left is valid JSON, also when the first value
// cut out is a text that is too long by itself.
func TestAListOfTooManyValuesCanEndAtALongText(t *testing.T) {
	skipLargeTest(t)
	list := `[` + rep(`"a",`, maxBuilt-1) + `"` + rep("b", maxTextSource+100) + `"]`
	_, d, err := feedBody([]byte(`{"version":"https://jsonfeed.org/version/1.1","authors":` + list + `,"items":[{"id":"1","tags":` + list + `},{"id":"2"}]}`))
	require.NoError(t, err)
	require.Len(t, d.entries, 2)
	require.True(t, json.Valid(d.head()))
	require.True(t, json.Valid(entryAlone(d, 0)))
	require.Contains(t, string(entryAlone(d, 1)), `"id":"2"`)
}
