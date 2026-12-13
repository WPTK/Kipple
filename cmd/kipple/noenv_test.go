package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// envReaders are the functions that read (or hand out) the process environment.
var envReaders = map[string]bool{"Getenv": true, "LookupEnv": true, "Environ": true, "ExpandEnv": true}

// legacyEnvFile is the one server file that may read the environment: the one-time copy of the variables of
// Kipple 1.x (docs/design.md). It goes in 3.0.0, and this test with its exception.
const legacyEnvFile = "cmd/kipple/legacyenv.go"

// Kipple is configured in the app: no server code reads an environment variable. This walks every non-test
// Go file under cmd/ and internal/ and fails on any use of os.Getenv, os.LookupEnv, os.Environ or os.ExpandEnv
// (called or taken as a value), except in legacyenv.go.
func TestNoServerFileReadsTheEnvironment(t *testing.T) {
	root := filepath.Join("..", "..")
	fset := token.NewFileSet()
	checked := 0
	for _, top := range []string{"cmd", "internal"} {
		err := filepath.WalkDir(filepath.Join(root, top), func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") {
				return err
			}
			rel := filepath.ToSlash(strings.TrimPrefix(filepath.ToSlash(p), filepath.ToSlash(root)+"/"))
			f, err := parser.ParseFile(fset, p, nil, parser.SkipObjectResolution)
			if err != nil {
				return err
			}
			checked++
			for _, pos := range envReads(f) {
				if rel == legacyEnvFile {
					continue
				}
				t.Errorf("%s: reads the environment (%s); Kipple is configured in the app, and only %s may read the old variables", rel, fset.Position(pos), legacyEnvFile)
			}
			return nil
		})
		require.NoError(t, err)
	}
	require.Greater(t, checked, 100, "the walk found the server's files")
}

// envReads lists where f uses an environment reader of package os (under whatever name it imports it).
func envReads(f *ast.File) []token.Pos {
	names := map[string]bool{}
	for _, imp := range f.Imports {
		path := strings.Trim(imp.Path.Value, `"`)
		if path != "os" && path != "syscall" {
			continue
		}
		name := path
		if imp.Name != nil {
			name = imp.Name.Name
		}
		names[name] = true
	}
	var out []token.Pos
	ast.Inspect(f, func(n ast.Node) bool {
		sel, ok := n.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		if id, ok := sel.X.(*ast.Ident); ok && names[id.Name] && envReaders[sel.Sel.Name] {
			out = append(out, sel.Pos())
		}
		return true
	})
	return out
}

func TestEnvReadsAreFound(t *testing.T) {
	src := `package x
import (
	"os"
	sys "syscall"
)
var a = os.Getenv("A")
func f() { _, _ = os.LookupEnv("B"); _ = os.Environ(); _ = sys.Getenv; _ = os.ExpandEnv("$C"); _ = os.Getpid() }
`
	f, err := parser.ParseFile(token.NewFileSet(), "x.go", src, 0)
	require.NoError(t, err)
	require.Len(t, envReads(f), 5, "Getenv, LookupEnv, Environ, syscall's Getenv as a value and ExpandEnv; Getpid is not one")
}
