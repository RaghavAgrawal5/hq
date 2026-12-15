package ast

import (
	"fmt"
	goast "go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
)

// SymbolKind categorizes an extracted code symbol.
type SymbolKind string

const (
	KindStruct    SymbolKind = "struct"
	KindInterface SymbolKind = "interface"
	KindClass     SymbolKind = "class"
	KindEnum      SymbolKind = "enum"
	KindTrait     SymbolKind = "trait"
	KindType      SymbolKind = "type"
	KindFunction  SymbolKind = "function"
	KindMethod    SymbolKind = "method"
	KindConst     SymbolKind = "const"
	KindVar       SymbolKind = "var"
)

// Symbol represents a top-level or member declaration extracted from source code.
type Symbol struct {
	Name       string     `json:"name"`
	Kind       SymbolKind `json:"kind"`
	Exported   bool       `json:"exported"`
	File       string     `json:"file"`
	StartLine  int        `json:"start_line"`
	EndLine    int        `json:"end_line"`
	Receiver   string     `json:"receiver,omitempty"`
	Signature  string     `json:"signature,omitempty"`
	Language   string     `json:"language"`
}

// QualifiedName returns a canonical symbol key (e.g., "LeaseStore.Acquire" or "HandleWS").
func (s Symbol) QualifiedName() string {
	if s.Receiver != "" {
		return s.Receiver + "." + s.Name
	}
	return s.Name
}

// ExtractorFunc allows plugging in optional external parsers (e.g., wazero tree-sitter WASM grammars)
// without introducing CGO dependencies.
type ExtractorFunc func(path string, src []byte) ([]Symbol, error)

var (
	customMu         sync.RWMutex
	customExtractors = map[string]ExtractorFunc{}
)

// RegisterExtractor registers a custom parser (such as a wazero-backed tree-sitter module)
// for a file extension (e.g. ".rs", ".ts", ".py"). Passing nil unregisters it.
func RegisterExtractor(ext string, fn ExtractorFunc) {
	ext = strings.ToLower(ext)
	if !strings.HasPrefix(ext, ".") {
		ext = "." + ext
	}
	customMu.Lock()
	defer customMu.Unlock()
	if fn == nil {
		delete(customExtractors, ext)
		return
	}
	customExtractors[ext] = fn
}

// ExtractFile reads path from disk and extracts all symbols.
func ExtractFile(path string) ([]Symbol, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("ast: read %s: %w", path, err)
	}
	return ExtractBytes(path, data)
}

// ExtractBytes extracts symbols from source bytes using the file path's extension.
func ExtractBytes(path string, src []byte) ([]Symbol, error) {
	ext := strings.ToLower(filepath.Ext(path))

	customMu.RLock()
	custom := customExtractors[ext]
	customMu.RUnlock()
	if custom != nil {
		return custom(path, src)
	}

	switch ext {
	case ".go":
		return extractGo(path, src)
	case ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs":
		return extractTSJS(path, src)
	case ".py":
		return extractPython(path, src)
	case ".rs":
		return extractRust(path, src)
	case ".c", ".h", ".cc", ".cpp", ".hpp", ".java", ".cs", ".kt", ".swift":
		return extractCLike(path, src)
	default:
		return nil, nil
	}
}

// ExtractExportedNames returns sorted unique qualified names of exported symbols in src.
func ExtractExportedNames(path string, src []byte) ([]string, error) {
	syms, err := ExtractBytes(path, src)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]struct{}, len(syms))
	var out []string
	for _, s := range syms {
		if !s.Exported {
			continue
		}
		qn := s.QualifiedName()
		if _, ok := seen[qn]; !ok {
			seen[qn] = struct{}{}
			out = append(out, qn)
		}
	}
	sort.Strings(out)
	return out, nil
}

// SymbolsAtLines returns all symbols whose [StartLine, EndLine] overlaps any of the given 1-based line numbers.
func SymbolsAtLines(syms []Symbol, lines []int) []Symbol {
	if len(syms) == 0 || len(lines) == 0 {
		return nil
	}
	var matched []Symbol
	for _, sym := range syms {
		for _, ln := range lines {
			if ln >= sym.StartLine && ln <= sym.EndLine {
				matched = append(matched, sym)
				break
			}
		}
	}
	return matched
}

// --- Go extractor using stdlib go/parser & go/ast ---

func extractGo(path string, src []byte) ([]Symbol, error) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, path, src, parser.SkipObjectResolution)
	if err != nil {
		// Fall back to line-level parsing if the file has temporary syntax errors during editing.
		return extractGoFallback(path, src), nil
	}

	var syms []Symbol
	for _, decl := range file.Decls {
		switch d := decl.(type) {
		case *goast.FuncDecl:
			start := fset.Position(d.Pos()).Line
			end := fset.Position(d.End()).Line
			kind := KindFunction
			var recv string
			if d.Recv != nil && len(d.Recv.List) > 0 {
				kind = KindMethod
				recv = formatGoExpr(d.Recv.List[0].Type)
			}
			syms = append(syms, Symbol{
				Name:      d.Name.Name,
				Kind:      kind,
				Exported:  d.Name.IsExported(),
				File:      path,
				StartLine: start,
				EndLine:   end,
				Receiver:  recv,
				Signature: firstLineSnippet(src, start),
				Language:  "go",
			})
		case *goast.GenDecl:
			for _, spec := range d.Specs {
				switch sp := spec.(type) {
				case *goast.TypeSpec:
					start := fset.Position(sp.Pos()).Line
					end := fset.Position(sp.End()).Line
					kind := KindType
					switch sp.Type.(type) {
					case *goast.StructType:
						kind = KindStruct
					case *goast.InterfaceType:
						kind = KindInterface
					}
					syms = append(syms, Symbol{
						Name:      sp.Name.Name,
						Kind:      kind,
						Exported:  sp.Name.IsExported(),
						File:      path,
						StartLine: start,
						EndLine:   end,
						Signature: firstLineSnippet(src, start),
						Language:  "go",
					})
				case *goast.ValueSpec:
					kind := KindVar
					if d.Tok == token.CONST {
						kind = KindConst
					}
					start := fset.Position(sp.Pos()).Line
					end := fset.Position(sp.End()).Line
					for _, name := range sp.Names {
						if name.Name == "_" {
							continue
						}
						syms = append(syms, Symbol{
							Name:      name.Name,
							Kind:      kind,
							Exported:  name.IsExported(),
							File:      path,
							StartLine: start,
							EndLine:   end,
							Signature: firstLineSnippet(src, start),
							Language:  "go",
						})
					}
				}
			}
		}
	}
	return syms, nil
}

func formatGoExpr(expr goast.Expr) string {
	switch e := expr.(type) {
	case *goast.Ident:
		return e.Name
	case *goast.StarExpr:
		return formatGoExpr(e.X)
	case *goast.IndexExpr:
		return formatGoExpr(e.X)
	case *goast.IndexListExpr:
		return formatGoExpr(e.X)
	case *goast.SelectorExpr:
		return formatGoExpr(e.X) + "." + e.Sel.Name
	default:
		return ""
	}
}

var (
	goFallbackFuncRe = regexp.MustCompile(`^func\s+(?:\([^)]*\s+\*?([A-Za-z_]\w*)\)\s+)?([A-Za-z_]\w*)\s*[\[(]`)
	goFallbackTypeRe = regexp.MustCompile(`^type\s+([A-Za-z_]\w*)\s+(struct|interface|\S+)`)
)

func extractGoFallback(path string, src []byte) []Symbol {
	lines := strings.Split(string(src), "\n")
	var syms []Symbol
	for i, raw := range lines {
		line := strings.TrimSpace(raw)
		if m := goFallbackFuncRe.FindStringSubmatch(line); m != nil {
			kind := KindFunction
			if m[1] != "" {
				kind = KindMethod
			}
			syms = append(syms, Symbol{
				Name:      m[2],
				Kind:      kind,
				Exported:  isUpperStart(m[2]),
				File:      path,
				StartLine: i + 1,
				EndLine:   findBraceBlockEnd(lines, i),
				Receiver:  m[1],
				Signature: line,
				Language:  "go",
			})
		} else if m := goFallbackTypeRe.FindStringSubmatch(line); m != nil {
			kind := KindType
			if m[2] == "struct" {
				kind = KindStruct
			} else if m[2] == "interface" {
				kind = KindInterface
			}
			syms = append(syms, Symbol{
				Name:      m[1],
				Kind:      kind,
				Exported:  isUpperStart(m[1]),
				File:      path,
				StartLine: i + 1,
				EndLine:   findBraceBlockEnd(lines, i),
				Signature: line,
				Language:  "go",
			})
		}
	}
	return syms
}

// --- TypeScript / JavaScript deterministic lexer/parser ---

var (
	tsInterfaceRe = regexp.MustCompile(`^(export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)`)
	tsTypeRe      = regexp.MustCompile(`^(export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=`)
	tsClassRe     = regexp.MustCompile(`^(export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)`)
	tsEnumRe      = regexp.MustCompile(`^(export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)`)
	tsFuncRe      = regexp.MustCompile(`^(export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*[\(<]`)
	tsArrowConstRe = regexp.MustCompile(`^(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>`)
	tsConstValRe  = regexp.MustCompile(`^(export\s+)(?:const)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=`)
	tsMethodRe    = regexp.MustCompile(`^(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+|override\s+|async\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::[^{;]+)?\{`)
)

func extractTSJS(path string, src []byte) ([]Symbol, error) {
	cleaned := stripCStyleComments(string(src))
	lines := strings.Split(cleaned, "\n")
	rawLines := strings.Split(string(src), "\n")
	lang := "typescript"
	ext := strings.ToLower(filepath.Ext(path))
	if ext == ".js" || ext == ".jsx" || ext == ".mjs" || ext == ".cjs" {
		lang = "javascript"
	}

	var syms []Symbol
	braceDepth := 0
	var activeClass string
	classDepth := -1

	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		sig := ""
		if i < len(rawLines) {
			sig = strings.TrimSpace(rawLines[i])
		}

		if braceDepth == 0 {
			switch {
			case tsInterfaceRe.MatchString(trimmed):
				m := tsInterfaceRe.FindStringSubmatch(trimmed)
				syms = append(syms, Symbol{
					Name: m[2], Kind: KindInterface, Exported: m[1] != "",
					File: path, StartLine: i + 1, EndLine: findBraceBlockEnd(lines, i),
					Signature: sig, Language: lang,
				})
			case tsTypeRe.MatchString(trimmed):
				m := tsTypeRe.FindStringSubmatch(trimmed)
				end := i + 1
				if strings.Contains(trimmed, "{") {
					end = findBraceBlockEnd(lines, i)
				}
				syms = append(syms, Symbol{
					Name: m[2], Kind: KindType, Exported: m[1] != "",
					File: path, StartLine: i + 1, EndLine: end,
					Signature: sig, Language: lang,
				})
			case tsClassRe.MatchString(trimmed):
				m := tsClassRe.FindStringSubmatch(trimmed)
				activeClass = m[2]
				classDepth = braceDepth + 1
				syms = append(syms, Symbol{
					Name: m[2], Kind: KindClass, Exported: m[1] != "",
					File: path, StartLine: i + 1, EndLine: findBraceBlockEnd(lines, i),
					Signature: sig, Language: lang,
				})
			case tsEnumRe.MatchString(trimmed):
				m := tsEnumRe.FindStringSubmatch(trimmed)
				syms = append(syms, Symbol{
					Name: m[2], Kind: KindEnum, Exported: m[1] != "",
					File: path, StartLine: i + 1, EndLine: findBraceBlockEnd(lines, i),
					Signature: sig, Language: lang,
				})
			case tsFuncRe.MatchString(trimmed):
				m := tsFuncRe.FindStringSubmatch(trimmed)
				syms = append(syms, Symbol{
					Name: m[2], Kind: KindFunction, Exported: m[1] != "",
					File: path, StartLine: i + 1, EndLine: findBraceBlockEnd(lines, i),
					Signature: sig, Language: lang,
				})
			case tsArrowConstRe.MatchString(trimmed):
				m := tsArrowConstRe.FindStringSubmatch(trimmed)
				end := i + 1
				if strings.Contains(trimmed, "{") {
					end = findBraceBlockEnd(lines, i)
				}
				syms = append(syms, Symbol{
					Name: m[2], Kind: KindFunction, Exported: m[1] != "",
					File: path, StartLine: i + 1, EndLine: end,
					Signature: sig, Language: lang,
				})
			case tsConstValRe.MatchString(trimmed):
				m := tsConstValRe.FindStringSubmatch(trimmed)
				syms = append(syms, Symbol{
					Name: m[2], Kind: KindConst, Exported: true,
					File: path, StartLine: i + 1, EndLine: i + 1,
					Signature: sig, Language: lang,
				})
			}
		} else if activeClass != "" && braceDepth == classDepth {
			if m := tsMethodRe.FindStringSubmatch(trimmed); m != nil {
				name := m[1]
				if !isControlKeyword(name) && name != "constructor" {
					syms = append(syms, Symbol{
						Name: name, Kind: KindMethod, Exported: !strings.HasPrefix(trimmed, "private ") && !strings.HasPrefix(name, "_"),
						File: path, StartLine: i + 1, EndLine: findBraceBlockEnd(lines, i),
						Receiver: activeClass, Signature: sig, Language: lang,
					})
				}
			}
		}

		braceDepth += countBracesIgnoringStrings(line)
		if braceDepth < 0 {
			braceDepth = 0
		}
		if braceDepth < classDepth {
			activeClass = ""
			classDepth = -1
		}
	}

	return syms, nil
}

// --- Python deterministic indentation-aware parser ---

var (
	pyClassRe = regexp.MustCompile(`^class\s+([A-Za-z_]\w*)\s*[\(:]`)
	pyFuncRe  = regexp.MustCompile(`^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(`)
)

func extractPython(path string, src []byte) ([]Symbol, error) {
	lines := strings.Split(string(src), "\n")
	var syms []Symbol
	type pyScope struct {
		name   string
		indent int
	}
	var classStack []pyScope

	for i, raw := range lines {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		indent := countLeadingIndent(raw)
		for len(classStack) > 0 && indent <= classStack[len(classStack)-1].indent {
			classStack = classStack[:len(classStack)-1]
		}

		if m := pyClassRe.FindStringSubmatch(trimmed); m != nil {
			end := findPythonBlockEnd(lines, i, indent)
			syms = append(syms, Symbol{
				Name:      m[1],
				Kind:      KindClass,
				Exported:  !strings.HasPrefix(m[1], "_"),
				File:      path,
				StartLine: i + 1,
				EndLine:   end,
				Signature: trimmed,
				Language:  "python",
			})
			classStack = append(classStack, pyScope{name: m[1], indent: indent})
		} else if m := pyFuncRe.FindStringSubmatch(trimmed); m != nil {
			end := findPythonBlockEnd(lines, i, indent)
			kind := KindFunction
			var recv string
			if len(classStack) > 0 && indent > classStack[len(classStack)-1].indent {
				kind = KindMethod
				recv = classStack[len(classStack)-1].name
			}
			syms = append(syms, Symbol{
				Name:      m[1],
				Kind:      kind,
				Exported:  !strings.HasPrefix(m[1], "_"),
				File:      path,
				StartLine: i + 1,
				EndLine:   end,
				Receiver:  recv,
				Signature: trimmed,
				Language:  "python",
			})
		}
	}
	return syms, nil
}

// --- Rust deterministic parser ---

var (
	rsStructRe = regexp.MustCompile(`^(pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)`)
	rsEnumRe   = regexp.MustCompile(`^(pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)`)
	rsTraitRe  = regexp.MustCompile(`^(pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_]\w*)`)
	rsTypeRe   = regexp.MustCompile(`^(pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)`)
	rsImplRe   = regexp.MustCompile(`^(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:[A-Za-z_][\w:<>]*\s+for\s+)?([A-Za-z_]\w*)`)
	rsFnRe     = regexp.MustCompile(`^(pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]+"\s+)?fn\s+([A-Za-z_]\w*)`)
)

func extractRust(path string, src []byte) ([]Symbol, error) {
	cleaned := stripCStyleComments(string(src))
	lines := strings.Split(cleaned, "\n")
	rawLines := strings.Split(string(src), "\n")

	var syms []Symbol
	braceDepth := 0
	var activeImpl string
	implDepth := -1

	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#[") {
			continue
		}
		sig := ""
		if i < len(rawLines) {
			sig = strings.TrimSpace(rawLines[i])
		}

		if braceDepth == 0 {
			switch {
			case rsStructRe.MatchString(trimmed):
				m := rsStructRe.FindStringSubmatch(trimmed)
				syms = append(syms, Symbol{
					Name: m[2], Kind: KindStruct, Exported: m[1] != "",
					File: path, StartLine: i + 1, EndLine: findBraceBlockEnd(lines, i),
					Signature: sig, Language: "rust",
				})
			case rsEnumRe.MatchString(trimmed):
				m := rsEnumRe.FindStringSubmatch(trimmed)
				syms = append(syms, Symbol{
					Name: m[2], Kind: KindEnum, Exported: m[1] != "",
					File: path, StartLine: i + 1, EndLine: findBraceBlockEnd(lines, i),
					Signature: sig, Language: "rust",
				})
			case rsTraitRe.MatchString(trimmed):
				m := rsTraitRe.FindStringSubmatch(trimmed)
				syms = append(syms, Symbol{
					Name: m[2], Kind: KindTrait, Exported: m[1] != "",
					File: path, StartLine: i + 1, EndLine: findBraceBlockEnd(lines, i),
					Signature: sig, Language: "rust",
				})
			case rsTypeRe.MatchString(trimmed):
				m := rsTypeRe.FindStringSubmatch(trimmed)
				syms = append(syms, Symbol{
					Name: m[2], Kind: KindType, Exported: m[1] != "",
					File: path, StartLine: i + 1, EndLine: i + 1,
					Signature: sig, Language: "rust",
				})
			case rsImplRe.MatchString(trimmed):
				m := rsImplRe.FindStringSubmatch(trimmed)
				activeImpl = m[1]
				implDepth = braceDepth + 1
			case rsFnRe.MatchString(trimmed):
				m := rsFnRe.FindStringSubmatch(trimmed)
				syms = append(syms, Symbol{
					Name: m[2], Kind: KindFunction, Exported: m[1] != "",
					File: path, StartLine: i + 1, EndLine: findBraceBlockEnd(lines, i),
					Signature: sig, Language: "rust",
				})
			}
		} else if activeImpl != "" && braceDepth == implDepth {
			if m := rsFnRe.FindStringSubmatch(trimmed); m != nil {
				syms = append(syms, Symbol{
					Name: m[2], Kind: KindMethod, Exported: m[1] != "",
					File: path, StartLine: i + 1, EndLine: findBraceBlockEnd(lines, i),
					Receiver: activeImpl, Signature: sig, Language: "rust",
				})
			}
		}

		braceDepth += countBracesIgnoringStrings(line)
		if braceDepth < 0 {
			braceDepth = 0
		}
		if braceDepth < implDepth {
			activeImpl = ""
			implDepth = -1
		}
	}
	return syms, nil
}

// --- C / C++ / Java / C# generic C-like extractor ---

var (
	cTypeRe = regexp.MustCompile(`^(?:public\s+|private\s+|protected\s+|internal\s+|static\s+|final\s+|abstract\s+|typedef\s+)*(struct|class|interface|enum)\s+([A-Za-z_]\w*)`)
	cFuncRe = regexp.MustCompile(`^(?:public\s+|private\s+|protected\s+|static\s+|inline\s+|virtual\s+|extern\s+|async\s+|override\s+)*[A-Za-z_][\w:<>*&\s]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:const\s*)?\{`)
)

func extractCLike(path string, src []byte) ([]Symbol, error) {
	cleaned := stripCStyleComments(string(src))
	lines := strings.Split(cleaned, "\n")
	rawLines := strings.Split(string(src), "\n")
	lang := strings.TrimPrefix(strings.ToLower(filepath.Ext(path)), ".")

	var syms []Symbol
	braceDepth := 0
	for i, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		sig := ""
		if i < len(rawLines) {
			sig = strings.TrimSpace(rawLines[i])
		}
		if braceDepth <= 1 {
			if m := cTypeRe.FindStringSubmatch(trimmed); m != nil {
				kind := KindStruct
				switch m[1] {
				case "class":
					kind = KindClass
				case "interface":
					kind = KindInterface
				case "enum":
					kind = KindEnum
				}
				syms = append(syms, Symbol{
					Name: m[2], Kind: kind, Exported: !strings.HasPrefix(trimmed, "private "),
					File: path, StartLine: i + 1, EndLine: findBraceBlockEnd(lines, i),
					Signature: sig, Language: lang,
				})
			} else if m := cFuncRe.FindStringSubmatch(trimmed); m != nil && !isControlKeyword(m[1]) {
				syms = append(syms, Symbol{
					Name: m[1], Kind: KindFunction, Exported: !strings.HasPrefix(trimmed, "private ") && !strings.HasPrefix(trimmed, "static "),
					File: path, StartLine: i + 1, EndLine: findBraceBlockEnd(lines, i),
					Signature: sig, Language: lang,
				})
			}
		}
		braceDepth += countBracesIgnoringStrings(line)
		if braceDepth < 0 {
			braceDepth = 0
		}
	}
	return syms, nil
}

// --- Lexer / line helpers ---

func stripCStyleComments(src string) string {
	var b strings.Builder
	b.Grow(len(src))
	n := len(src)
	inSingle, inDouble, inBacktick := false, false, false
	inLineComment, inBlockComment := false, false

	for i := 0; i < n; i++ {
		c := src[i]
		next := byte(0)
		if i+1 < n {
			next = src[i+1]
		}
		if inLineComment {
			if c == '\n' {
				inLineComment = false
				b.WriteByte('\n')
			}
			continue
		}
		if inBlockComment {
			if c == '*' && next == '/' {
				inBlockComment = false
				i++
			} else if c == '\n' {
				b.WriteByte('\n')
			}
			continue
		}
		if inSingle {
			b.WriteByte(c)
			if c == '\\' && i+1 < n {
				i++
				b.WriteByte(src[i])
			} else if c == '\'' {
				inSingle = false
			}
			continue
		}
		if inDouble {
			b.WriteByte(c)
			if c == '\\' && i+1 < n {
				i++
				b.WriteByte(src[i])
			} else if c == '"' {
				inDouble = false
			}
			continue
		}
		if inBacktick {
			b.WriteByte(c)
			if c == '\\' && i+1 < n {
				i++
				b.WriteByte(src[i])
			} else if c == '`' {
				inBacktick = false
			}
			continue
		}

		if c == '/' && next == '/' {
			inLineComment = true
			i++
			continue
		}
		if c == '/' && next == '*' {
			inBlockComment = true
			i++
			continue
		}
		switch c {
		case '\'':
			inSingle = true
		case '"':
			inDouble = true
		case '`':
			inBacktick = true
		}
		b.WriteByte(c)
	}
	return b.String()
}

func countBracesIgnoringStrings(line string) int {
	delta := 0
	var quote byte
	for i := 0; i < len(line); i++ {
		c := line[i]
		if quote != 0 {
			if c == '\\' {
				i++
				continue
			}
			if c == quote {
				quote = 0
			}
			continue
		}
		switch c {
		case '"', '\'', '`':
			quote = c
		case '{':
			delta++
		case '}':
			delta--
		}
	}
	return delta
}

func findBraceBlockEnd(lines []string, startIdx int) int {
	depth := 0
	seenOpen := false
	for i := startIdx; i < len(lines); i++ {
		line := lines[i]
		var quote byte
		for j := 0; j < len(line); j++ {
			c := line[j]
			if quote != 0 {
				if c == '\\' {
					j++
					continue
				}
				if c == quote {
					quote = 0
				}
				continue
			}
			switch c {
			case '"', '\'', '`':
				quote = c
			case '{':
				depth++
				seenOpen = true
			case '}':
				depth--
				if seenOpen && depth == 0 {
					return i + 1
				}
			}
		}
		if !seenOpen && strings.HasSuffix(strings.TrimSpace(line), ";") {
			return i + 1
		}
	}
	return startIdx + 1
}

func countLeadingIndent(line string) int {
	n := 0
	for i := 0; i < len(line); i++ {
		if line[i] == ' ' {
			n++
		} else if line[i] == '\t' {
			n += 4
		} else {
			break
		}
	}
	return n
}

func findPythonBlockEnd(lines []string, startIdx, baseIndent int) int {
	lastContent := startIdx
	for i := startIdx + 1; i < len(lines); i++ {
		trimmed := strings.TrimSpace(lines[i])
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if countLeadingIndent(lines[i]) <= baseIndent {
			break
		}
		lastContent = i
	}
	return lastContent + 1
}

func firstLineSnippet(src []byte, lineNum int) string {
	if lineNum <= 0 {
		return ""
	}
	cur := 1
	start := 0
	for i := 0; i < len(src); i++ {
		if cur == lineNum {
			start = i
			break
		}
		if src[i] == '\n' {
			cur++
		}
	}
	end := start
	for end < len(src) && src[end] != '\n' {
		end++
	}
	return strings.TrimSpace(string(src[start:end]))
}

func isUpperStart(name string) bool {
	return len(name) > 0 && name[0] >= 'A' && name[0] <= 'Z'
}

func isControlKeyword(word string) bool {
	switch word {
	case "if", "for", "while", "switch", "catch", "return", "else", "do", "try", "finally":
		return true
	default:
		return false
	}
}
