package controlplane

import (
	"context"
	"sync"

	"openkvm/internal/libvirt"
	"openkvm/internal/store"
	"openkvm/internal/worker"
)

type App struct {
	store  *store.Store
	host   *libvirt.Driver
	jobs   *worker.Worker
	hostMu sync.Mutex
	logins chan struct{}
	// Short-lived image download tickets, kept only in this process.
	tickets downloadTickets
}

func New(metadata *store.Store, host *libvirt.Driver) *App {
	app := &App{store: metadata, host: host, logins: make(chan struct{}, 4)}
	app.jobs = worker.New(metadata, host, &app.hostMu)
	return app
}

func (a *App) RunWorker(ctx context.Context) { a.jobs.Run(ctx) }
