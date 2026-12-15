package ast

import (
	"testing"
)

func TestExtractGoSymbols(t *testing.T) {
	src := `package demo

type Coordinator interface {
	Assign(taskID string) error
}

type LeaseManager struct {
	ttl int
}

func (l *LeaseManager) Acquire(path string) bool {
	return true
}

func helper() {}
`
	syms, err := ExtractBytes("manager.go", []byte(src))
	if err != nil {
		t.Fatalf("ExtractBytes failed: %v", err)
	}
	got := map[string]Symbol{}
	for _, s := range syms {
		got[s.QualifiedName()] = s
	}

	if got["Coordinator"].Kind != KindInterface || !got["Coordinator"].Exported {
		t.Fatalf("missing Coordinator interface: %+v", got["Coordinator"])
	}
	if got["LeaseManager"].Kind != KindStruct || !got["LeaseManager"].Exported {
		t.Fatalf("missing LeaseManager struct: %+v", got["LeaseManager"])
	}
	if got["LeaseManager.Acquire"].Kind != KindMethod || !got["LeaseManager.Acquire"].Exported {
		t.Fatalf("missing LeaseManager.Acquire method: %+v", got["LeaseManager.Acquire"])
	}
	if got["helper"].Kind != KindFunction || got["helper"].Exported {
		t.Fatalf("unexpected helper symbol: %+v", got["helper"])
	}
}

func TestExtractTypeScriptSymbols(t *testing.T) {
	src := `// comment with export function Fake() {}
export interface SprintState {
  id: string;
}

export type LeaseStatus = "ACTIVE" | "EXPIRED";

export class SprintRoomDO {
  async handleLease(req: Request): Promise<Response> {
    return new Response("ok");
  }
  private secretHelper() {
    return 1;
  }
}

export const buildCapsule = (input: string) => {
  return input.slice(0, 100);
};
`
	syms, err := ExtractBytes("room.ts", []byte(src))
	if err != nil {
		t.Fatalf("ExtractBytes TS failed: %v", err)
	}
	got := map[string]Symbol{}
	for _, s := range syms {
		got[s.QualifiedName()] = s
	}
	if _, commented := got["Fake"]; commented {
		t.Fatalf("commented function should not be extracted")
	}
	for _, want := range []string{"SprintState", "LeaseStatus", "SprintRoomDO", "SprintRoomDO.handleLease", "buildCapsule"} {
		if _, ok := got[want]; !ok {
			t.Fatalf("missing TS symbol %q in %+v", want, got)
		}
	}
	if got["SprintRoomDO.secretHelper"].Exported {
		t.Fatalf("private method should not be marked exported")
	}
}

func TestExtractPythonAndRustSymbols(t *testing.T) {
	pySrc := `class LockEngine:
    def acquire(self, path: str) -> bool:
        return True
    def _internal(self):
        pass

async def sync_loop():
    return None
`
	pySyms, err := ExtractBytes("engine.py", []byte(pySrc))
	if err != nil {
		t.Fatal(err)
	}
	pyMap := map[string]Symbol{}
	for _, s := range pySyms {
		pyMap[s.QualifiedName()] = s
	}
	if pyMap["LockEngine"].Kind != KindClass || pyMap["LockEngine.acquire"].Kind != KindMethod || pyMap["sync_loop"].Kind != KindFunction {
		t.Fatalf("unexpected python symbols: %+v", pyMap)
	}
	if pyMap["LockEngine._internal"].Exported {
		t.Fatalf("underscore python method should not be exported")
	}

	rsSrc := `pub struct Room {
    id: String,
}

pub trait Coordinator {
    fn tick(&self);
}

impl Room {
    pub async fn acquire_lease(&mut self) -> bool {
        true
    }
}
`
	rsSyms, err := ExtractBytes("room.rs", []byte(rsSrc))
	if err != nil {
		t.Fatal(err)
	}
	rsMap := map[string]Symbol{}
	for _, s := range rsSyms {
		rsMap[s.QualifiedName()] = s
	}
	if rsMap["Room"].Kind != KindStruct || rsMap["Coordinator"].Kind != KindTrait || rsMap["Room.acquire_lease"].Kind != KindMethod {
		t.Fatalf("unexpected rust symbols: %+v", rsMap)
	}
}

func TestCustomExtractorHook(t *testing.T) {
	RegisterExtractor(".zig", func(path string, src []byte) ([]Symbol, error) {
		return []Symbol{{Name: "main", Kind: KindFunction, Exported: true, File: path, StartLine: 1, EndLine: 3, Language: "zig"}}, nil
	})
	defer RegisterExtractor(".zig", nil)

	names, err := ExtractExportedNames("app.zig", []byte("pub fn main() void {}"))
	if err != nil || len(names) != 1 || names[0] != "main" {
		t.Fatalf("custom extractor hook failed: names=%v err=%v", names, err)
	}
}
