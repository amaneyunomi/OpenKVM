package store_test

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"strconv"
	"testing"

	bolt "go.etcd.io/bbolt"

	"openkvm/internal/domain"
	"openkvm/internal/store"
)

// Use the persisted v1 representation directly so changes to struct tags,
// bucket names or keys cannot silently change both the fixture and its reader.
func TestV1MetadataCompatibility(t *testing.T) {
	const record = `{
		"Users":{"u":{"id":"u","name":"operator","admin":true,"Hash":"old-hash","Salt":"old-salt"}},
		"Sessions":{"token-digest":{"UserID":"u","Expires":"2027-01-01T00:00:00Z"}},
		"Projects":{"p":{"id":"p","name":"default","members":{"u":true},"quota":{"disk_gib":40}}},
		"Resources":{"v":{"id":"v","project_id":"p","kind":"volumes","name":"data","spec":{"disk_gib":10},"status":"pending","operation":"create","created_at":"2026-12-01T00:00:00Z"}}
	}`
	dir := t.TempDir()
	raw, err := bolt.Open(filepath.Join(dir, "openkvm.db"), 0600, nil)
	if err != nil {
		t.Fatal(err)
	}
	err = raw.Update(func(tx *bolt.Tx) error {
		b, err := tx.CreateBucket([]byte("v1"))
		if err != nil {
			return err
		}
		return b.Put([]byte("state"), []byte(record))
	})
	if closeErr := raw.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}
	if err != nil {
		t.Fatal(err)
	}

	metadata, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer metadata.Close()
	abort := errors.New("abort test transaction")
	err = metadata.Update(func(st *domain.State) error {
		delete(st.Resources, "v")
		return abort
	})
	if !errors.Is(err, abort) {
		t.Fatalf("update returned %v", err)
	}
	err = metadata.View(func(st *domain.State) error {
		user := st.Users["u"]
		if !user.Admin || user.Hash != "old-hash" || user.Salt != "old-salt" || st.Sessions["token-digest"].UserID != "u" {
			t.Fatal("legacy credentials or session not recovered")
		}
		project, err := st.ProjectFor(user.User, "p")
		if err != nil || !project.Members["u"] || project.Quota.DiskGiB != 40 || project.Quota.FloatingIPs != domain.DefaultFloatingIPQuota {
			t.Fatal("legacy project not recovered", err)
		}
		volume := st.Resources["v"]
		if volume.Phase != domain.PhasePending || volume.Operation != domain.OperationCreate || st.Usage("p").DiskGiB != 10 {
			t.Fatal("legacy volume or pending operation lost")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestFloatingIPQuotaUpgradePreservesAllocationsAndExplicitZero(t *testing.T) {
	dir := t.TempDir()
	raw, err := bolt.Open(filepath.Join(dir, "openkvm.db"), 0600, nil)
	if err != nil {
		t.Fatal(err)
	}
	resources := map[string]domain.Resource{}
	const existing = domain.DefaultFloatingIPQuota + 3
	for i := range existing {
		id := strconv.Itoa(i)
		resources[id] = domain.Resource{ID: id, Kind: domain.KindFloatingIP, ProjectID: "old", FloatingIP: &domain.FloatingIP{Address: "192.0.2." + id}}
	}
	data, err := json.Marshal(map[string]any{
		"Projects": map[string]any{
			"old":  map[string]any{"id": "old", "quota": map[string]int{"images": 7}},
			"zero": map[string]any{"id": "zero", "quota": map[string]int{"floating_ips": 0}},
		},
		"Resources": resources,
	})
	if err != nil {
		t.Fatal(err)
	}
	err = raw.Update(func(tx *bolt.Tx) error {
		b, err := tx.CreateBucket([]byte("v1"))
		if err != nil {
			return err
		}
		return b.Put([]byte("state"), data)
	})
	if closeErr := raw.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		db, err := store.Open(dir)
		if err != nil {
			t.Fatal(err)
		}
		err = db.View(func(st *domain.State) error {
			q := st.Projects["old"].Quota
			if q.Images != 7 || q.FloatingIPs != existing || st.Usage("old").FloatingIPs != existing || st.Projects["zero"].Quota.FloatingIPs != 0 {
				t.Error("incorrect quota upgrade", st.Projects, st.Usage("old"))
			}
			return nil
		})
		if closeErr := db.Close(); closeErr != nil {
			t.Fatal(closeErr)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
}

func TestCountBoltResources(t *testing.T) {
	dir := t.TempDir()
	dbFile := filepath.Join(dir, "openkvm.db")

	s, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if closeErr := s.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}
	n, err := store.CountBoltResources(dbFile)
	if err != nil || n != 0 {
		t.Fatalf("empty store CountBoltResources = (%d, %v), want (0, nil)", n, err)
	}

	s, err = store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	err = s.Update(func(st *domain.State) error {
		st.Resources["vol-1"] = domain.Resource{ID: "vol-1", ProjectID: "p", Kind: domain.KindVolume}
		st.Resources["net-1"] = domain.Resource{ID: "net-1", ProjectID: "p", Kind: domain.KindNetwork}
		return nil
	})
	if closeErr := s.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}
	if err != nil {
		t.Fatal(err)
	}
	n, err = store.CountBoltResources(dbFile)
	if err != nil || n != 2 {
		t.Fatalf("populated store CountBoltResources = (%d, %v), want (2, nil)", n, err)
	}
}
