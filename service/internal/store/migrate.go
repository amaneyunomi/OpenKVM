package store

import (
	"bytes"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"strings"
	"time"

	bolt "go.etcd.io/bbolt"
	"openkvm/internal/domain"
)

// MigrateBolt reads one offline v1 snapshot. Only the original SQL seeds may
// be present. All destination writes, including the identity restart, commit together.
func MigrateBolt(source, dsn string) error {
	info, err := os.Stat(source)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("source must be a bbolt file")
	}
	db, err := bolt.Open(source, 0600, &bolt.Options{ReadOnly: true, Timeout: time.Second})
	if err != nil {
		return fmt.Errorf("open source (stop the bbolt controller first): %w", err)
	}
	defer db.Close()
	dest, err := OpenPostgres(dsn)
	if err != nil {
		return err
	}
	defer dest.Close()
	return db.View(func(src *bolt.Tx) error {
		if err := src.ForEach(func(name []byte, _ *bolt.Bucket) error {
			switch string(name) {
			case bucketName, probeBucket, ownerBucket, eventBucket, webhookBucket, deliveryBucket, dueBucket:
				return nil
			}
			return fmt.Errorf("unrecognized source bucket %q", name)
		}); err != nil {
			return err
		}
		b := src.Bucket([]byte(bucketName))
		if b == nil || b.Get([]byte(stateKey)) == nil {
			return errors.New("source contains no OpenKVM v1 state")
		}
		if err := b.ForEach(func(k, v []byte) error {
			if string(k) != stateKey || v == nil {
				return fmt.Errorf("unrecognized v1 metadata key %q", k)
			}
			return nil
		}); err != nil {
			return err
		}
		raw := b.Get([]byte(stateKey))
		if len(bytes.TrimSpace(raw)) == 0 || bytes.TrimSpace(raw)[0] != '{' {
			return errors.New("invalid OpenKVM state record")
		}
		upgraded, err := upgradedState(raw)
		if err != nil {
			return err
		}
		if upgraded != nil {
			raw = upgraded
		}
		state := domain.NewState()
		if err := json.Unmarshal(raw, &state); err != nil {
			return err
		}
		return dest.transaction(true, func(dst *recordTx) error {
			if err := prepareMigration(dst.sql); err != nil {
				return err
			}
			if err := persistState(dst.sql, nil, &state); err != nil {
				return err
			}
			return migrateGatewayRecords(src, dst.sql)
		})
	})
}

func prepareMigration(tx *sql.Tx) error {
	tables := []string{"schema_versions", "nodes", "projects", "users", "sessions", "project_members", "resources", "floating_pool", "gateway_probes", "gateway_owners", "gateway_watches", "gateway_events", "gateway_webhook", "webhook_deliveries", "webhook_attempts"}
	if _, err := tx.Exec("LOCK TABLE openkvm." + strings.Join(tables, ",openkvm.") + " IN SHARE ROW EXCLUSIVE MODE"); err != nil {
		return err
	}
	for _, table := range tables[3:] {
		var used bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT FROM openkvm." + table + ")").Scan(&used); err != nil {
			return err
		}
		if used {
			return fmt.Errorf("destination contains data in %s; import requires a freshly initialized database", table)
		}
	}
	st, err := readPostgresState(tx)
	if err != nil {
		return err
	}
	seed := domain.NewState().Nodes[domain.LocalNode]
	if len(st.Nodes) != 1 || st.Nodes[seed.ID] != seed || len(st.Projects) != 1 {
		return errors.New("destination nodes or projects differ from init.sql seeds")
	}
	for _, p := range st.Projects {
		if p.Name != "default" || p.Quota != domain.NewProject("default").Quota {
			return errors.New("destination default project has been modified")
		}
	}
	if _, err := tx.Exec("DELETE FROM openkvm.projects"); err != nil {
		return err
	}
	_, err = tx.Exec("DELETE FROM openkvm.nodes")
	return err
}

func eachRecord(tx *bolt.Tx, name string, visit func([]byte, []byte) error) error {
	b := tx.Bucket([]byte(name))
	if b == nil {
		return nil
	}
	err := b.ForEach(visit)
	if err != nil {
		return fmt.Errorf("import %s: %w", name, err)
	}
	return nil
}

func migrateGatewayRecords(src *bolt.Tx, dst *sql.Tx) error {
	for _, bucket := range []string{probeBucket, ownerBucket, webhookBucket} {
		err := eachRecord(src, bucket, func(k, v []byte) error {
			switch {
			case bucket == webhookBucket:
				if string(k) != "endpoint" {
					return errors.New("unknown webhook configuration record")
				}
				var cfg domain.GatewayWebhook
				if err := json.Unmarshal(v, &cfg); err != nil {
					return err
				}
				return pgPutRecord(dst, bucket, k, cfg)
			case bucket == ownerBucket && strings.HasPrefix(string(k), "watch/"):
				var session string
				if err := json.Unmarshal(v, &session); err != nil {
					return err
				}
				return pgPutRecord(dst, bucket, k, session)
			default:
				return pgPutRecord(dst, bucket, k, json.RawMessage(v))
			}
		})
		if err != nil {
			return err
		}
	}
	var last uint64
	if err := eachRecord(src, eventBucket, func(k, v []byte) error {
		var e domain.GatewayEvent
		if err := json.Unmarshal(v, &e); err != nil {
			return err
		}
		if len(k) != 8 || e.ID == 0 || e.ID != binary.BigEndian.Uint64(k) {
			return errors.New("inconsistent gateway event ID")
		}
		last = e.ID
		_, err := pgInsertEvent(dst, e)
		return err
	}); err != nil {
		return err
	}

	// The bbolt deadline index includes both scheduled sends and in-flight leases.
	deadlines := map[uint64]time.Time{}
	if err := eachRecord(src, dueBucket, func(k, _ []byte) error {
		if len(k) != 16 {
			return errors.New("invalid webhook deadline")
		}
		id := binary.BigEndian.Uint64(k[8:])
		if _, exists := deadlines[id]; exists {
			return errors.New("duplicate webhook deadline")
		}
		deadlines[id] = time.Unix(0, int64(binary.BigEndian.Uint64(k))).UTC()
		return nil
	}); err != nil {
		return err
	}
	if err := eachRecord(src, deliveryBucket, func(k, v []byte) error {
		var d domain.WebhookDelivery
		if err := json.Unmarshal(v, &d); err != nil {
			return err
		}
		if len(k) != 8 || d.EventID == 0 || d.EventID != binary.BigEndian.Uint64(k) {
			return errors.New("inconsistent webhook delivery ID")
		}
		due, ok := deadlines[d.EventID]
		scheduled := d.State == "pending" || d.State == "retrying"
		if ok != (scheduled || d.State == "sending") || scheduled && (d.NextAttemptAt == nil || !due.Equal(*d.NextAttemptAt)) || d.State == "sending" && len(d.Attempts) == 0 {
			return fmt.Errorf("inconsistent deadline for event %d", d.EventID)
		}
		delete(deadlines, d.EventID)
		return pgSaveDelivery(dst, d, due)
	}); err != nil {
		return err
	}
	if len(deadlines) > 0 {
		return errors.New("orphaned webhook deadlines")
	}
	if b := src.Bucket([]byte(eventBucket)); b != nil {
		last = max(last, b.Sequence())
	}
	if last >= math.MaxInt64 {
		return errors.New("gateway event ID exceeds PostgreSQL sequence capacity")
	}
	_, err := dst.Exec(fmt.Sprintf("ALTER TABLE openkvm.gateway_events ALTER COLUMN id RESTART WITH %d", last+1))
	return err
}

// CountBoltResources returns the number of managed resources recorded in an
// offline bbolt metadata file so uninstall --purge can refuse non-empty stores.
func CountBoltResources(source string) (int, error) {
	info, err := os.Stat(source)
	if err != nil {
		return 0, err
	}
	if !info.Mode().IsRegular() {
		return 0, errors.New("source must be a bbolt file")
	}
	db, err := bolt.Open(source, 0600, &bolt.Options{ReadOnly: true, Timeout: time.Second})
	if err != nil {
		return 0, fmt.Errorf("open metadata database (stop openkvm first): %w", err)
	}
	defer db.Close()
	count := 0
	err = db.View(func(tx *bolt.Tx) error {
		b := tx.Bucket([]byte(bucketName))
		if b == nil {
			return nil
		}
		raw := b.Get([]byte(stateKey))
		if len(bytes.TrimSpace(raw)) == 0 {
			return nil
		}
		state := domain.NewState()
		if err := json.Unmarshal(raw, &state); err != nil {
			return fmt.Errorf("decode metadata: %w", err)
		}
		count = len(state.Resources)
		return nil
	})
	return count, err
}
