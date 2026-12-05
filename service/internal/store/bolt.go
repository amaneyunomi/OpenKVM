package store

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"

	bolt "go.etcd.io/bbolt"

	"openkvm/internal/domain"
)

const (
	bucketName = "v1"
	stateKey   = "state"
)

type Store struct {
	db          *bolt.DB
	pg          *postgres
	webhookWake chan struct{}
}

func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0711); err != nil {
		return nil, fmt.Errorf("create data directory: %w", err)
	}
	db, err := bolt.Open(filepath.Join(dir, "openkvm.db"), 0600, &bolt.Options{Timeout: time.Second})
	if err != nil {
		return nil, fmt.Errorf("open metadata database: %w", err)
	}
	err = db.Update(func(tx *bolt.Tx) error {
		b, err := tx.CreateBucketIfNotExists([]byte(bucketName))
		if err != nil {
			return err
		}
		return upgradeFloatingIPQuotas(b)
	})
	if err != nil {
		db.Close()
		return nil, fmt.Errorf("initialize metadata bucket: %w", err)
	}
	return &Store{db: db, webhookWake: make(chan struct{}, 1)}, nil
}

// Upgrade the v1 record once. Distinguish omitted limits in older records
// from an administrator's explicit zero and grandfather existing addresses.
func upgradeFloatingIPQuotas(b *bolt.Bucket) error {
	raw := b.Get([]byte(stateKey))
	if raw == nil {
		return nil
	}
	upgraded, err := upgradedState(raw)
	if err != nil || upgraded == nil {
		return err
	}
	return b.Put([]byte(stateKey), upgraded)
}

func upgradedState(raw []byte) ([]byte, error) {
	var header struct {
		Projects map[string]struct {
			Quota struct {
				FloatingIPs *int `json:"floating_ips"`
			}
		}
	}
	if err := json.Unmarshal(raw, &header); err != nil {
		return nil, err
	}
	var legacy []string
	for id, p := range header.Projects {
		if p.Quota.FloatingIPs == nil {
			legacy = append(legacy, id)
		}
	}
	if len(legacy) == 0 {
		return nil, nil
	}
	state := domain.NewState()
	if err := json.Unmarshal(raw, &state); err != nil {
		return nil, err
	}
	allocated := make(map[string]int)
	for _, r := range state.Resources {
		if r.Kind == domain.KindFloatingIP {
			allocated[r.ProjectID]++
		}
	}
	for _, id := range legacy {
		p := state.Projects[id]
		p.Quota.FloatingIPs = max(domain.DefaultFloatingIPQuota, allocated[id])
		state.Projects[id] = p
	}
	return json.Marshal(&state)
}

func (s *Store) Close() error {
	if s.pg != nil {
		return s.pg.close()
	}
	return s.db.Close()
}

func readState(tx *recordTx) (domain.State, error) {
	if tx.sql != nil {
		return readPostgresState(tx.sql)
	}
	state := domain.NewState()
	if raw := tx.Bucket([]byte(bucketName)).Get([]byte(stateKey)); raw != nil {
		if err := json.Unmarshal(raw, &state); err != nil {
			return state, fmt.Errorf("decode metadata: %w", err)
		}
	}
	return state, nil
}

func (s *Store) View(fn func(*domain.State) error) error {
	return s.transaction(false, func(tx *recordTx) error {
		state, err := readState(tx)
		if err != nil {
			return err
		}
		return fn(&state)
	})
}

// Update commits all changes together if the callback succeeds.
func (s *Store) Update(fn func(*domain.State) error) error {
	return s.transaction(true, func(tx *recordTx) error {
		state, err := readState(tx)
		if err != nil {
			return err
		}
		var before rowSet
		if tx.sql != nil {
			before, err = stateRows(&state)
			if err != nil {
				return err
			}
		}
		if err := fn(&state); err != nil {
			return err
		}
		if tx.sql != nil {
			return persistState(tx.sql, before, &state)
		}
		raw, err := json.Marshal(&state)
		if err != nil {
			return fmt.Errorf("encode metadata: %w", err)
		}
		return tx.Bucket([]byte(bucketName)).Put([]byte(stateKey), raw)
	})
}
