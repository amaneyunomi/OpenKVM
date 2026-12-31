package daemon

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestFirstRunConfig(t *testing.T) {
	t.Setenv("OPENKVM_ADMIN_USERNAME", "")
	t.Setenv("OPENKVM_ADMIN_PASSWORD", "")
	path := filepath.Join(t.TempDir(), "etc", "openkvm.json")
	const readers = 8
	results := make(chan error, readers)
	for range readers {
		go func() {
			_, err := loadConfig(path)
			results <- err
		}()
	}
	for range readers {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	settings, err := readConfigFile(path)
	if err != nil || settings.AdminUsername == nil || *settings.AdminUsername != "admin" ||
		settings.AdminPassword == nil || *settings.AdminPassword != "admin" {
		t.Fatal("generated file is missing the default credentials", err)
	}
	info, err := os.Stat(path)
	if err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0600) {
		t.Fatal("expected a private configuration file", err)
	}
	const custom = `{"admin_username":"operator","admin_password":"user-edited-password"}`
	if err := os.WriteFile(path, []byte(custom), 0600); err != nil {
		t.Fatal(err)
	}
	cfg, err := loadConfig(path)
	if err != nil || cfg.adminUsername != "operator" || cfg.adminPassword != "user-edited-password" {
		t.Fatal("edited configuration did not survive a subsequent startup", err)
	}
}

func TestFirstRunWithEnvironmentCredentials(t *testing.T) {
	t.Setenv("OPENKVM_ADMIN_USERNAME", "")
	t.Setenv("OPENKVM_ADMIN_PASSWORD", "environment-password")
	path := filepath.Join(t.TempDir(), "openkvm.json")
	cfg, err := loadConfig(path)
	if err != nil || cfg.manageAdmin || cfg.adminPassword != "environment-password" {
		t.Fatal("first run changed environment-only credential behavior", err)
	}
	file, err := readConfigFile(path)
	if err != nil || file.AdminUsername != nil || file.AdminPassword != nil {
		t.Fatal("generated config captured environment credentials", err)
	}
}

func TestOVNMultiFDConfiguration(t *testing.T) {
	for _, value := range []string{"", "true", "false", "invalid"} {
		t.Setenv("OPENKVM_OVN_MIGRATION_MULTIFD", value)
		cfg, err := loadConfig(writeConfig(t, `{}`))
		if (err != nil) != (value == "invalid") || cfg.ovnMultiFD != (value == "true") {
			t.Fatalf("value %q: enabled=%t err=%v", value, cfg.ovnMultiFD, err)
		}
	}
}

func TestUDPRecoveryConfiguration(t *testing.T) {
	for _, value := range []string{"", "true", "false", "invalid"} {
		t.Setenv("OPENKVM_OVN_UDP_RECOVERY", value)
		cfg, err := loadConfig(writeConfig(t, `{}`))
		if (err != nil) != (value == "invalid") || cfg.udpRecovery != (value == "true") {
			t.Fatalf("value %q: enabled=%t err=%v", value, cfg.udpRecovery, err)
		}
	}
}

func TestListenerConfiguration(t *testing.T) {
	for _, tc := range []struct {
		name, listen, cert, key string
		valid                   bool
	}{
		{"default", "", "", "", true},
		{"ipv6-loopback", "[::1]:8080", "", "", true},
		{"public-without-tls", "0.0.0.0:8080", "", "", false},
		{"incomplete-tls", "127.0.0.1:8080", "cert.pem", "", false},
		{"public-with-tls", ":8443", "cert.pem", "key.pem", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("OPENKVM_DATA_DIR", t.TempDir())
			t.Setenv("OPENKVM_LISTEN", tc.listen)
			t.Setenv("OPENKVM_TLS_CERT", tc.cert)
			t.Setenv("OPENKVM_TLS_KEY", tc.key)
			cfg, err := loadConfig(writeConfig(t, `{}`))
			if (err == nil) != tc.valid {
				t.Fatalf("unexpected configuration result: %v", err)
			}
			if tc.listen == "" && cfg.listen != "127.0.0.1:8080" {
				t.Fatalf("unexpected default %q", cfg.listen)
			}
		})
	}
}

func TestRouterUplinkReserveConfiguration(t *testing.T) {
	t.Setenv("OPENKVM_OVN_NB_DB", "unix:/nb")
	t.Setenv("OPENKVM_FLOATING_POOL", "198.51.100.96/28")
	t.Setenv("OPENKVM_EXTERNAL_GATEWAY", "198.51.100.1/24")
	t.Setenv("OPENKVM_EXTERNAL_PHYSNET", "public")
	t.Setenv("OPENKVM_GATEWAY_CHASSIS", "gateway")
	for value, want := range map[string]uint32{"": 1, "3": 3, "0": 0, "-1": 0} {
		t.Setenv("OPENKVM_ROUTER_UPLINK_RESERVE", value)
		cfg, err := loadConfig(writeConfig(t, `{}`))
		if want == 0 && err == nil || want > 0 && (err != nil || cfg.floatingPool.RouterUplinkReserve != want) {
			t.Fatalf("reserve %q: pool=%v err=%v", value, cfg.floatingPool, err)
		}
	}
}

func writeConfig(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "openkvm.json")
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestConfigFile(t *testing.T) {
	t.Setenv("OPENKVM_LISTEN", "127.0.0.1:7777")
	t.Setenv("OPENKVM_DATABASE_URL", "unused")
	t.Setenv("OPENKVM_OVN_MIGRATION_MULTIFD", "invalid")
	t.Setenv("OPENKVM_ROUTER_UPLINK_RESERVE", "invalid")
	path := writeConfig(t, `{
		"listen": ":8443", "tls_cert": "tls/cert.pem", "tls_key": "tls/key.pem",
		"data_dir": "data", "database_url": "postgresql://localhost/openkvm",
		"admin_username": "operator", "admin_password": "test-password", "ovn_nb_db": "unix:/nb", "ovn_sb_db": "unix:/sb",
		"floating_pool": "198.51.100.96/28", "external_gateway": "198.51.100.1/24",
		"external_physnet": "public", "gateway_chassis": ["gw2", "gw1"],
		"gateway_uplinks": [{"chassis":"gw1","interface":"eth1"},{"chassis":"gw2","interface":"eth2"}],
		"router_uplink_reserve": 2, "ovn_migration_multifd": false, "ovn_udp_recovery": true, "cpu_model": "EPYC"
	}`)
	cfg, err := loadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	base := filepath.Dir(path)
	if cfg.listen != ":8443" || cfg.databaseURL != "postgresql://localhost/openkvm" || cfg.adminUsername != "operator" || !cfg.manageAdmin || cfg.adminPassword != "test-password" ||
		cfg.dataDir != filepath.Join(base, "data") || cfg.certFile != filepath.Join(base, "tls", "cert.pem") || cfg.keyFile != filepath.Join(base, "tls", "key.pem") || cfg.cpuModel != "EPYC" {
		t.Fatal("file listener, storage, credential or TLS settings were not applied")
	}
	if cfg.ovnNBDB != "unix:/nb" || cfg.ovnSBDB != "unix:/sb" || cfg.ovnMultiFD || !cfg.udpRecovery ||
		cfg.floatingPool == nil || cfg.floatingPool.RouterUplinkReserve != 2 || cfg.floatingPool.Chassis != "gw2,gw1" ||
		len(cfg.uplinks) != 2 || cfg.uplinks[0].Interface != "eth2" || cfg.uplinks[1].Interface != "eth1" {
		t.Fatal("file OVN or gateway settings were not applied")
	}
}

func TestPartialConfigFile(t *testing.T) {
	t.Setenv("OPENKVM_LISTEN", "127.0.0.1:8888")
	t.Setenv("OPENKVM_DATABASE_URL", "postgresql://localhost/openkvm")
	t.Setenv("OPENKVM_ADMIN_PASSWORD", "test-environment-password")
	t.Setenv("OPENKVM_OVN_SB_DB", "")
	t.Setenv("OVN_SB_DB", "unix:/existing-sb")
	cfg, err := loadConfig(writeConfig(t, `{"database_url":""}`))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.databaseURL != "" || cfg.listen != "127.0.0.1:8888" || cfg.adminPassword != "test-environment-password" || cfg.ovnSBDB != "unix:/existing-sb" {
		t.Fatal("partial file did not override the database and inherit omitted settings")
	}
}

func TestInvalidConfigFiles(t *testing.T) {
	for _, body := range []string{"", "null", "[]", "{", "{} {}", "{} trailing", `{"listne":"bad"}`,
		`{"listen":42}`, `{"ovn_udp_recovery":"true"}`, `{"router_uplink_reserve":-1}`,
		`{"data_dir":""}`, `{"listen":":8443","tls_cert":"","tls_key":""}`, `{"cpu_model":"bad model!"}`} {
		t.Run(body, func(t *testing.T) {
			if _, err := loadConfig(writeConfig(t, body)); err == nil {
				t.Fatal("invalid config file accepted")
			}
		})
	}
}
