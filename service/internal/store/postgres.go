package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sync"
	"time"

	_ "github.com/lib/pq"
	bolt "go.etcd.io/bbolt"
)

// Keep the controller lock and all transactions on the same physical session.
// Losing the session invalidates this store, including any future writes.
type postgres struct {
	db       *sql.DB
	conn     *sql.Conn
	mu       sync.Mutex
	failed   chan struct{}
	failOnce sync.Once
}

func OpenPostgres(dsn string) (*Store, error) {
	if dsn == "" {
		return nil, errors.New("missing PostgreSQL connection string")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		return nil, errors.New("invalid PostgreSQL connection configuration")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	conn, err := db.Conn(ctx)
	if err != nil {
		db.Close()
		return nil, errors.New("could not connect to PostgreSQL; check address, database, credentials and TLS")
	}
	p := &postgres{db: db, conn: conn, failed: make(chan struct{})}
	ok := false
	defer func() {
		if !ok {
			p.close()
		}
	}()
	var locked bool
	if err := conn.QueryRowContext(ctx, "SELECT pg_try_advisory_lock(1869636971, 2)").Scan(&locked); err != nil {
		return nil, err
	}
	if !locked {
		return nil, errors.New("another OpenKVM controller or migration holds the database lock")
	}
	var version, schema int
	if err := conn.QueryRowContext(ctx, "SELECT current_setting('server_version_num')::int, COALESCE(max(version),0) FROM openkvm.schema_versions").Scan(&version, &schema); err != nil {
		return nil, fmt.Errorf("check PostgreSQL schema (run init.sql first): %w", err)
	}
	if version/10000 != 18 || schema != 3 {
		return nil, fmt.Errorf("expected PostgreSQL 18 and schema 3 (apply init.sql); found %d/%d", version, schema)
	}
	if _, err := conn.ExecContext(ctx, "SET search_path TO pg_catalog, openkvm"); err != nil {
		return nil, err
	}
	if _, err := conn.ExecContext(ctx, "SET TIME ZONE 'UTC'"); err != nil {
		return nil, err
	}
	ok = true
	return &Store{pg: p, webhookWake: make(chan struct{}, 1)}, nil
}

// SessionFailed is signalled when the pinned controller session cannot start
// another transaction. The daemon then stops its workers before restarting.
func (s *Store) SessionFailed() <-chan struct{} {
	if s.pg == nil {
		return nil
	}
	return s.pg.failed
}

func (p *postgres) close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return errors.Join(p.conn.Close(), p.db.Close())
}

type recordTx struct {
	*bolt.Tx
	sql         *sql.Tx
	afterCommit []func()
}

func (t *recordTx) onCommit(fn func()) {
	if t.sql == nil {
		t.Tx.OnCommit(fn)
		return
	}
	t.afterCommit = append(t.afterCommit, fn)
}

func (s *Store) transaction(write bool, fn func(*recordTx) error) error {
	if s.pg == nil {
		run := s.db.View
		if write {
			run = s.db.Update
		}
		return run(func(tx *bolt.Tx) error { return fn(&recordTx{Tx: tx}) })
	}
	p := s.pg
	p.mu.Lock()
	defer p.mu.Unlock()
	tx, err := p.conn.BeginTx(context.Background(), &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: !write})
	if err != nil {
		p.failOnce.Do(func() { close(p.failed) })
		return err
	}
	defer tx.Rollback()
	rt := &recordTx{sql: tx}
	if err := fn(rt); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	for _, f := range rt.afterCommit {
		f()
	}
	return nil
}
