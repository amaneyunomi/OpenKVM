package daemon

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"openkvm/internal/domain"
	"openkvm/internal/libvirt"
)

type config struct {
	ovnMultiFD            bool
	udpRecovery           bool
	floatingPool          *domain.FloatingPool
	uplinks               []libvirt.GatewayUplink
	databaseURL           string
	adminUsername         string
	manageAdmin           bool
	implicitAdminDefaults bool
	adminPassword         string
	ovnNBDB               string
	ovnSBDB               string
	dataDir               string
	listen                string
	certFile              string
	keyFile               string
	cpuModel              string
}

func loadConfig(path string) (config, error) {
	file, err := readConfigFile(path)
	if err != nil {
		return config{}, err
	}
	dataDir := setting(file.DataDir, "OPENKVM_DATA_DIR", "/var/lib/openkvm")
	if dataDir == "" {
		return config{}, errors.New("data_dir must not be empty")
	}
	dir, err := filepath.Abs(dataDir)
	if err != nil {
		return config{}, err
	}
	cfg := config{
		dataDir:       dir,
		databaseURL:   setting(file.DatabaseURL, "OPENKVM_DATABASE_URL", ""),
		adminUsername: setting(file.AdminUsername, "OPENKVM_ADMIN_USERNAME", "admin"),
		manageAdmin:   file.AdminUsername != nil || os.Getenv("OPENKVM_ADMIN_USERNAME") != "",
		adminPassword: setting(file.AdminPassword, "OPENKVM_ADMIN_PASSWORD", "admin"),
		listen:        setting(file.Listen, "OPENKVM_LISTEN", "127.0.0.1:8080"),
		certFile:      setting(file.TLSCert, "OPENKVM_TLS_CERT", ""),
		keyFile:       setting(file.TLSKey, "OPENKVM_TLS_KEY", ""),
		ovnNBDB:       setting(file.OVNNBDB, "OPENKVM_OVN_NB_DB", ""),
		ovnSBDB:       setting(file.OVNSBDB, "OPENKVM_OVN_SB_DB", setting(nil, "OVN_SB_DB", "unix:/var/run/ovn/ovnsb_db.sock")),
	}
	cfg.ovnMultiFD, err = boolSetting(file.OVNMigrationMultiFD, "OPENKVM_OVN_MIGRATION_MULTIFD")
	if err != nil {
		return config{}, err
	}
	cfg.udpRecovery, err = boolSetting(file.OVNUDPRecovery, "OPENKVM_OVN_UDP_RECOVERY")
	if err != nil {
		return config{}, err
	}
	cfg.cpuModel, err = libvirt.ParseCPUModel(setting(file.CPUModel, "OPENKVM_CPU_MODEL", ""))
	if err != nil {
		return config{}, err
	}
	chassis := os.Getenv("OPENKVM_GATEWAY_CHASSIS")
	if file.GatewayChassis != nil {
		chassis = strings.Join(file.GatewayChassis, ",")
	}
	cfg.floatingPool, err = domain.ParseFloatingPool(setting(file.FloatingPool, "OPENKVM_FLOATING_POOL", ""),
		setting(file.ExternalGateway, "OPENKVM_EXTERNAL_GATEWAY", ""), setting(file.ExternalPhysnet, "OPENKVM_EXTERNAL_PHYSNET", ""), chassis)
	if err != nil {
		return config{}, err
	}
	if cfg.floatingPool != nil && cfg.ovnNBDB == "" {
		return config{}, errors.New("floating IPs require ovn_nb_db or OPENKVM_OVN_NB_DB")
	}
	reserve := file.RouterUplinkReserve
	if raw := os.Getenv("OPENKVM_ROUTER_UPLINK_RESERVE"); reserve == nil && raw != "" {
		n, err := strconv.ParseUint(raw, 10, 32)
		if err != nil {
			return config{}, errors.New("OPENKVM_ROUTER_UPLINK_RESERVE must be an IPv4 address count")
		}
		count := uint32(n)
		reserve = &count
	}
	if reserve != nil {
		if cfg.floatingPool == nil || *reserve == 0 {
			return config{}, errors.New("router uplink reserve requires a configured floating pool and a positive IPv4 address count")
		}
		cfg.floatingPool.RouterUplinkReserve = *reserve
	}
	uplinks := os.Getenv("OPENKVM_GATEWAY_UPLINKS")
	if file.GatewayUplinks != nil {
		uplinks = string(*file.GatewayUplinks)
	}
	cfg.uplinks, err = libvirt.ParseGatewayUplinks(uplinks, cfg.floatingPool)
	if err != nil {
		return config{}, err
	}
	if (cfg.certFile == "") != (cfg.keyFile == "") {
		return config{}, errors.New("both TLS certificate and key are required")
	}
	host, _, err := net.SplitHostPort(cfg.listen)
	if err != nil {
		return config{}, err
	}
	if cfg.certFile == "" && host != "localhost" && !net.ParseIP(host).IsLoopback() {
		return config{}, errors.New("configure TLS for a non-loopback listener")
	}
	return cfg, nil
}

func setting(override *string, name, fallback string) string {
	if override != nil {
		return *override
	}
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func boolSetting(override *bool, name string) (bool, error) {
	if override != nil {
		return *override, nil
	}
	v, err := strconv.ParseBool(setting(nil, name, "false"))
	if err != nil {
		return false, fmt.Errorf("%s must be a boolean", name)
	}
	return v, nil
}
