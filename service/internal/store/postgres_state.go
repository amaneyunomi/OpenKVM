package store

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/netip"
	"strings"
	"time"

	"openkvm/internal/domain"
)

// Row types mirror init.sql. Embedded domain fields retain the same JSON names
// used by the jsonb spec, port and migration columns.
type userRow struct {
	domain.User
	Salt               string `json:"password_salt"`
	Hash               string `json:"password_hash"`
	ConfigPasswordHash string `json:"config_password_hash"`
}
type sessionRow struct {
	Digest  string    `json:"token_digest"`
	User    string    `json:"user_id"`
	Expires time.Time `json:"expires_at"`
}
type projectRow struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	domain.Quota
}
type memberRow struct {
	Project string `json:"project_id"`
	User    string `json:"user_id"`
}
type resourceRow struct {
	domain.Resource
	Public  string   `json:"public_ipv4,omitempty"`
	Server  string   `json:"bound_server_id,omitempty"`
	Network string   `json:"bound_network_id,omitempty"`
	Pending []string `json:"pending_security_group_ids"`
}
type poolRow struct {
	Singleton bool         `json:"singleton"`
	Prefix    netip.Prefix `json:"prefix"`
	Gateway   netip.Prefix `json:"gateway"`
	Physnet   string       `json:"physnet"`
	Chassis   []string     `json:"chassis"`
	Reserve   uint32       `json:"router_uplink_reserve"`
}

func readRows[T any](tx *sql.Tx, query string, add func(T)) error {
	rows, err := tx.Query(query)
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
		add(v)
	}
	return rows.Err()
}

func readPostgresState(tx *sql.Tx) (domain.State, error) {
	s := domain.NewState()
	clear(s.Nodes)
	reads := []func() error{
		func() error {
			return readRows(tx, "SELECT to_jsonb(n) FROM openkvm.nodes n", func(n domain.Node) { s.Nodes[n.ID] = n })
		},
		func() error {
			return readRows(tx, "SELECT to_jsonb(u) FROM openkvm.users u", func(u userRow) {
				s.Users[u.ID] = domain.Account{User: u.User, Salt: u.Salt, Hash: u.Hash, ConfigPasswordHash: u.ConfigPasswordHash}
			})
		},
		func() error {
			return readRows(tx, "SELECT to_jsonb(t) FROM openkvm.sessions t", func(t sessionRow) { s.Sessions[t.Digest] = domain.Session{UserID: t.User, Expires: t.Expires.UTC()} })
		},
		func() error {
			return readRows(tx, "SELECT to_jsonb(p) FROM openkvm.projects p", func(p projectRow) {
				s.Projects[p.ID] = domain.Project{ID: p.ID, Name: p.Name, Quota: p.Quota, Members: make(map[string]bool)}
			})
		},
		func() error {
			return readRows(tx, "SELECT to_jsonb(m) FROM openkvm.project_members m", func(m memberRow) { s.Projects[m.Project].Members[m.User] = true })
		},
		func() error {
			return readRows(tx, `SELECT to_jsonb(r) || jsonb_build_object('public_ipv4',host(public_ipv4)) FROM openkvm.resources r`, func(row resourceRow) {
				r := row.Resource
				r.Created = r.Created.UTC()
				r.PendingSecurityGroupIDs = row.Pending
				if r.Kind == domain.KindFloatingIP {
					r.FloatingIP = &domain.FloatingIP{Address: row.Public, ServerID: row.Server, NetworkID: row.Network}
				} else {
					r.UplinkIPv4 = row.Public
				}
				s.Resources[r.ID] = r
			})
		},
		func() error {
			return readRows(tx, `SELECT to_jsonb(p) || jsonb_build_object('gateway',gateway::text) FROM openkvm.floating_pool p`, func(p poolRow) {
				s.FloatingPool = &domain.FloatingPool{Prefix: p.Prefix, Gateway: p.Gateway, Physnet: p.Physnet, Chassis: strings.Join(p.Chassis, ","), RouterUplinkReserve: p.Reserve}
			})
		},
	}
	for _, read := range reads {
		if err := read(); err != nil {
			return s, err
		}
	}
	return s, nil
}

// Keep encoded originals independent of mutable callback maps and slices.
// Send only inserted, changed and deleted rows to PostgreSQL.
type rowSet map[string]map[string]json.RawMessage

func stateRows(s *domain.State) (rowSet, error) {
	rows := rowSet{}
	var err error
	add := func(table, key string, value any) {
		if err != nil {
			return
		}
		if rows[table] == nil {
			rows[table] = make(map[string]json.RawMessage)
		}
		rows[table][key], err = json.Marshal(value)
	}
	for k, n := range s.Nodes {
		if k != n.ID {
			return nil, fmt.Errorf("node key %q differs from its record ID", k)
		}
		add("nodes", k, n)
	}
	for k, u := range s.Users {
		if k != u.ID {
			return nil, fmt.Errorf("user key %q differs from its record ID", k)
		}
		add("users", k, userRow{u.User, u.Salt, u.Hash, u.ConfigPasswordHash})
	}
	for k, t := range s.Sessions {
		add("sessions", k, sessionRow{k, t.UserID, t.Expires})
	}
	for k, p := range s.Projects {
		if k != p.ID {
			return nil, fmt.Errorf("project key %q differs from its record ID", k)
		}
		add("projects", k, projectRow{p.ID, p.Name, p.Quota})
		for uid, member := range p.Members {
			if member {
				add("project_members", k+"/"+uid, memberRow{k, uid})
			}
		}
	}
	for k, r := range s.Resources {
		if k != r.ID {
			return nil, fmt.Errorf("resource key %q differs from its record ID", k)
		}
		row := resourceRow{Resource: r, Public: r.UplinkIPv4, Pending: r.PendingSecurityGroupIDs}
		if f := r.FloatingIP; f != nil {
			row.Public, row.Server, row.Network = f.Address, f.ServerID, f.NetworkID
		}
		add("resources", k, row)
	}
	if p := s.FloatingPool; p != nil {
		add("floating_pool", "pool", poolRow{true, p.Prefix, p.Gateway, p.Physnet, strings.Split(p.Chassis, ","), max(1, p.RouterUplinkReserve)})
	}
	return rows, err
}

// Identifiers here are fixed by the schema. Data is passed as a parameter.
type relation struct{ name, keys, fields string }

var stateRelations = []relation{
	{"nodes", "id", "name uri host_uuid enabled"},
	{"users", "id", "name admin disabled password_salt password_hash config_password_hash"},
	{"projects", "id", "name servers vcpus memory_mib disk_gib networks images volumes floating_ips"},
	{"sessions", "token_digest", "user_id expires_at"},
	{"project_members", "project_id user_id", ""},
	{"resources", "id", "project_id kind name spec status operation error created_at node_id network_nodes port migration pending_security_group_ids source_server_id change_volume_id cidr sha256 public_ipv4 bound_server_id bound_network_id"},
	{"floating_pool", "singleton", "prefix gateway physnet chassis router_uplink_reserve"},
}

func (r relation) apply(tx *sql.Tx, deleting bool, before, after map[string]json.RawMessage) error {
	var delta []json.RawMessage
	if deleting {
		for k, b := range before {
			if _, ok := after[k]; !ok {
				delta = append(delta, b)
			}
		}
	} else {
		for k, b := range after {
			if !bytes.Equal(before[k], b) {
				delta = append(delta, b)
			}
		}
	}
	if len(delta) == 0 {
		return nil
	}
	table := "openkvm." + r.name
	source := "jsonb_populate_recordset(NULL::" + table + ", $1)"
	keys := strings.Fields(r.keys)
	var query string
	if deleting {
		var where []string
		for _, key := range keys {
			where = append(where, "t."+key+"=d."+key)
		}
		query = "DELETE FROM " + table + " t USING " + source + " d WHERE " + strings.Join(where, " AND ")
	} else {
		columns := strings.Join(strings.Fields(r.keys+" "+r.fields), ",")
		query = "INSERT INTO " + table + " (" + columns + ") SELECT " + columns + " FROM " + source + " ON CONFLICT (" + strings.Join(keys, ",") + ") "
		var updates []string
		for _, f := range strings.Fields(r.fields) {
			updates = append(updates, f+"=EXCLUDED."+f)
		}
		if len(updates) > 0 {
			query += "DO UPDATE SET " + strings.Join(updates, ",")
		} else {
			query += "DO NOTHING"
		}
	}
	b, err := json.Marshal(delta)
	if err != nil {
		return err
	}
	if _, err = tx.Exec(query, string(b)); err != nil {
		return fmt.Errorf("write %s: %w", table, err)
	}
	return nil
}

func persistState(tx *sql.Tx, before rowSet, s *domain.State) error {
	after, err := stateRows(s)
	if err != nil {
		return err
	}
	for i := len(stateRelations) - 1; i >= 0; i-- {
		r := stateRelations[i]
		if err := r.apply(tx, true, before[r.name], after[r.name]); err != nil {
			return err
		}
	}
	for _, r := range stateRelations {
		if err := r.apply(tx, false, before[r.name], after[r.name]); err != nil {
			return err
		}
	}
	return nil
}
