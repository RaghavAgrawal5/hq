package mcpserver

import (
	"encoding/json"
	"math"
	"sort"
	"strings"

	"github.com/meshhq/daemon/internal/config"
	"github.com/meshhq/daemon/internal/lease"
	"github.com/meshhq/daemon/internal/protocol"
)

const HardMaxContextCapsuleTokens = 800

type ContextCapsuleGotcha struct {
	GotchaID  string `json:"gotcha_id"`
	ScopePath string `json:"scope_path"`
	Severity  string `json:"severity"`
	Discovery string `json:"discovery"`
}

type ContextCapsulePeerLease struct {
	Path   string `json:"path"`
	Holder string `json:"holder"`
	Intent string `json:"intent"`
	ETASec int    `json:"eta_sec"`
}

type ContextCapsule struct {
	TaskID            string                    `json:"task_id"`
	Title             string                    `json:"title"`
	Description       string                    `json:"description"`
	WriteScope        []string                  `json:"write_scope"`
	ReadOnlyContracts []string                  `json:"read_only_contracts"`
	ContractBaseSHA   *string                   `json:"contract_base_sha"`
	DefinitionOfDone  []string                  `json:"definition_of_done"`
	RelevantGotchas   []ContextCapsuleGotcha    `json:"relevant_gotchas"`
	ActivePeerLeases  []ContextCapsulePeerLease `json:"active_peer_leases"`
	VerifyCommands    []string                  `json:"verify_commands"`
	EstimatedTokens   int                       `json:"estimated_tokens"`
	MaxTokens         int                       `json:"max_tokens"`
	Truncated         bool                      `json:"truncated"`
}

func EstimateTokens(text string) int {
	return lease.EstimateTokens(text)
}

func estimateCapsuleTokens(c *ContextCapsule) int {
	b, err := json.Marshal(c)
	if err != nil {
		return HardMaxContextCapsuleTokens
	}
	toks := EstimateTokens(string(b))
	if toks < 1 {
		toks = 1
	}
	return toks
}

func BuildContextCapsule(
	task protocol.TaskRecord,
	contractBaseSHA *string,
	gotchas []protocol.GotchaRecord,
	peerLeases []protocol.LeaseRecord,
	verifyCommands []string,
	maxTokens int,
) *ContextCapsule {
	if maxTokens <= 0 || maxTokens > HardMaxContextCapsuleTokens {
		maxTokens = HardMaxContextCapsuleTokens
	}

	title := truncateStr(strings.TrimSpace(task.Title), 160)
	desc := truncateStr(strings.TrimSpace(task.Description), 1000)

	writeScope := copyNonNil(task.WriteScope)
	contracts := copyNonNil(task.ReadOnlyContracts)
	dod := copyNonNil(task.DefinitionOfDone)
	verify := copyNonNil(verifyCommands)

	sortedGotchas := make([]protocol.GotchaRecord, len(gotchas))
	copy(sortedGotchas, gotchas)
	sort.SliceStable(sortedGotchas, func(i, j int) bool {
		ri := scopeScore(sortedGotchas[i].ScopePath, writeScope)
		rj := scopeScore(sortedGotchas[j].ScopePath, writeScope)
		if ri != rj {
			return ri > rj
		}
		si := severityRank(sortedGotchas[i].Severity)
		sj := severityRank(sortedGotchas[j].Severity)
		if si != sj {
			return si > sj
		}
		return sortedGotchas[i].CreatedAtMs > sortedGotchas[j].CreatedAtMs
	})
	capGotchas := make([]ContextCapsuleGotcha, 0, len(sortedGotchas))
	for _, g := range sortedGotchas {
		capGotchas = append(capGotchas, ContextCapsuleGotcha{
			GotchaID:  g.GotchaID,
			ScopePath: g.ScopePath,
			Severity:  g.Severity,
			Discovery: truncateStr(g.Discovery, 240),
		})
	}

	now := protocol.NowMs()
	sortedLeases := make([]protocol.LeaseRecord, len(peerLeases))
	copy(sortedLeases, peerLeases)
	sort.SliceStable(sortedLeases, func(i, j int) bool {
		ri := scopeScore(sortedLeases[i].Path, writeScope)
		rj := scopeScore(sortedLeases[j].Path, writeScope)
		if ri != rj {
			return ri > rj
		}
		return sortedLeases[i].Path < sortedLeases[j].Path
	})
	if len(sortedLeases) > 5 {
		sortedLeases = sortedLeases[:5]
	}
	capLeases := make([]ContextCapsulePeerLease, 0, len(sortedLeases))
	for _, l := range sortedLeases {
		eta := int(math.Ceil(float64(l.ExpiresAtMs-now) / 1000.0))
		if eta < 0 {
			eta = 0
		}
		capLeases = append(capLeases, ContextCapsulePeerLease{
			Path:   l.Path,
			Holder: l.Handle,
			Intent: truncateStr(l.Intent, 120),
			ETASec: eta,
		})
	}

	capsule := &ContextCapsule{
		TaskID:            task.TaskID,
		Title:             title,
		Description:       desc,
		WriteScope:        writeScope,
		ReadOnlyContracts: contracts,
		ContractBaseSHA:   contractBaseSHA,
		DefinitionOfDone:  dod,
		RelevantGotchas:   capGotchas,
		ActivePeerLeases:  capLeases,
		VerifyCommands:    verify,
		EstimatedTokens:   maxTokens,
		MaxTokens:         HardMaxContextCapsuleTokens,
		Truncated:         false,
	}

	fits := func() bool {
		return estimateCapsuleTokens(capsule) <= maxTokens
	}

	if !fits() {
		capsule.Truncated = true
		for i := range capsule.RelevantGotchas {
			capsule.RelevantGotchas[i].Discovery = truncateStr(capsule.RelevantGotchas[i].Discovery, 140)
		}
		for i := range capsule.ActivePeerLeases {
			capsule.ActivePeerLeases[i].Intent = truncateStr(capsule.ActivePeerLeases[i].Intent, 80)
		}
	}
	for !fits() && len(capsule.ActivePeerLeases) > 0 {
		capsule.Truncated = true
		capsule.ActivePeerLeases = capsule.ActivePeerLeases[:len(capsule.ActivePeerLeases)-1]
	}
	for !fits() && len(capsule.RelevantGotchas) > 0 {
		capsule.Truncated = true
		capsule.RelevantGotchas = capsule.RelevantGotchas[:len(capsule.RelevantGotchas)-1]
	}
	for !fits() && len(capsule.Description) > 0 {
		capsule.Truncated = true
		nextLen := len(capsule.Description) / 2
		if nextLen < 24 {
			capsule.Description = ""
		} else {
			capsule.Description = truncateStr(capsule.Description, nextLen)
		}
	}
	for !fits() && len(capsule.VerifyCommands) > 1 {
		capsule.Truncated = true
		capsule.VerifyCommands = capsule.VerifyCommands[:len(capsule.VerifyCommands)-1]
	}
	for !fits() && len(capsule.DefinitionOfDone) > 1 {
		capsule.Truncated = true
		capsule.DefinitionOfDone = capsule.DefinitionOfDone[:len(capsule.DefinitionOfDone)-1]
	}
	for !fits() && len(capsule.DefinitionOfDone) > 0 {
		capsule.Truncated = true
		capsule.DefinitionOfDone = capsule.DefinitionOfDone[:len(capsule.DefinitionOfDone)-1]
	}
	for !fits() && len(capsule.VerifyCommands) > 0 {
		capsule.Truncated = true
		capsule.VerifyCommands = capsule.VerifyCommands[:len(capsule.VerifyCommands)-1]
	}

	est := estimateCapsuleTokens(capsule)
	if est > maxTokens {
		capsule.Truncated = true
		capsule.Title = truncateStr(capsule.Title, 48)
		est = estimateCapsuleTokens(capsule)
		if est > maxTokens {
			est = maxTokens
		}
	}
	capsule.EstimatedTokens = est
	return capsule
}

func severityRank(sev string) int {
	switch strings.ToLower(sev) {
	case "critical":
		return 3
	case "warn", "warning":
		return 2
	default:
		return 1
	}
}

func scopeScore(path string, writeScope []string) int {
	norm := config.NormalizeRepoPath(path)
	best := 0
	for _, ws := range writeScope {
		nws := config.NormalizeRepoPath(ws)
		if config.GlobMatch(nws, norm) || config.GlobMatch(norm, nws) {
			return 3
		}
		if sharedDirPrefix(norm, nws) {
			best = 2
		}
	}
	return best
}

func sharedDirPrefix(a, b string) bool {
	pa := strings.Split(a, "/")
	pb := strings.Split(b, "/")
	if len(pa) == 0 || len(pb) == 0 {
		return false
	}
	return pa[0] != "" && pa[0] == pb[0]
}

func truncateStr(s string, maxLen int) string {
	if maxLen <= 0 || len(s) <= maxLen {
		return s
	}
	if maxLen <= 3 {
		return s[:maxLen]
	}
	return strings.TrimSpace(s[:maxLen-3]) + "..."
}

func copyNonNil(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	out := make([]string, len(in))
	copy(out, in)
	return out
}
