package store

import (
	"bytes"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	bolt "go.etcd.io/bbolt"
	"openkvm/internal/domain"
	"openkvm/internal/testpostgres"
)

func TestPostgresOfflineMigration(t *testing.T) {
	dsn := testpostgres.Database(t)
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	admin, err := sql.Open("postgres", dsn)
	check(err)
	defer admin.Close()
	dir := t.TempDir()
	path := filepath.Join(dir, "openkvm.db")
	source, err := Open(dir)
	check(err)
	now := time.Now().UTC().Truncate(time.Microsecond)
	user := domain.Account{User: domain.User{ID: domain.NewID(), Name: "existing", Admin: true}, Salt: strings.Repeat("ab", 32), Hash: strings.Repeat("cd", 32)}
	token := strings.Repeat("ef", 32)
	p := domain.NewProject("default")
	p.Members[user.ID] = true
	net := domain.Resource{ID: domain.NewID(), Name: "tenant", ProjectID: p.ID, Kind: domain.KindNetwork, Phase: domain.PhaseReady, CIDR: "10.96.0.0/24", NetworkNodes: []string{}, UplinkIPv4: "192.0.2.16", Created: now}
	vm := domain.Resource{ID: domain.NewID(), Name: "vm", ProjectID: p.ID, Kind: domain.KindServer, Phase: domain.PhasePending, Operation: domain.OperationMigrate, NodeID: "local", Port: &domain.NetworkPort{IPv4: "10.96.0.10", MAC: "02:00:0a:60:00:0a", Chassis: "a"}, Spec: domain.Spec{NetworkID: net.ID}, Migration: &domain.Migration{ID: domain.NewID(), Mode: "live", Stage: "queued", SourceNodeID: "local", TargetNodeID: domain.NewID(), CreatedAt: now}, Created: now}
	fip := domain.Resource{ID: domain.NewID(), Name: "public", ProjectID: p.ID, Kind: domain.KindFloatingIP, Phase: domain.PhaseReady, FloatingIP: &domain.FloatingIP{Address: "192.0.2.17", ServerID: vm.ID, NetworkID: net.ID}, Created: now}
	// A completed image may still name a retired compute node.
	image := domain.Resource{ID: domain.NewID(), Name: "snapshot", ProjectID: p.ID, Kind: domain.KindImage, Phase: domain.PhaseReady, SourceServerID: vm.ID, NodeID: domain.NewID(), Created: now}
	pool, err := domain.ParseFloatingPool("192.0.2.16/28", "192.0.2.1/24", "public", "a,b")
	check(err)
	check(source.Update(func(st *domain.State) error {
		st.Users[user.ID] = user
		st.Sessions[token] = domain.Session{UserID: user.ID, Expires: now.Add(time.Hour)}
		st.Projects[p.ID] = p
		st.Nodes[vm.Migration.TargetNodeID] = domain.Node{ID: vm.Migration.TargetNodeID, Name: "target", URI: "qemu+ssh://target/system", Enabled: true}
		for _, r := range []domain.Resource{net, vm, fip, image} {
			st.Resources[r.ID] = r
		}
		st.FloatingPool = pool
		return nil
	}))
	_, err = source.SetGatewayWebhook("https://receiver.example/notify")
	check(err)
	eventTime := now.Add(987 * time.Nanosecond)
	probe := domain.GatewayStatus{Physnet: "public", Chassis: "a", Health: "fault", FaultReason: "link_down", CheckedAt: &eventTime}
	check(source.RecordGatewayWatch("public", "observer", "subscribed"))
	check(source.RecordGatewaySamples([]domain.GatewayStatus{probe}))
	check(source.RecordGatewayOwners("observer", map[string]domain.GatewayBindingChange{net.ID: {Chassis: "b"}}, now, []domain.GatewayStatus{probe}))
	claimTime := now.Add(time.Second)
	first, _, err := source.ClaimWebhook(claimTime)
	check(err)
	if first == nil {
		t.Fatal("missing source claim")
	}
	check(source.FinishWebhook(first, claimTime, 503, "http_error"))
	inflight, _, err := source.ClaimWebhook(claimTime.Add(time.Minute))
	check(err)
	if inflight == nil || inflight.Attempt != 2 {
		t.Fatal(inflight)
	}
	// Omitted floating IP quota is valid v1 data. Add a dangling deadline to
	// exercise rollback after inserting state, events, attempts and the lease.
	badKey := dueKey(now, 100)
	check(source.db.Update(func(tx *bolt.Tx) error {
		b := tx.Bucket([]byte(bucketName))
		raw := bytes.Replace(b.Get([]byte(stateKey)), []byte(`,"floating_ips":16`), nil, 1)
		if err := b.Put([]byte(stateKey), raw); err != nil {
			return err
		}
		return tx.Bucket([]byte(dueBucket)).Put(badKey, nil)
	}))
	check(source.Close())
	var seedID string
	check(admin.QueryRow("SELECT id FROM openkvm.projects").Scan(&seedID))
	if err := MigrateBolt(path, dsn); err == nil || !strings.Contains(err.Error(), "orphaned") {
		t.Fatal("expected late import failure", err)
	}
	var intact bool
	check(admin.QueryRow("SELECT EXISTS(SELECT FROM openkvm.projects WHERE id=$1) AND NOT EXISTS(SELECT FROM openkvm.gateway_events) AND NOT EXISTS(SELECT FROM openkvm.users)", seedID).Scan(&intact))
	if !intact {
		t.Fatal("partial destination commit")
	}
	raw, err := bolt.Open(path, 0600, nil)
	check(err)
	check(raw.Update(func(tx *bolt.Tx) error { return tx.Bucket([]byte(dueBucket)).Delete(badKey) }))
	check(raw.Close())
	before, err := os.ReadFile(path)
	check(err)
	check(MigrateBolt(path, dsn))
	if err := MigrateBolt(path, dsn); err == nil {
		t.Fatal("overwrote populated destination")
	}
	after, err := os.ReadFile(path)
	check(err)
	if !bytes.Equal(before, after) {
		t.Fatal("migration modified the bbolt source")
	}
	pg, err := OpenPostgres(dsn)
	check(err)
	defer pg.Close()
	if second, err := OpenPostgres(dsn); err == nil {
		second.Close()
		t.Fatal("second controller acquired database")
	}
	check(pg.View(func(st *domain.State) error {
		if st.Users[user.ID] != user || !st.Sessions[token].Expires.Equal(now.Add(time.Hour)) || st.Sessions[token].UserID != user.ID || !reflect.DeepEqual(st.Projects[p.ID], p) || !reflect.DeepEqual(st.FloatingPool, pool) {
			t.Fatal("identity, membership, quota or pool mismatch")
		}
		for _, r := range []domain.Resource{net, vm, fip, image} {
			if !reflect.DeepEqual(st.Resources[r.ID], r) {
				t.Fatalf("resource mismatch for %s: %+v", r.ID, st.Resources[r.ID])
			}
		}
		return nil
	}))
	var count int
	check(admin.QueryRow("SELECT count(*) FROM openkvm.resources WHERE bound_server_id=$1 AND host(public_ipv4)=$2", vm.ID, fip.FloatingIP.Address).Scan(&count))
	if count != 1 {
		t.Fatal("missing SQL floating IP binding")
	}
	_, err = admin.Exec("UPDATE openkvm.projects SET disk_gib=2048 WHERE id=$1", p.ID)
	check(err)
	abort := errors.New("abort")
	err = pg.Update(func(st *domain.State) error {
		if st.Projects[p.ID].Quota.DiskGiB != 2048 {
			t.Fatal("store did not read SQL change")
		}
		delete(st.Projects, p.ID)
		return abort
	})
	if !errors.Is(err, abort) {
		t.Fatal(err)
	}
	gates := []domain.GatewayStatus{probe}
	owners := []domain.GatewayOwner{{NetworkID: net.ID}}
	check(pg.GatewaySnapshot(gates, owners, "observer"))
	if gates[0].FaultSince == nil || owners[0].Active != "b" {
		t.Fatal("lost gateway latch or active owner")
	}
	check(pg.RecordGatewayWatch("public", "observer", "unchanged"))
	early, due, err := pg.ClaimWebhook(claimTime.Add(time.Minute))
	check(err)
	if early != nil || !due.Equal(claimTime.Add(time.Minute+webhookLease)) {
		t.Fatal(early, due)
	}
	job, _, err := pg.ClaimWebhook(due)
	check(err)
	if job == nil || job.Attempt != 3 || job.EventID != first.EventID || job.EndpointID != first.EndpointID || !bytes.Equal(job.Payload, first.Payload) {
		t.Fatal("lost claim identity or payload", job)
	}
	check(pg.FinishWebhook(job, due, 200, "delivered"))
	del, err := pg.WebhookDelivery(job.EventID)
	check(err)
	if len(del.Attempts) != 3 || del.Attempts[0].HTTPStatus != 503 || del.Attempts[1].Result != "unknown" || del.State != "delivered" {
		t.Fatal(del)
	}
	check(pg.RecordGatewayWatch("public", "", "controller_stopped"))
	events, err := pg.GatewayEvents(0, 1)
	check(err)
	if len(events) != 1 || events[0].ID != first.EventID+1 {
		t.Fatal(events)
	}
	// Check commit-time FK errors and a valid unbind + delete in one callback.
	if err := pg.Update(func(st *domain.State) error { delete(st.Resources, vm.ID); return nil }); err == nil {
		t.Fatal("accepted dangling floating IP binding")
	}
	check(pg.Update(func(st *domain.State) error {
		if _, ok := st.Resources[vm.ID]; !ok {
			t.Fatal("failed commit deleted server")
		}
		r := st.Resources[fip.ID]
		r.FloatingIP.ServerID, r.FloatingIP.NetworkID = "", ""
		st.Resources[r.ID] = r
		delete(st.Resources, vm.ID)
		return nil
	}))

}

// A driver reconnect would silently lose the advisory lock. A broken session
// must stop the original controller even after a replacement takes ownership.
func TestPostgresLostSession(t *testing.T) {
	dsn := testpostgres.Database(t)
	s, err := OpenPostgres(dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var pid int
	if err = s.pg.conn.QueryRowContext(t.Context(), "SELECT pg_backend_pid()").Scan(&pid); err != nil {
		t.Fatal(err)
	}
	admin, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	if _, err = admin.Exec("SELECT pg_terminate_backend($1,5000)", pid); err != nil {
		t.Fatal(err)
	}
	replacement, err := OpenPostgres(dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer replacement.Close()
	if err = s.Update(func(*domain.State) error { t.Fatal("lost session ran a write callback"); return nil }); err == nil {
		t.Fatal("old controller still owns the database")
	}
	select {
	case <-s.SessionFailed():
	default:
		t.Fatal("daemon was not notified of lost session")
	}
}
