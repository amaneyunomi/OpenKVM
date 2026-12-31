package daemon

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

const defaultConfigPath = "/etc/openkvm/openkvm.json"

// Publish a complete file without replacing a configuration created by another
// process between the failed open and publication.
func createDefaultConfig(path string) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".openkvm-config-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	defaults := map[string]string{}
	// Environment-only installations keep their existing credential source.
	if os.Getenv("OPENKVM_ADMIN_USERNAME") == "" && os.Getenv("OPENKVM_ADMIN_PASSWORD") == "" {
		defaults["admin_username"] = "admin"
		defaults["admin_password"] = "admin"
	}
	enc := json.NewEncoder(f)
	enc.SetIndent("", "  ")
	if err := enc.Encode(defaults); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Link(f.Name(), path); !errors.Is(err, os.ErrExist) {
		return err
	}
	return nil
}

// Pointers distinguish an omitted setting from an explicit false or empty string.
type fileConfig struct {
	Listen              *string          `json:"listen"`
	DataDir             *string          `json:"data_dir"`
	DatabaseURL         *string          `json:"database_url"`
	AdminUsername       *string          `json:"admin_username"`
	AdminPassword       *string          `json:"admin_password"`
	TLSCert             *string          `json:"tls_cert"`
	TLSKey              *string          `json:"tls_key"`
	OVNNBDB             *string          `json:"ovn_nb_db"`
	OVNSBDB             *string          `json:"ovn_sb_db"`
	FloatingPool        *string          `json:"floating_pool"`
	ExternalGateway     *string          `json:"external_gateway"`
	ExternalPhysnet     *string          `json:"external_physnet"`
	GatewayChassis      []string         `json:"gateway_chassis"`
	GatewayUplinks      *json.RawMessage `json:"gateway_uplinks"`
	RouterUplinkReserve *uint32          `json:"router_uplink_reserve"`
	OVNMigrationMultiFD *bool            `json:"ovn_migration_multifd"`
	OVNUDPRecovery      *bool            `json:"ovn_udp_recovery"`
	CPUModel            *string          `json:"cpu_model"`
}

func readConfigFile(path string) (fileConfig, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		if err := createDefaultConfig(path); err != nil {
			return fileConfig{}, fmt.Errorf("create default config %s: %w", path, err)
		}
		f, err = os.Open(path)
	}
	if err != nil {
		return fileConfig{}, err
	}
	defer f.Close()
	decoder := json.NewDecoder(f)
	decoder.DisallowUnknownFields()
	var settings *fileConfig
	if err := decoder.Decode(&settings); err != nil {
		return fileConfig{}, fmt.Errorf("read config %s: %w", path, err)
	}
	if settings == nil || decoder.Decode(new(json.RawMessage)) != io.EOF {
		return fileConfig{}, errors.New("configuration file must contain a single JSON object")
	}
	for _, value := range []*string{settings.DataDir, settings.TLSCert, settings.TLSKey} {
		if value != nil && *value != "" && !filepath.IsAbs(*value) {
			*value = filepath.Join(filepath.Dir(path), *value)
		}
	}
	return *settings, nil
}
