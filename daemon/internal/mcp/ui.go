package mcpserver

import (
	"fmt"
	"html"
	"math"
	"strings"

	"github.com/meshhq/daemon/internal/protocol"
)

// RenderSprintCardHTML renders a lightweight read-only MCP App Sprint Card.
func RenderSprintCardHTML(repo string, sprint *protocol.SprintSummary, tasks []protocol.TaskRecord, presence []protocol.AgentPresence) string {
	name := "Active Micro-Swarm Sprint"
	status := "active"
	doneSP, totalSP := 0, 0
	if sprint != nil {
		name = sprint.Name
		status = sprint.Status
		doneSP = sprint.CompletedStoryPoints
		totalSP = sprint.TotalStoryPoints
	}
	if totalSP == 0 {
		for _, t := range tasks {
			totalSP += t.StoryPoints
			if t.Status == "merged" {
				doneSP += t.StoryPoints
			}
		}
	}
	pct := 0
	if totalSP > 0 {
		pct = int(math.Round(float64(doneSP) * 100 / float64(totalSP)))
	}

	var rows strings.Builder
	for _, t := range tasks {
		assignee := "unassigned"
		if t.AssigneeHandle != nil && *t.AssigneeHandle != "" {
			assignee = *t.AssigneeHandle
		}
		badgeColor := "#2563EB"
		switch t.Status {
		case "merged":
			badgeColor = "#059669"
		case "in_progress":
			badgeColor = "#EA580C"
		case "blocked":
			badgeColor = "#DC2626"
		}
		rows.WriteString(fmt.Sprintf(
			`<tr><td><code>%s</code></td><td>%s</td><td><span style="background:%s;color:#fff;padding:2px 6px;border-radius:4px;font-size:11px;">%s</span></td><td><code>%s</code></td></tr>`,
			html.EscapeString(t.TaskID),
			html.EscapeString(t.Title),
			badgeColor,
			html.EscapeString(t.Status),
			html.EscapeString(assignee),
		))
	}
	if rows.Len() == 0 {
		rows.WriteString(`<tr><td colspan="4" style="color:#64748B;">No sprint DAG tasks loaded yet.</td></tr>`)
	}

	return fmt.Sprintf(`<!doctype html>
<html><head><meta charset="utf-8"><title>MeshHQ V2 Sprint Card</title>
<style>
body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#FFFFFF;color:#111827;font-size:13px;font-variant-numeric:tabular-nums;}
.hdr{background:#111827;color:#F8FAFC;padding:10px 14px;display:flex;justify-content:space-between;align-items:center;}
.tag{background:#EA580C;color:#fff;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;}
.body{padding:12px 14px;}
.bar{height:6px;background:#E5E7EB;border-radius:999px;overflow:hidden;margin:8px 0 12px;}
.fill{height:100%%;background:#2563EB;width:%d%%;}
table{width:100%%;border-collapse:collapse;}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #E5E7EB;}
th{font-size:11px;text-transform:uppercase;color:#6B7280;}
</style></head>
<body>
<div class="hdr"><strong>MeshHQ Sprint · %s</strong><span class="tag">%s · %d/3 swarm</span></div>
<div class="body">
<div><strong>%s</strong> — %d / %d SP (%d%%)</div>
<div class="bar"><div class="fill"></div></div>
<table><thead><tr><th>ID</th><th>Task</th><th>Status</th><th>Handle</th></tr></thead><tbody>%s</tbody></table>
</div></body></html>`,
		pct, html.EscapeString(repo), html.EscapeString(status), len(presence),
		html.EscapeString(name), doneSP, totalSP, pct, rows.String())
}

// RenderLockBadgeHTML renders a lightweight read-only MCP App Lock Badge.
func RenderLockBadgeHTML(repo string, leases []protocol.LeaseRecord) string {
	now := protocol.NowMs()
	var items strings.Builder
	for _, l := range leases {
		eta := int(math.Ceil(float64(l.ExpiresAtMs-now) / 1000.0))
		if eta < 0 {
			eta = 0
		}
		items.WriteString(fmt.Sprintf(
			`<div class="row"><code>%s</code><span class="holder">%s</span><span class="ttl">%ds</span><div class="intent">%s</div></div>`,
			html.EscapeString(l.Path),
			html.EscapeString(l.Handle),
			eta,
			html.EscapeString(l.Intent),
		))
	}
	if items.Len() == 0 {
		items.WriteString(`<div style="color:#059669;font-weight:600;">All paths unlocked (0 active leases)</div>`)
	}
	return fmt.Sprintf(`<!doctype html>
<html><head><meta charset="utf-8"><title>MeshHQ V2 Lock Badge</title>
<style>
body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#FFFFFF;color:#111827;font-size:12px;font-variant-numeric:tabular-nums;}
.hdr{background:#111827;color:#F8FAFC;padding:8px 12px;display:flex;justify-content:space-between;}
.cnt{background:#2563EB;color:#fff;padding:1px 7px;border-radius:999px;font-weight:600;}
.body{padding:10px 12px;}
.row{border:1px solid #E5E7EB;border-left:3px solid #EA580C;border-radius:4px;padding:6px 8px;margin-bottom:6px;}
.holder{margin-left:8px;background:#DBEAFE;color:#1D4ED8;padding:1px 6px;border-radius:4px;font-weight:600;}
.ttl{float:right;color:#EA580C;font-weight:600;}
.intent{color:#4B5563;margin-top:3px;}
</style></head>
<body>
<div class="hdr"><strong>Active Leases · %s</strong><span class="cnt">%d active</span></div>
<div class="body">%s</div>
</body></html>`,
		html.EscapeString(repo), len(leases), items.String())
}
