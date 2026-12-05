package store

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"time"

	bolt "go.etcd.io/bbolt"
	"openkvm/internal/domain"
)

const (
	probeBucket = "gateway-probes"
	ownerBucket = "gateway-owners"
	eventBucket = "gateway-events"
)

func getGatewayRecord(tx *recordTx, bucket, key string, dst any) error {
	if tx.sql != nil {
		return pgGetRecord(tx.sql, bucket, key, dst)
	}
	if b := tx.Bucket([]byte(bucket)); b != nil {
		if data := b.Get([]byte(key)); data != nil {
			return json.Unmarshal(data, dst)
		}
	}
	return nil
}

func putGatewayRecord(tx *recordTx, bucket string, key []byte, value any) error {
	if tx.sql != nil {
		return pgPutRecord(tx.sql, bucket, key, value)
	}
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	b, err := tx.CreateBucketIfNotExists([]byte(bucket))
	if err != nil {
		return err
	}
	return b.Put(key, data)
}

func (s *Store) appendGatewayEvent(tx *recordTx, e domain.GatewayEvent) error {
	if tx.sql != nil {
		var err error
		e.ID, err = pgInsertEvent(tx.sql, e)
		if err != nil {
			return err
		}
		return s.enqueueWebhook(tx, e)
	}
	b, err := tx.CreateBucketIfNotExists([]byte(eventBucket))
	if err != nil {
		return err
	}
	e.ID, err = b.NextSequence()
	if err != nil {
		return err
	}
	if err := putGatewayRecord(tx, eventBucket, binary.BigEndian.AppendUint64(nil, e.ID), e); err != nil {
		return err
	}
	return s.enqueueWebhook(tx, e)
}

func probeKey(g domain.GatewayStatus) string {
	return g.Physnet + "\x00" + g.Upstream + "\x00" + g.Chassis + "\x00" + g.Interface
}

// Leave a durable boundary around observation gaps even if the binding has
// the same owner on reconnect. Multiple failed connection attempts share it.
func (s *Store) RecordGatewayWatch(physnet, session, reason string) error {
	return s.transaction(true, func(tx *recordTx) error {
		key := "watch/" + physnet
		var previous string
		if err := getGatewayRecord(tx, ownerBucket, key, &previous); err != nil {
			return err
		}
		value := session
		e := domain.GatewayEvent{Physnet: physnet, At: time.Now().UTC(), Type: "observer_connected", Severity: "info", Reason: reason}
		if session == "" {
			value = "disconnected"
			e.Type = "observer_disconnected"
			if reason != "controller_stopped" {
				e.Severity = "warning"
			}
		}
		if previous == value {
			return nil
		}
		if err := s.appendGatewayEvent(tx, e); err != nil {
			return err
		}
		return putGatewayRecord(tx, ownerBucket, []byte(key), value)
	})
}

// Commit the alarm edge and its durable latch together. A restart or retry
// during an ongoing failure must not raise a second alarm.
func (s *Store) RecordGatewaySamples(samples []domain.GatewayStatus) error {
	return s.transaction(true, func(tx *recordTx) error {
		for _, g := range samples {
			var old domain.GatewayStatus
			key := probeKey(g)
			if err := getGatewayRecord(tx, probeBucket, key, &old); err != nil {
				return err
			}
			if g.CheckedAt == nil {
				return errors.New("gateway probe timestamp missing")
			}
			confirmedReason := g.FaultReason
			g.FaultSince, g.FaultReason, g.RecoveredAt = old.FaultSince, old.FaultReason, old.RecoveredAt
			if g.Health == "unknown" && old.Health != "" {
				g.Health = old.Health
			}
			e := domain.GatewayEvent{At: *g.CheckedAt, Chassis: g.Chassis, Physnet: g.Physnet}
			switch {
			case g.Health == "fault" && old.FaultSince == nil:
				g.FaultSince, g.FaultReason, g.RecoveredAt = g.CheckedAt, confirmedReason, nil
				e.Type, e.Severity, e.Reason = "gateway_fault", "warning", confirmedReason
			case g.Health == "healthy" && old.FaultSince != nil:
				g.FaultSince, g.FaultReason, g.RecoveredAt = nil, "", g.CheckedAt
				e.Type, e.Severity, e.Reason = "gateway_recovered", "info", "uplink_reachable"
			}
			if e.Type != "" {
				if err := s.appendGatewayEvent(tx, e); err != nil {
					return err
				}
			}
			if err := putGatewayRecord(tx, probeBucket, []byte(key), g); err != nil {
				return err
			}
		}
		return nil
	})
}

type ownerRecord struct {
	Owner        domain.GatewayOwner
	Session      string
	Last         string // survives a temporary unbound interval
	LastSession  string
	LastAssigned time.Time
}

func (s *Store) RecordGatewayOwners(session string, changes map[string]domain.GatewayBindingChange, at time.Time, config []domain.GatewayStatus) error {
	var logged []domain.GatewayEvent
	err := s.transaction(true, func(tx *recordTx) error {
		st, err := readState(tx)
		if err != nil {
			return err
		}
		for network, change := range changes {
			if change.Removed {
				if tx.sql != nil {
					if _, err := tx.sql.Exec("DELETE FROM openkvm.gateway_owners WHERE network_id=$1", network); err != nil {
						return err
					}
				} else if b := tx.Bucket([]byte(ownerBucket)); b != nil {
					if err := b.Delete([]byte(network)); err != nil {
						return err
					}
				}
				continue
			}
			n := st.Resources[network]
			if n.Kind != domain.KindNetwork || n.UplinkIPv4 == "" || len(config) == 0 {
				continue
			}
			active := change.Chassis
			var rec ownerRecord
			if err := getGatewayRecord(tx, ownerBucket, network, &rec); err != nil {
				return err
			}
			if active != "" && rec.Last != "" && rec.Last != active {
				e := domain.GatewayEvent{At: at, Type: "gateway_changed", Severity: "info", Reason: "ovn_binding_changed", Physnet: config[0].Physnet, NetworkID: network, ProjectID: n.ProjectID, From: rec.Last, To: active}
				if err := classifyHandover(tx, config, rec, session, &e); err != nil {
					return err
				}
				if err := s.appendGatewayEvent(tx, e); err != nil {
					return err
				}
				logged = append(logged, e)
			}
			rec.Session = session
			rec.Owner = domain.GatewayOwner{NetworkID: network, ProjectID: n.ProjectID, State: "unbound", ObservedAt: &at}
			if active != "" {
				if rec.Last != active {
					rec.LastAssigned = at
				}
				rec.Last = active
				rec.LastSession = session
				rec.Owner.Active = active
				rec.Owner.State = "active"
			}
			if err := putGatewayRecord(tx, ownerBucket, []byte(network), rec); err != nil {
				return err
			}
		}
		return nil
	})
	if err == nil {
		for _, e := range logged {
			level := slog.Info
			if e.Severity == "warning" {
				level = slog.Warn
			}
			level("external gateway owner changed", "event", e.Type, "network_id", e.NetworkID, "from", e.From, "to", e.To, "reason", e.Reason, "observed_at", e.At)
		}
	}
	return err
}

func classifyHandover(tx *recordTx, config []domain.GatewayStatus, rec ownerRecord, session string, e *domain.GatewayEvent) error {
	rank := func(name string) int {
		return slices.IndexFunc(config, func(g domain.GatewayStatus) bool { return g.Chassis == name })
	}
	from, to := rank(e.From), rank(e.To)
	if from >= 0 && to >= 0 {
		source := from
		if from < to {
			e.Type, e.Severity = "failover", "warning"
		} else {
			source = to
			e.Type, e.Reason = "failback", "higher_priority_chassis_selected"
		}
		var g domain.GatewayStatus
		if err := getGatewayRecord(tx, probeBucket, probeKey(config[source]), &g); err != nil {
			return err
		}
		if g.CheckedAt != nil && e.At.Sub(*g.CheckedAt) < domain.GatewayProbeFreshness {
			if e.Type == "failover" && g.FaultSince != nil && !g.FaultSince.After(e.At) {
				e.Reason = g.FaultReason
			}
			if e.Type == "failback" && g.RecoveredAt != nil && !g.RecoveredAt.Before(rec.LastAssigned) && !g.RecoveredAt.After(e.At) {
				e.Reason = "uplink_recovered"
			}
		}
	}
	if rec.LastSession != session {
		e.Reason = "observation_gap"
	}
	return nil
}

// Fill caller-owned views scoped to the current configuration and resources.
func (s *Store) GatewaySnapshot(config []domain.GatewayStatus, owners []domain.GatewayOwner, session string) error {
	return s.transaction(false, func(tx *recordTx) error {
		for i, g := range config {
			var saved domain.GatewayStatus
			if err := getGatewayRecord(tx, probeBucket, probeKey(g), &saved); err != nil {
				return err
			}
			if saved.CheckedAt != nil {
				saved.Priority = g.Priority
				saved.Stale = time.Since(*saved.CheckedAt) > domain.GatewayProbeFreshness
				config[i] = saved
			}
		}
		for i, n := range owners {
			var rec ownerRecord
			if err := getGatewayRecord(tx, ownerBucket, n.NetworkID, &rec); err != nil {
				return err
			}
			if session != "" && rec.Session == session {
				owners[i] = rec.Owner
			}
		}
		return nil
	})
}

func (s *Store) GatewayEvents(before uint64, limit int) ([]domain.GatewayEvent, error) {
	if s.pg != nil {
		return pgPage[domain.GatewayEvent](s, eventBucket, before, limit)
	}
	return newestRecords[domain.GatewayEvent](s.db, eventBucket, before, limit)
}

func newestRecords[T any](db *bolt.DB, bucket string, before uint64, limit int) ([]T, error) {
	events := []T{}
	err := db.View(func(tx *bolt.Tx) error {
		b := tx.Bucket([]byte(bucket))
		if b == nil {
			return nil
		}
		c := b.Cursor()
		k, v := c.Last()
		if before != 0 {
			k, v = c.Seek(binary.BigEndian.AppendUint64(nil, before))
			if k == nil {
				k, v = c.Last()
			} else {
				k, v = c.Prev()
			}
		}
		for ; k != nil && len(events) < limit; k, v = c.Prev() {
			var e T
			if err := json.Unmarshal(v, &e); err != nil {
				return err
			}
			events = append(events, e)
		}
		return nil
	})
	return events, err
}
