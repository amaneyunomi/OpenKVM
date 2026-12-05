package store

import (
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"openkvm/internal/domain"
)

// Receivers may compare a retried payload byte-for-byte across a bbolt import.
const eventSelect = `SELECT to_jsonb(e) || jsonb_build_object('observed_at',
 to_char(e.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US') ||
 lpad(e.observed_ns::text,3,'0') || 'Z') FROM openkvm.gateway_events e`
const deliverySelect = `SELECT to_jsonb(d) || jsonb_build_object('event_type', e.type, 'attempts',
	COALESCE((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.attempt_no)
	FROM openkvm.webhook_attempts a WHERE a.event_id=d.event_id), '[]'::jsonb))
	FROM openkvm.webhook_deliveries d JOIN openkvm.gateway_events e ON e.id=d.event_id`

func pgGetRecord(tx *sql.Tx, bucket, key string, dst any) error {
	var row *sql.Row
	switch bucket {
	case probeBucket:
		fields := strings.Split(key, "\x00")
		if len(fields) != 4 {
			return errors.New("invalid probe key")
		}
		row = tx.QueryRow("SELECT sample FROM openkvm.gateway_probes WHERE (physnet,upstream,chassis,interface_name)=($1,$2,$3,$4)", fields[0], fields[1], fields[2], fields[3])
	case ownerBucket:
		if physnet, ok := strings.CutPrefix(key, "watch/"); ok {
			row = tx.QueryRow("SELECT to_jsonb(observer_session) FROM openkvm.gateway_watches WHERE physnet=$1", physnet)
		} else {
			row = tx.QueryRow("SELECT record FROM openkvm.gateway_owners WHERE network_id=$1", key)
		}
	case webhookBucket:
		row = tx.QueryRow("SELECT jsonb_build_object('id',endpoint_id,'url',url) FROM openkvm.gateway_webhook WHERE singleton")
	case eventBucket, deliveryBucket:
		if len(key) != 8 {
			return errors.New("invalid event key")
		}
		id := binary.BigEndian.Uint64([]byte(key))
		if id > math.MaxInt64 {
			return nil
		}
		query := eventSelect + " WHERE e.id=$1"
		if bucket == deliveryBucket {
			query = deliverySelect + " WHERE d.event_id=$1"
		}
		row = tx.QueryRow(query, id)
	default:
		return fmt.Errorf("unknown gateway record %q", bucket)
	}
	var b []byte
	if err := row.Scan(&b); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		return err
	}
	return json.Unmarshal(b, dst)
}

func pgPutRecord(tx *sql.Tx, bucket string, key []byte, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	switch bucket {
	case probeBucket:
		fields := strings.Split(string(key), "\x00")
		if len(fields) != 4 {
			return errors.New("invalid probe key")
		}
		_, err = tx.Exec(`INSERT INTO openkvm.gateway_probes (physnet,upstream,chassis,interface_name,sample) VALUES ($1,$2,$3,$4,$5)
			ON CONFLICT (physnet,upstream,chassis,interface_name) DO UPDATE SET sample=EXCLUDED.sample`, fields[0], fields[1], fields[2], fields[3], string(data))
	case ownerBucket:
		if physnet, ok := strings.CutPrefix(string(key), "watch/"); ok {
			_, err = tx.Exec(`INSERT INTO openkvm.gateway_watches (physnet,observer_session) VALUES ($1,$2)
				ON CONFLICT (physnet) DO UPDATE SET observer_session=EXCLUDED.observer_session`, physnet, value)
		} else {
			_, err = tx.Exec(`INSERT INTO openkvm.gateway_owners (network_id,record) VALUES ($1,$2)
				ON CONFLICT (network_id) DO UPDATE SET record=EXCLUDED.record`, string(key), string(data))
		}
	case webhookBucket:
		cfg := value.(domain.GatewayWebhook)
		if cfg.URL == "" {
			_, err = tx.Exec("DELETE FROM openkvm.gateway_webhook WHERE singleton")
		} else {
			_, err = tx.Exec(`INSERT INTO openkvm.gateway_webhook (endpoint_id,url) VALUES ($1,$2)
				ON CONFLICT (singleton) DO UPDATE SET endpoint_id=EXCLUDED.endpoint_id,url=EXCLUDED.url`, cfg.ID, cfg.URL)
		}
	default:
		return fmt.Errorf("unknown gateway record %q", bucket)
	}
	return err
}

func pgInsertEvent(tx *sql.Tx, e domain.GatewayEvent) (uint64, error) {
	columns := "observed_at,type,severity,reason,physnet,chassis,project_id,network_id,from_chassis,to_chassis"
	if e.ID != 0 {
		columns = "id," + columns
	}
	ns := e.At.Nanosecond() % 1000
	e.At = e.At.UTC().Truncate(time.Microsecond)
	b, err := json.Marshal(e)
	if err != nil {
		return 0, err
	}
	var id uint64
	err = tx.QueryRow("INSERT INTO openkvm.gateway_events ("+columns+",observed_ns) SELECT "+columns+",$2 FROM jsonb_populate_record(NULL::openkvm.gateway_events,$1) RETURNING id", string(b), ns).Scan(&id)
	return id, err
}

func pgSaveDelivery(tx *sql.Tx, d domain.WebhookDelivery, due time.Time) error {
	var lease *time.Time
	if d.State == "sending" {
		lease = &due
	}
	_, err := tx.Exec(`INSERT INTO openkvm.webhook_deliveries
		(event_id, endpoint_id, destination_origin, state, created_at, next_attempt_at, lease_expires_at)
		VALUES ($1,$2,$3,$4,$5,$6,$7)
		ON CONFLICT (event_id) DO UPDATE SET state=EXCLUDED.state,
		next_attempt_at=EXCLUDED.next_attempt_at, lease_expires_at=EXCLUDED.lease_expires_at`,
		d.EventID, d.EndpointID, d.DestinationOrigin, d.State, d.CreatedAt, d.NextAttemptAt, lease)
	if err != nil {
		return err
	}
	for i, a := range d.Attempts {
		_, err = tx.Exec(`INSERT INTO openkvm.webhook_attempts
			(event_id,attempt_no,started_at,finished_at,result,http_status) VALUES ($1,$2,$3,$4,$5,NULLIF($6::int,0))
			ON CONFLICT (event_id,attempt_no) DO UPDATE SET finished_at=EXCLUDED.finished_at,result=EXCLUDED.result,http_status=EXCLUDED.http_status
			WHERE (webhook_attempts.finished_at,webhook_attempts.result,webhook_attempts.http_status)
			IS DISTINCT FROM (EXCLUDED.finished_at,EXCLUDED.result,EXCLUDED.http_status)`, d.EventID, i+1, a.StartedAt, a.FinishedAt, a.Result, a.HTTPStatus)
		if err != nil {
			return err
		}
	}
	return nil
}

func firstDue(tx *recordTx) (uint64, time.Time, error) {
	if tx.sql == nil {
		if b := tx.Bucket([]byte(dueBucket)); b != nil {
			k, _ := b.Cursor().First()
			if k != nil {
				if len(k) != 16 {
					return 0, time.Time{}, errors.New("invalid webhook deadline")
				}
				return binary.BigEndian.Uint64(k[8:]), time.Unix(0, int64(binary.BigEndian.Uint64(k))).UTC(), nil
			}
		}
		return 0, time.Time{}, nil
	}
	var id uint64
	var at time.Time
	err := tx.sql.QueryRow(`SELECT event_id,due FROM (
		(SELECT event_id,next_attempt_at AS due FROM openkvm.webhook_deliveries WHERE state IN ('pending','retrying') ORDER BY next_attempt_at,event_id LIMIT 1)
		UNION ALL
		(SELECT event_id,lease_expires_at AS due FROM openkvm.webhook_deliveries WHERE state='sending' ORDER BY lease_expires_at,event_id LIMIT 1)
	) q ORDER BY due,event_id LIMIT 1`).Scan(&id, &at)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return id, at, err
}

func removeDue(tx *recordTx, at time.Time, id uint64) error {
	// PostgreSQL indexes the deadline columns updated by pgSaveDelivery.
	if tx.sql != nil {
		return nil
	}
	return tx.Bucket([]byte(dueBucket)).Delete(dueKey(at, id))
}

func pgPage[T any](s *Store, bucket string, before uint64, limit int) ([]T, error) {
	items := []T{}
	if limit <= 0 {
		return items, nil
	}
	err := s.transaction(false, func(tx *recordTx) error {
		query, id := eventSelect, "e.id"
		if bucket == deliveryBucket {
			query, id = deliverySelect, "d.event_id"
		}

		args := []any{limit}
		if before > 0 && before <= math.MaxInt64 {
			query += " WHERE " + id + "<$2"
			args = append(args, before)
		}
		query += " ORDER BY " + id + " DESC LIMIT $1"
		rows, err := tx.sql.Query(query, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var b []byte
			var v T
			if err := rows.Scan(&b); err != nil {
				return err
			}
			if err := json.Unmarshal(b, &v); err != nil {
				return err
			}
			items = append(items, v)
		}
		return rows.Err()
	})
	return items, err
}
