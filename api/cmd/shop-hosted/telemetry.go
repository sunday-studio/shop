package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"

	"shop/internal/hosted/control"
)

var planCache struct {
	mu   sync.Mutex
	at   time.Time
	data map[string]int64
}

// planStateCounts counts households per plan state from the cached state the lifecycle runner keeps. It
// is read at each metric export and cached for five minutes so a short export interval stays cheap.
func planStateCounts(ctx context.Context, st *control.Store) map[string]int64 {
	planCache.mu.Lock()
	defer planCache.mu.Unlock()
	if planCache.data != nil && time.Since(planCache.at) < 5*time.Minute {
		return planCache.data
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	hs, err := st.ListHouseholds(ctx, control.HouseholdActive, control.HouseholdTombstoned)
	if err != nil {
		return planCache.data
	}
	out := map[string]int64{}
	for _, h := range hs {
		s := h.PlanStateCache
		if s == "" {
			s = "unknown"
		}
		out[s]++
	}
	planCache.data, planCache.at = out, time.Now()
	return out
}

// backupSuccess reads the status file the backup process leaves in the backup folder.
func backupSuccess(dir string) (time.Time, bool) {
	b, err := os.ReadFile(filepath.Join(dir, "last_backup.json"))
	if err != nil {
		return time.Time{}, false
	}
	var st setStatus
	if json.Unmarshal(b, &st) != nil || !st.OK {
		return time.Time{}, false
	}
	return st.At, true
}
