package daemon

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"openkvm/internal/controlplane"
	"openkvm/internal/libvirt"
	"openkvm/internal/store"
)

func serve(ctx context.Context, cfg config) error {
	var metadata *store.Store
	var err error
	if cfg.databaseURL != "" {
		metadata, err = store.OpenPostgres(cfg.databaseURL)
	} else {
		metadata, err = store.Open(cfg.dataDir)
	}
	if err != nil {
		return err
	}
	defer metadata.Close()
	os.Unsetenv("OPENKVM_DATABASE_URL")
	objects := filepath.Join(cfg.dataDir, "objects")
	if err := os.MkdirAll(objects, 0711); err != nil {
		return err
	}
	host := libvirt.NewSystem(objects, cfg.ovnMultiFD, cfg.udpRecovery).
		WithCPUModel(cfg.cpuModel).
		WithOVN(cfg.ovnNBDB).WithSouthbound(cfg.ovnSBDB).
		WithFloatingPool(cfg.floatingPool).WithGatewayUplinks(cfg.uplinks)
	app := controlplane.New(metadata, host)
	policy := controlplane.BootstrapAdmin
	if cfg.manageAdmin {
		policy = controlplane.ConfigureAdmin
		if cfg.implicitAdminDefaults {
			policy = controlplane.ConfigureTrackedAdmin
		}
	}
	if err := app.Initialize(cfg.adminUsername, cfg.adminPassword, policy); err != nil {
		return fmt.Errorf("initialize control plane: %w", err)
	}
	os.Unsetenv("OPENKVM_ADMIN_PASSWORD")
	server := http.Server{Addr: cfg.listen, Handler: app.Handler(), ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout: 90 * time.Second, MaxHeaderBytes: 32 << 10}
	listener, err := net.Listen("tcp", server.Addr)
	if err != nil {
		return err
	}
	defer listener.Close()
	work, cancel := context.WithCancel(ctx)
	defer cancel()
	finished := make(chan struct{})
	go func() { defer close(finished); app.RunWorker(work) }()
	result := make(chan error, 1)
	go func() {
		if cfg.certFile != "" {
			result <- server.ServeTLS(listener, cfg.certFile, cfg.keyFile)
		} else {
			result <- server.Serve(listener)
		}
	}()
	log.Printf("openkvm listening on %s", listener.Addr())
	select {
	case <-ctx.Done():
	case <-metadata.SessionFailed():
		err = errors.New("PostgreSQL metadata session unavailable; restart the control plane to reacquire the database lock")
	case err = <-result:
	}
	cancel()
	shutdown, stop := context.WithTimeout(context.Background(), 15*time.Second)
	defer stop()
	if err := server.Shutdown(shutdown); err != nil {
		server.Close()
	}
	<-finished
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func Main() {
	var configPath string
	flag.Func("c", "load or create JSON configuration `file` (default "+defaultConfigPath+")", func(path string) error {
		if path == "" {
			return errors.New("configuration file path is empty")
		}
		configPath = path
		return nil
	})
	flag.Parse()
	if flag.NArg() != 0 {
		flag.Usage()
		os.Exit(2)
	}
	explicitConfig := configPath != ""
	if !explicitConfig {
		configPath = defaultConfigPath
	}
	cfg, err := loadConfig(configPath)
	if err != nil {
		log.Fatal(err)
	}
	cfg.implicitAdminDefaults = !explicitConfig && cfg.adminUsername == "admin" && cfg.adminPassword == "admin" &&
		os.Getenv("OPENKVM_ADMIN_USERNAME") == "" && os.Getenv("OPENKVM_ADMIN_PASSWORD") == ""
	if runtime.GOOS != "linux" || runtime.GOARCH != "amd64" {
		log.Fatal("this host driver requires Linux amd64 and libvirt/KVM")
	}
	for _, tool := range []string{"virsh", "qemu-img", "genisoimage"} {
		if e := checkTool(tool); e != nil {
			log.Fatal(e)
		}
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if e := serve(ctx, cfg); e != nil {
		log.Fatal(e)
	}
}

func checkTool(name string) error {
	_, e := exec.LookPath(name)
	if e != nil {
		return fmt.Errorf("required host tool %s: %w", name, e)
	}
	return nil
}
