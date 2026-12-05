// Package testpostgres creates isolated PostgreSQL 18 databases for integration tests.
package testpostgres

import (
	"database/sql"
	"net/url"
	"os"
	"testing"

	"github.com/lib/pq"
	"openkvm/internal/domain"
)

// Database creates and initializes a new database for one test. The supplied
// URL is only used for database administration. Its schema is never modified.
func Database(t *testing.T) string {
	t.Helper()
	adminURL := os.Getenv("OPENKVM_TEST_POSTGRES_URL")
	if adminURL == "" {
		t.Skip("set OPENKVM_TEST_POSTGRES_URL to run PostgreSQL 18 integration tests")
	}
	u, err := url.Parse(adminURL)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") {
		t.Fatal("OPENKVM_TEST_POSTGRES_URL must be a postgres URL")
	}
	admin, err := sql.Open("postgres", adminURL)
	if err != nil {
		t.Fatal("invalid PostgreSQL test connection configuration")
	}
	t.Cleanup(func() { admin.Close() })
	name := "openkvm_test_" + domain.NewID()
	identifier := pq.QuoteIdentifier(name)
	if _, err := admin.Exec("CREATE DATABASE " + identifier + " TEMPLATE template0"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec("DROP DATABASE " + identifier + " WITH (FORCE)"); err != nil {
			t.Error(err)
		}
	})
	u.Path = "/" + name
	u.RawPath = ""
	q := u.Query()
	q.Del("dbname")
	u.RawQuery = q.Encode()
	dsn := u.String()
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var actual string
	if err = db.QueryRow("SELECT current_database()").Scan(&actual); err != nil || actual != name {
		t.Fatal("could not verify isolated test database", err)
	}
	script, err := os.ReadFile("../../init.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(string(script)); err != nil {
		t.Fatal(err)
	}
	var version string
	if err = db.QueryRow("SHOW server_version").Scan(&version); err != nil {
		t.Fatal(err)
	}
	t.Logf("Initialized PostgreSQL %s", version)
	return dsn
}
